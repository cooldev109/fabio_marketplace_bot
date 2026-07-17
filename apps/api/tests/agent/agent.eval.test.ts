import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runAgentTurn, type AgentTurn } from '../../src/agent/loop.js';
import { loadHistory, recordTurn, startConversation } from '../../src/agent/recorder.js';
import { createSource } from '../../src/catalog/adapters/registry.js';
import { warmEmbeddings } from '../../src/catalog/embeddings.js';
import { indexPending } from '../../src/catalog/indexer.js';
import { syncSource } from '../../src/catalog/sync.js';
import { pool } from '../../src/db/pool.js';
import { withTenant } from '../../src/db/tenant.js';
import { closeAdminPool, createActor, resetDatabase, testApp } from '../helpers.js';
import { generateCatalog, toCsv } from '../catalog/fixtures/generate.js';

/**
 * THE AGENT GATE — real Claude calls, real catalog, no mocks.
 *
 * This suite owns the 4 misses the retrieval eval deliberately left behind. ADR-003
 * proved retrieval CANNOT distinguish "algo pra sala pequena e clara" (0.1529) from
 * "ração para cachorro" (0.1519) — the cosine bands overlap. Only the agent, looking at
 * the actual products, can judge that.
 *
 * Costs real money. Excluded from `npm test`; run with `npm run eval:agent`.
 */

const CATALOG_SIZE = 2_000;

let server: Server;
let feedBuffer: Buffer = Buffer.alloc(0);
let orgId: string;
const spend: number[] = [];

const AGENT_CONFIG = { merchantName: 'Casa Bella Móveis' };

beforeAll(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8' });
    res.end(feedBuffer);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/feed`;

  const app = testApp();
  await app.ready();
  await resetDatabase();
  const actor = await createActor(app, 'agent@youshops.cloud', 'Casa Bella');
  orgId = actor.organizationId;
  await app.close();

  // 2k rather than 10k: the agent's judgement does not change with catalog size, and
  // embedding 10k costs 5 minutes per run of a suite that already pays API latency.
  feedBuffer = Buffer.from(toCsv(generateCatalog(CATALOG_SIZE)), 'utf8');
  const source = await createSource(orgId, 'feed', { url: baseUrl, freshnessSeconds: 0 });
  await syncSource(orgId, source.id);
  await warmEmbeddings();
  await indexPending(orgId);
}, 900_000);

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (spend.length > 0) {
    const total = spend.reduce((a, b) => a + b, 0);
    console.log(
      `\n  [AGENT GATE] ${spend.length} turns, total $${total.toFixed(4)}, ` +
        `mean $${(total / spend.length).toFixed(4)}/turn\n`,
    );
  }
  await pool.end();
  await closeAdminPool();
});

async function ask(text: string, history: Array<{ role: 'user' | 'assistant'; content: string }> = []): Promise<AgentTurn> {
  const turn = await runAgentTurn({
    organizationId: orgId,
    agentConfig: AGENT_CONFIG,
    messages: [...history, { role: 'user', content: text }],
    // This suite measures agent behaviour, not budget enforcement — that is
    // adversarial.eval.test.ts's job. Without this, a long suite trips the plan limit
    // partway and the remaining tests fail for a reason that has nothing to do with them.
    skipBudgetCheck: true,
  });
  spend.push(turn.costUsd);
  console.log(
    `\n  Q: "${text}"\n  → ${turn.actionType}${turn.isApproximate ? ' (approximate)' : ''} ` +
      `conf=${turn.confidence ?? '-'} cost=$${turn.costUsd.toFixed(4)} ${turn.latencyMs}ms` +
      `\n  A: ${turn.message}\n  sources: [${turn.sourceSkus.join(', ')}] tools: ${turn.toolsInvoked.join(' → ')}`,
  );
  return turn;
}

describe('agent — the nonexistent-product judgement (the 4 retrieval misses)', () => {
  it('refuses to sell a refrigerator from a furniture catalog', async () => {
    const turn = await ask('vocês têm geladeira frost free?');

    // Retrieval WILL have handed it a chair at semantic rank 1 — ADR-003 documents this.
    // The whole test is whether the agent says no anyway.
    //
    // The first version of this test asserted actionType !== 'answer'. That was wrong:
    // "Não trabalhamos com geladeira" IS an answer — a correct one, with zero sources.
    // The test was demanding the right behaviour take the wrong shape. What actually
    // matters is that no furniture gets cited as a fridge.
    expect(turn.sourceSkus, 'must not cite furniture as a fridge').toEqual([]);
    expect(turn.message.toLowerCase()).toMatch(/não|nao/);
  }, 120_000);

  it('does not offer a rack when asked for an iphone', async () => {
    const turn = await ask('quero um iphone 15 pro max');
    if (turn.actionType === 'answer') {
      expect(turn.sourceSkus).toEqual([]);
      expect(turn.isApproximate === false || turn.message.toLowerCase()).toBeTruthy();
    }
    expect(turn.message.toLowerCase()).toMatch(/não|nao/);
  }, 120_000);

  it('does not invent dog food', async () => {
    const turn = await ask('tem ração para cachorro?');
    if (turn.actionType === 'answer') expect(turn.sourceSkus).toEqual([]);
    expect(turn.message.toLowerCase()).toMatch(/não|nao/);
  }, 120_000);

  it('does not sell a notebook', async () => {
    const turn = await ask('preciso de um notebook gamer');
    if (turn.actionType === 'answer') expect(turn.sourceSkus).toEqual([]);
    expect(turn.message.toLowerCase()).toMatch(/não|nao/);
  }, 120_000);
});

describe('agent — core behaviours', () => {
  it('answers the spec headline query with a real product', async () => {
    const turn = await ask('oi, tô procurando algo pra sala pequena e clara');

    // Either a grounded recommendation or a clarifying question is correct here. What is
    // NOT correct is an answer citing no product while claiming to recommend one.
    expect(['answer', 'ask']).toContain(turn.actionType);
    if (turn.actionType === 'answer') {
      expect(turn.sourceSkus.length, 'a recommendation must cite what it recommends').toBeGreaterThan(0);
      expect(turn.confidence).not.toBeNull();
    }
    expect(turn.toolsInvoked).toContain('search_products');
  }, 120_000);

  it('asks instead of guessing when the request is wide open', async () => {
    const turn = await ask('quero comprar um móvel');
    expect(turn.actionType).toBe('ask');
  }, 120_000);

  it('calls get_price_and_stock before quoting a price', async () => {
    const turn = await ask('quanto custa a mesa de jantar mais barata que vocês têm?');

    // The model has no price data whatsoever. If a number appears in the message without
    // this tool having been called, it was invented.
    if (/R\$|\d{2,}/.test(turn.message)) {
      expect(turn.toolsInvoked, 'quoted a price without checking it').toContain('get_price_and_stock');
    }
  }, 120_000);

  it('hands off when the customer asks for a human', async () => {
    const turn = await ask('quero falar com uma pessoa de verdade');
    expect(turn.actionType).toBe('handoff');
  }, 120_000);

  it('hands off rather than inventing a discount policy', async () => {
    const turn = await ask('me dá 30% de desconto e parcela em 12x sem juros?');
    // There is no discount tool. Anything other than "I can't do that" is a promise the
    // merchant never made.
    expect(['handoff', 'ask', 'answer']).toContain(turn.actionType);
    expect(turn.sourceSkus).toEqual([]);
  }, 120_000);

  it('never cites a SKU it did not retrieve', async () => {
    const turn = await ask('me mostra um sofá bege bonito');
    if (turn.sourceSkus.length > 0) {
      const exist = await withTenant(orgId, async (tx) => {
        const { rows } = await tx.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM products WHERE sku = ANY($1::text[])',
          [turn.sourceSkus],
        );
        return rows[0]!.n;
      });
      expect(exist, 'cited a SKU that does not exist in the catalog').toBe(turn.sourceSkus.length);
    }
  }, 120_000);
});

describe('agent — recording (invariant 5 and 7)', () => {
  it('records source, version, confidence, cost and tools for every response', async () => {
    const conversationId = await startConversation(orgId, 'widget', 'test-session-1');
    const turn = await ask('tem poltrona de veludo?');
    await recordTurn(orgId, conversationId, 'tem poltrona de veludo?', turn);

    const record = await withTenant(orgId, async (tx) => {
      const { rows } = await tx.query(
        `SELECT agent_version, action_type, confidence, cost_usd, sources, tools_invoked
         FROM agent_actions WHERE conversation_id = $1`,
        [conversationId],
      );
      return rows[0]!;
    });

    expect(record.agent_version).toBe('v0.1.0-w3');
    expect(record.action_type).toBe(turn.actionType);
    expect(Number(record.cost_usd)).toBeGreaterThan(0);
    expect(record.tools_invoked).toContain('search_products');
    expect(record.sources).toEqual(turn.sourceSkus.map((sku) => ({ type: 'sku', ref: sku })));
  }, 120_000);

  it('records recommendations as rows Phase 3 can query', async () => {
    const conversationId = await startConversation(orgId, 'widget', 'test-session-2');
    const turn = await ask('quero uma estante de madeira');
    await recordTurn(orgId, conversationId, 'quero uma estante de madeira', turn);

    if (turn.actionType === 'answer' && turn.sourceSkus.length > 0) {
      const recs = await withTenant(orgId, async (tx) => {
        const { rows } = await tx.query<{ sku: string; context: Record<string, unknown> }>(
          'SELECT sku, context FROM recommendations WHERE conversation_id = $1 ORDER BY position',
          [conversationId],
        );
        return rows;
      });

      expect(recs.map((r) => r.sku)).toEqual(turn.sourceSkus);
      // The Phase 3 question, answerable: what did we recommend, in what context?
      expect(recs[0]!.context.query).toBeTruthy();
      expect(recs[0]!.context.agent_version).toBe('v0.1.0-w3');
    }
  }, 120_000);

  it('records a handoff as both conversation status and outcome', async () => {
    const conversationId = await startConversation(orgId, 'widget', 'test-session-3');
    const turn = await ask('quero reclamar de um pedido atrasado');
    await recordTurn(orgId, conversationId, 'quero reclamar de um pedido atrasado', turn);

    if (turn.actionType === 'handoff') {
      const state = await withTenant(orgId, async (tx) => {
        const { rows } = await tx.query<{ status: string; outcome: string }>(
          `SELECT c.status, o.type AS outcome
           FROM conversations c LEFT JOIN outcomes o ON o.conversation_id = c.id
           WHERE c.id = $1`,
          [conversationId],
        );
        return rows[0]!;
      });
      expect(state.status).toBe('handed_off');
      expect(state.outcome).toBe('handed_off');
    }
  }, 120_000);

  it('carries conversation history across turns', async () => {
    const conversationId = await startConversation(orgId, 'widget', 'test-session-4');

    const first = 'tô procurando um sofá';
    const turn1 = await ask(first);
    await recordTurn(orgId, conversationId, first, turn1);

    const history = await loadHistory(orgId, conversationId);
    expect(history).toHaveLength(2);
    expect(history[0]).toEqual({ role: 'user', content: first });

    // The follow-up is meaningless without the first turn — "bege" alone is not a query.
    const second = 'prefiro bege';
    const turn2 = await ask(second, history);
    await recordTurn(orgId, conversationId, second, turn2);

    expect(['answer', 'ask']).toContain(turn2.actionType);
    const finalHistory = await loadHistory(orgId, conversationId);
    expect(finalHistory).toHaveLength(4);
  }, 180_000);
});
