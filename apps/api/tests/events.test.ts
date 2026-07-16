import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool.js';
import { withTenant } from '../src/db/tenant.js';
import { closeAdminPool, createActor, resetDatabase, testApp, type Actor } from './helpers.js';

/**
 * Nothing writes to these tables until W3. They are tested now because the shape has to
 * be right before real conversations start flowing — an unrecorded conversation is gone
 * permanently, and Phase 3 (behaviour profiling) is built entirely on this data.
 *
 * Proving the roundtrip now is cheap. Discovering the shape is wrong in W6 is not.
 */
describe('event collection schema', () => {
  let app: FastifyInstance;
  let actor: Actor;

  beforeAll(async () => {
    app = testApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await pool.end();
    await closeAdminPool();
  });

  beforeEach(async () => {
    await resetDatabase();
    actor = await createActor(app, 'fabio@youshops.cloud', 'Loja do Fabio');
  });

  it('records a full conversation lifecycle end to end', async () => {
    const result = await withTenant(actor.organizationId, async (tx) => {
      const org = actor.organizationId;

      const { rows: conv } = await tx.query(
        `INSERT INTO conversations (organization_id, channel, external_ref, customer_ref)
         VALUES ($1, 'whatsapp', 'wamid.abc123', '+5511999999999') RETURNING id`,
        [org],
      );
      const conversationId = conv[0].id;

      const { rows: msg } = await tx.query(
        `INSERT INTO messages (organization_id, conversation_id, role, content)
         VALUES ($1, $2, 'customer', 'tem algo pra sala pequena e clara?') RETURNING id`,
        [org, conversationId],
      );

      const { rows: action } = await tx.query(
        `INSERT INTO agent_actions
           (organization_id, conversation_id, message_id, agent_version, action_type,
            confidence, cost_usd, sources, tools_invoked)
         VALUES ($1, $2, $3, 'v1.0.0', 'answer', 0.82, 0.0031,
                 $4::jsonb, $5::jsonb)
         RETURNING id, confidence, cost_usd AS "costUsd", sources`,
        [
          org,
          conversationId,
          msg[0].id,
          JSON.stringify([{ type: 'sku', ref: 'SOFA-2L-BEG' }]),
          JSON.stringify(['searchProducts', 'getPriceAndStock']),
        ],
      );

      await tx.query(
        `INSERT INTO recommendations (organization_id, conversation_id, agent_action_id, sku, position, context)
         VALUES ($1, $2, $3, 'SOFA-2L-BEG', 0, $4::jsonb)`,
        [
          org,
          conversationId,
          action[0].id,
          JSON.stringify({ query: 'sala pequena e clara', filters: { category: 'sofas' }, score: 0.71 }),
        ],
      );

      await tx.query(
        `INSERT INTO outcomes (organization_id, conversation_id, type, value)
         VALUES ($1, $2, 'purchased', $3::jsonb)`,
        [org, conversationId, JSON.stringify({ order_ref: 'PED-9931', value_brl: 1299.9 })],
      );

      const { rows } = await tx.query(
        `SELECT c.channel, c.customer_ref,
                a.agent_version, a.confidence, a.cost_usd, a.sources, a.tools_invoked,
                r.sku, r.context,
                o.type AS outcome_type, o.value AS outcome_value
         FROM conversations c
         JOIN agent_actions a   ON a.conversation_id = c.id
         JOIN recommendations r ON r.conversation_id = c.id
         JOIN outcomes o        ON o.conversation_id = c.id
         WHERE c.id = $1`,
        [conversationId],
      );
      return rows[0];
    });

    // The Phase 3 question, answerable from day one: what did the agent recommend, in
    // what context, at what confidence and cost — and did it sell?
    expect(result.channel).toBe('whatsapp');
    expect(result.agent_version).toBe('v1.0.0');
    expect(result.confidence).toBeCloseTo(0.82);
    expect(result.cost_usd).toBeCloseTo(0.0031);
    expect(result.sources).toEqual([{ type: 'sku', ref: 'SOFA-2L-BEG' }]);
    expect(result.tools_invoked).toEqual(['searchProducts', 'getPriceAndStock']);
    expect(result.sku).toBe('SOFA-2L-BEG');
    expect(result.context.query).toBe('sala pequena e clara');
    expect(result.outcome_type).toBe('purchased');
    expect(result.outcome_value.order_ref).toBe('PED-9931');
  });

  it('rejects a confidence outside 0..1', async () => {
    await expect(
      insertAction(actor.organizationId, { confidence: 1.5 }),
    ).rejects.toThrow(/violates check constraint/i);
  });

  it('allows null confidence for rule-driven handoffs', async () => {
    await expect(
      insertAction(actor.organizationId, { confidence: null, actionType: 'handoff' }),
    ).resolves.toBeDefined();
  });

  it('rejects an unknown channel', async () => {
    await expect(
      withTenant(actor.organizationId, (tx) =>
        tx.query(`INSERT INTO conversations (organization_id, channel) VALUES ($1, 'telegram')`, [
          actor.organizationId,
        ]),
      ),
    ).rejects.toThrow(/violates check constraint/i);
  });

  it('rejects an unknown outcome type', async () => {
    await expect(
      withTenant(actor.organizationId, async (tx) => {
        const { rows } = await tx.query(
          `INSERT INTO conversations (organization_id, channel) VALUES ($1, 'widget') RETURNING id`,
          [actor.organizationId],
        );
        await tx.query(
          `INSERT INTO outcomes (organization_id, conversation_id, type) VALUES ($1, $2, 'vibes')`,
          [actor.organizationId, rows[0].id],
        );
      }),
    ).rejects.toThrow(/violates check constraint/i);
  });

  it('cascades cleanly when an organization is deleted', async () => {
    await insertAction(actor.organizationId, {});

    await pool.query('DELETE FROM organizations WHERE id = $1', [actor.organizationId]);

    // Orphaned event rows referencing a dead organization would be unattributable data
    // that nothing can ever read again — RLS makes them permanently invisible.
    const counts = await Promise.all(
      ['conversations', 'messages', 'agent_actions'].map(async (t) => {
        const { rows } = await pool.query(`SELECT count(*)::int AS n FROM ${t}`);
        return rows[0].n;
      }),
    );
    expect(counts).toEqual([0, 0, 0]);
  });
});

async function insertAction(
  organizationId: string,
  opts: { confidence?: number | null; actionType?: string },
): Promise<string> {
  return withTenant(organizationId, async (tx) => {
    const { rows: conv } = await tx.query(
      `INSERT INTO conversations (organization_id, channel) VALUES ($1, 'widget') RETURNING id`,
      [organizationId],
    );
    const { rows } = await tx.query(
      `INSERT INTO agent_actions (organization_id, conversation_id, agent_version, action_type, confidence)
       VALUES ($1, $2, 'v1.0.0', $3, $4) RETURNING id`,
      [
        organizationId,
        conv[0].id,
        opts.actionType ?? 'answer',
        opts.confidence === undefined ? 0.5 : opts.confidence,
      ],
    );
    return rows[0].id as string;
  });
}
