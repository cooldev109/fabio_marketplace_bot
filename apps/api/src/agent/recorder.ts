import { withTenant } from '../db/tenant.js';
import type { AgentTurn } from './loop.js';

/**
 * Event collection, switched on.
 *
 * The W1 tables have been waiting for this. Every conversation, every recommendation,
 * every outcome — recorded from the first real message (CLAUDE.md invariant 7).
 *
 * A conversation that happened and was not recorded is gone permanently. There is no
 * backfill, and Phase 3 — the behaviour profiling that is the client's stated end goal —
 * is built entirely on what accumulates here starting now.
 */

export interface RecordedTurn {
  conversationId: string;
  customerMessageId: string;
  agentMessageId: string;
  agentActionId: string;
}

export async function startConversation(
  organizationId: string,
  channel: 'widget' | 'whatsapp',
  externalRef?: string,
  customerRef?: string,
): Promise<string> {
  return withTenant(organizationId, async (tx) => {
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO conversations (organization_id, channel, external_ref, customer_ref)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [organizationId, channel, externalRef ?? null, customerRef ?? null],
    );
    return rows[0]!.id;
  });
}

export async function loadHistory(
  organizationId: string,
  conversationId: string,
): Promise<Array<{ role: 'user' | 'assistant'; content: string }>> {
  return withTenant(organizationId, async (tx) => {
    const { rows } = await tx.query<{ role: string; content: string }>(
      `SELECT role, content FROM messages
       WHERE conversation_id = $1 AND role IN ('customer', 'agent')
       ORDER BY created_at`,
      [conversationId],
    );
    // The Anthropic API speaks user/assistant; our schema speaks customer/agent, because
    // 'human_agent' is also a message author and 'assistant' would be a lie for those.
    return rows.map((r) => ({
      role: r.role === 'customer' ? ('user' as const) : ('assistant' as const),
      content: r.content,
    }));
  });
}

/**
 * Records one full exchange atomically.
 *
 * One transaction on purpose: a customer message recorded without the agent action that
 * answered it is a hole in the Phase 3 dataset that nothing can repair later. Either the
 * whole exchange lands or none of it does.
 */
export async function recordTurn(
  organizationId: string,
  conversationId: string,
  customerMessage: string,
  turn: AgentTurn,
  recommendationContext?: { query: string; filters?: Record<string, unknown> },
): Promise<RecordedTurn> {
  return withTenant(organizationId, async (tx) => {
    const { rows: customerRows } = await tx.query<{ id: string }>(
      `INSERT INTO messages (organization_id, conversation_id, role, content)
       VALUES ($1, $2, 'customer', $3) RETURNING id`,
      [organizationId, conversationId, customerMessage],
    );

    const { rows: agentRows } = await tx.query<{ id: string }>(
      `INSERT INTO messages (organization_id, conversation_id, role, content)
       VALUES ($1, $2, 'agent', $3) RETURNING id`,
      [organizationId, conversationId, turn.message],
    );

    const sources = turn.sourceSkus.map((sku) => ({ type: 'sku', ref: sku }));

    const { rows: actionRows } = await tx.query<{ id: string }>(
      `INSERT INTO agent_actions
         (organization_id, conversation_id, message_id, agent_version, action_type,
          confidence, cost_usd, sources, tools_invoked)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb)
       RETURNING id`,
      [
        organizationId,
        conversationId,
        agentRows[0]!.id,
        turn.agentVersion,
        turn.actionType,
        turn.confidence,
        turn.costUsd,
        JSON.stringify(sources),
        JSON.stringify(turn.toolsInvoked),
      ],
    );

    // Recommendations are their own rows, not a jsonb blob inside agent_actions: Phase 3
    // asks "what did we recommend, in what context, and did it sell?" — that query
    // should not have to unpack JSON.
    if (turn.actionType === 'answer' && turn.sourceSkus.length > 0) {
      await tx.query(
        `INSERT INTO recommendations (organization_id, conversation_id, agent_action_id, sku, position, context)
         SELECT $1, $2, $3, u.sku, u.ord::int, $4::jsonb
         FROM unnest($5::text[]) WITH ORDINALITY AS u(sku, ord)`,
        [
          organizationId,
          conversationId,
          actionRows[0]!.id,
          JSON.stringify({
            query: recommendationContext?.query ?? customerMessage,
            filters: recommendationContext?.filters ?? {},
            confidence: turn.confidence,
            is_approximate: turn.isApproximate,
            agent_version: turn.agentVersion,
          }),
          turn.sourceSkus,
        ],
      );
    }

    if (turn.actionType === 'handoff') {
      await tx.query(
        `UPDATE conversations SET status = 'handed_off' WHERE id = $1`,
        [conversationId],
      );
      await tx.query(
        `INSERT INTO outcomes (organization_id, conversation_id, type, value)
         VALUES ($1, $2, 'handed_off', $3::jsonb)`,
        [organizationId, conversationId, JSON.stringify({ reason: turn.reason ?? null })],
      );
    }

    return {
      conversationId,
      customerMessageId: customerRows[0]!.id,
      agentMessageId: agentRows[0]!.id,
      agentActionId: actionRows[0]!.id,
    };
  });
}

export async function recordOutcome(
  organizationId: string,
  conversationId: string,
  type: 'resolved' | 'abandoned' | 'purchased' | 'rated',
  value: Record<string, unknown> = {},
): Promise<void> {
  await withTenant(organizationId, async (tx) => {
    await tx.query(
      `INSERT INTO outcomes (organization_id, conversation_id, type, value)
       VALUES ($1, $2, $3, $4::jsonb)`,
      [organizationId, conversationId, type, JSON.stringify(value)],
    );
  });
}
