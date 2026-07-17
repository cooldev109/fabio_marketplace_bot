import { withTenant } from '../db/tenant.js';

/**
 * Merchant rules and knowledge.
 *
 * This is the answer to the flow-editor question the client asked and we talked him out
 * of. A merchant writes "quando alguém falar em devolução, chama um humano" — a
 * constraint in their own words. The agent reads it and applies judgement.
 *
 * There are no nodes, no branches, no ordering to reason about. That is the whole point:
 * "você abre uma tela em branco com nós e setas e pede pra um dono de loja de autopeças
 * montar uma árvore de decisão" was the failure mode we rejected. If anything in this
 * file starts growing conditions, sequencing, or a graph, it has become the thing the
 * client said no to.
 */

export type RuleKind = 'handoff' | 'privacy' | 'permitted_action' | 'knowledge';

export interface AgentRule {
  id: string;
  kind: RuleKind;
  rule: string;
}

export interface KnowledgeEntry {
  id: string;
  question: string;
  answer: string;
  topic: string | null;
}

export async function listRules(organizationId: string): Promise<AgentRule[]> {
  return withTenant(organizationId, async (tx) => {
    const { rows } = await tx.query<AgentRule>(
      `SELECT id, kind, rule FROM agent_rules WHERE is_active = true ORDER BY kind, created_at`,
    );
    return rows;
  });
}

export async function addRule(organizationId: string, kind: RuleKind, rule: string): Promise<AgentRule> {
  return withTenant(organizationId, async (tx) => {
    const { rows } = await tx.query<AgentRule>(
      `INSERT INTO agent_rules (organization_id, kind, rule) VALUES ($1, $2, $3)
       RETURNING id, kind, rule`,
      [organizationId, kind, rule.trim()],
    );
    return rows[0]!;
  });
}

/**
 * Renders rules into the system prompt.
 *
 * Grouped by kind and labelled in Portuguese, because the merchant wrote them in
 * Portuguese and the agent reasons in the language of the conversation.
 *
 * Placed AFTER the platform's own safety rules in the prompt so a merchant cannot
 * accidentally (or deliberately) instruct the agent to invent prices — a merchant rule
 * is a constraint on top of the platform's, never a replacement for it.
 */
export function renderRules(rules: AgentRule[]): string {
  if (rules.length === 0) return '';

  const groups: Record<RuleKind, { title: string; rules: string[] }> = {
    handoff: { title: 'Quando transferir para um humano', rules: [] },
    privacy: { title: 'Privacidade', rules: [] },
    permitted_action: { title: 'O que você pode e não pode fazer', rules: [] },
    knowledge: { title: 'Informações da loja', rules: [] },
  };

  for (const r of rules) groups[r.kind]?.rules.push(r.rule);

  return Object.values(groups)
    .filter((g) => g.rules.length > 0)
    .map((g) => `## ${g.title}\n${g.rules.map((r) => `- ${r}`).join('\n')}`)
    .join('\n\n');
}

export async function addKnowledge(
  organizationId: string,
  question: string,
  answer: string,
  topic?: string,
): Promise<KnowledgeEntry> {
  return withTenant(organizationId, async (tx) => {
    const { rows } = await tx.query<KnowledgeEntry>(
      `INSERT INTO knowledge_entries (organization_id, question, answer, topic)
       VALUES ($1, $2, $3, $4)
       RETURNING id, question, answer, topic`,
      [organizationId, question.trim(), answer.trim(), topic?.trim() ?? null],
    );
    return rows[0]!;
  });
}

/**
 * Lexical search over the knowledge base.
 *
 * No embeddings: a merchant has dozens of these, not thousands. Portuguese full-text over
 * dozens of rows is exact, instant, and free — and unlike the catalog, there is no
 * vague-query problem to solve here, because a customer asking about delivery uses the
 * word "entrega".
 */
export async function searchKnowledge(
  organizationId: string,
  query: string,
  limit = 3,
): Promise<KnowledgeEntry[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];

  return withTenant(organizationId, async (tx) => {
    const { rows } = await tx.query<KnowledgeEntry>(
      `SELECT id, question, answer, topic
       FROM knowledge_entries
       WHERE is_active = true AND search_text @@ plainto_tsquery('portuguese', $1)
       ORDER BY ts_rank(search_text, plainto_tsquery('portuguese', $1)) DESC
       LIMIT $2`,
      [trimmed, limit],
    );
    return rows;
  });
}

/**
 * Records a question the agent could not answer.
 *
 * Deduplicated on the question text so the supervisor sees "asked 14 times" rather than
 * 14 rows — frequency is the signal that tells a merchant which gap to close first.
 * This is the raw material for W6's enrichment and the spec's melhoria contínua.
 */
export async function recordGap(
  organizationId: string,
  conversationId: string | null,
  question: string,
  reason: string,
): Promise<void> {
  await withTenant(organizationId, async (tx) => {
    const { rows } = await tx.query<{ id: string }>(
      `SELECT id FROM knowledge_gaps
       WHERE lower(question) = lower($1) AND resolved_at IS NULL
       LIMIT 1`,
      [question.trim()],
    );

    if (rows[0]) {
      await tx.query(
        `UPDATE knowledge_gaps SET occurrences = occurrences + 1, last_seen_at = now() WHERE id = $1`,
        [rows[0].id],
      );
      return;
    }

    await tx.query(
      `INSERT INTO knowledge_gaps (organization_id, conversation_id, question, reason)
       VALUES ($1, $2, $3, $4)`,
      [organizationId, conversationId, question.trim(), reason],
    );
  });
}

export interface GapSummary {
  question: string;
  reason: string;
  occurrences: number;
  lastSeenAt: Date;
}

export async function listGaps(organizationId: string, limit = 50): Promise<GapSummary[]> {
  return withTenant(organizationId, async (tx) => {
    const { rows } = await tx.query<GapSummary>(
      `SELECT question, reason, occurrences, last_seen_at AS "lastSeenAt"
       FROM knowledge_gaps
       WHERE resolved_at IS NULL
       ORDER BY occurrences DESC, last_seen_at DESC
       LIMIT $1`,
      [limit],
    );
    return rows;
  });
}
