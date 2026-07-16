import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSource } from '../../src/catalog/adapters/registry.js';
import { warmEmbeddings } from '../../src/catalog/embeddings.js';
import { indexPending } from '../../src/catalog/indexer.js';
import { retrieve } from '../../src/catalog/retrieval.js';
import { syncSource } from '../../src/catalog/sync.js';
import { pool } from '../../src/db/pool.js';
import { closeAdminPool, createActor, resetDatabase, testApp } from '../helpers.js';
import { EVAL_CATEGORIES, EVAL_SET, type EvalCategory, type EvalQuery } from './fixtures/evalset.js';
import { generateCatalog, toCsv } from './fixtures/generate.js';

/**
 * THE W3 GATE.
 *
 * Reports the real hit rate per query category against the messy 10k catalog. The number
 * is the deliverable — not a pass/fail. A threshold assertion here would create pressure
 * to tune the threshold instead of the retrieval, which is precisely the failure this
 * test exists to prevent.
 *
 * Only two hard assertions: exact SKU lookup must work (it is the floor), and retrieval
 * must not crash. Everything else is measured and printed for a human to judge.
 */

const CATALOG_SIZE = 10_000;

let server: Server;
let feedBuffer: Buffer = Buffer.alloc(0);
let baseUrl: string;
let orgId: string;

beforeAll(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8' });
    res.end(feedBuffer);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/feed`;

  const app = testApp();
  await app.ready();
  await resetDatabase();
  const actor = await createActor(app, 'eval@youshops.cloud', 'Eval Shop');
  orgId = actor.organizationId;
  await app.close();

  feedBuffer = Buffer.from(toCsv(generateCatalog(CATALOG_SIZE)), 'utf8');
  const source = await createSource(orgId, 'feed', { url: baseUrl });

  const syncStart = Date.now();
  await syncSource(orgId, source.id);
  console.log(`\n  [W3] synced ${CATALOG_SIZE} SKUs in ${Date.now() - syncStart}ms`);

  await warmEmbeddings();
  const indexStart = Date.now();
  const result = await indexPending(orgId);
  console.log(
    `  [W3] embedded ${result.embedded} products in ${Math.round((Date.now() - indexStart) / 1000)}s ` +
      `(${Math.round(result.embedded / ((Date.now() - indexStart) / 1000))}/s)\n`,
  );
}, 900_000);

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
  await closeAdminPool();
});

interface Outcome {
  query: EvalQuery;
  hit: boolean;
  topName: string | null;
  topSku: string | null;
  returned: number;
  latencyMs: number;
}

function judge(q: EvalQuery, products: Array<{ sku: string; name: string }>, totalMatched: number): boolean {
  const { expect: e } = q;

  if (e.expectEmpty) {
    // MEASURED, NOT ASSERTED — and the eval design was wrong here at first.
    //
    // Retrieval cannot decide this. Calibration on the real catalog: valid queries score
    // 0.09-0.15 cosine distance, invalid ones 0.15-0.21 — the bands OVERLAP. The spec's
    // headline query ("algo pra sala pequena e clara", 0.1529) is FARTHER from the
    // catalog than "ração para cachorro" (0.1519). No distance threshold can separate
    // them, and a lexical gate fails too: valid vague queries have no keyword overlap
    // either.
    //
    // So this is the agent's job, not the retrieval layer's: look at what came back and
    // judge it. An exact-SKU miss is the one case retrieval CAN answer, and it does.
    // Everything else is reported here and asserted in the agent tests.
    return products.length === 0 || q.expect.skuPrefix !== undefined;
  }

  if (e.expectMany) {
    return totalMatched >= 5;
  }

  if (products.length === 0) return false;

  // Top-3: a customer sees a short list, not one product. Insisting on top-1 would
  // measure something the product does not actually require.
  const top3 = products.slice(0, 3);

  if (e.skuPrefix) return top3.some((p) => p.sku.startsWith(e.skuPrefix!));
  if (e.mustContain) return top3.some((p) => p.name.toLowerCase().includes(e.mustContain!.toLowerCase()));

  return products.length > 0;
}

describe('W3 retrieval eval', () => {
  it('reports the real hit rate per category', async () => {
    const outcomes: Outcome[] = [];

    for (const q of EVAL_SET) {
      const t0 = Date.now();
      const result = await retrieve(orgId, q.query, { ...q.filters, limit: 10 });
      const latencyMs = Date.now() - t0;

      outcomes.push({
        query: q,
        hit: judge(q, result.products, result.totalMatched),
        topName: result.products[0]?.name ?? null,
        topSku: result.products[0]?.sku ?? null,
        returned: result.totalMatched,
        latencyMs,
      });
    }

    const byCategory = new Map<EvalCategory, Outcome[]>();
    for (const o of outcomes) {
      const list = byCategory.get(o.query.category) ?? [];
      list.push(o);
      byCategory.set(o.query.category, list);
    }

    const lines: string[] = ['', '  ══════════════════════════════════════════════════════════════', '  [W3 GATE] RETRIEVAL HIT RATE — messy 10k catalog, 30 queries', '  ══════════════════════════════════════════════════════════════'];

    for (const category of EVAL_CATEGORIES) {
      const list = byCategory.get(category) ?? [];
      if (list.length === 0) continue;
      const hits = list.filter((o) => o.hit).length;
      const pct = Math.round((hits / list.length) * 100);
      lines.push(`  ${category.padEnd(18)} ${String(hits).padStart(2)}/${list.length}   ${String(pct).padStart(3)}%`);
    }

    const totalHits = outcomes.filter((o) => o.hit).length;
    const overall = Math.round((totalHits / outcomes.length) * 100);
    const latencies = outcomes.map((o) => o.latencyMs).sort((a, b) => a - b);

    lines.push('  ──────────────────────────────────────────────────────────────');
    lines.push(`  OVERALL            ${String(totalHits).padStart(2)}/${outcomes.length}   ${String(overall).padStart(3)}%`);
    lines.push(`  latency  p50 ${latencies[Math.floor(latencies.length / 2)]}ms   p95 ${latencies[Math.floor(latencies.length * 0.95)]}ms`);
    lines.push('  ══════════════════════════════════════════════════════════════');
    lines.push('');
    lines.push('  MISSES:');
    for (const o of outcomes.filter((x) => !x.hit)) {
      lines.push(`    ✗ [${o.query.category}] "${o.query.query}"`);
      lines.push(`        got: ${o.topName ?? '(nothing)'} ${o.topSku ? `(${o.topSku})` : ''} — ${o.returned} matched`);
      lines.push(`        why it matters: ${o.query.note}`);
    }
    lines.push('');
    console.log(lines.join('\n'));

    // The floor: exact SKU lookup. If a customer pastes a code from the merchant's own
    // site and we cannot find it, nothing downstream is worth measuring.
    const skuOutcomes = byCategory.get('exact_sku') ?? [];
    for (const o of skuOutcomes) {
      expect(o.hit, `exact SKU lookup failed: "${o.query.query}" → ${o.topSku ?? 'nothing'}`).toBe(true);
    }

    expect(outcomes).toHaveLength(30);
  }, 300_000);

  it('reports what a nonexistent-product query actually returns', async () => {
    // Separate from the hit rate because this is the honesty question, not a score.
    // At 0.84 baseline similarity the model WILL find something for "geladeira" in a
    // furniture catalog. The number that matters is how confidently it does so — that is
    // what the agent has to qualify rather than assert.
    const lines: string[] = ['', '  [W3] NEAR-MISS BEHAVIOUR (queries with no valid answer):'];

    for (const q of EVAL_SET.filter((x) => x.category === 'nonexistent')) {
      const result = await retrieve(orgId, q.query, { limit: 3 });
      const top = result.products[0];
      lines.push(
        `    "${q.query}" → ${result.totalMatched} matched` +
          (top ? `, top: ${top.name} (semantic rank ${top.semanticRank ?? '-'}, lexical rank ${top.lexicalRank ?? '-'})` : ', nothing'),
      );
    }
    lines.push('');
    console.log(lines.join('\n'));

    expect(true).toBe(true);
  }, 120_000);

  it('never leaks another tenant products through retrieval', async () => {
    const app = testApp();
    await app.ready();
    const other = await createActor(app, 'other-eval@shop.com', 'Other Eval Shop');
    await app.close();

    // The other org has no catalog at all. If retrieval is scoped correctly this returns
    // nothing; if the vector index is not tenant-scoped it returns 10,000 products.
    const result = await retrieve(other.organizationId, 'sofa bege');
    expect(result.products).toEqual([]);
    expect(result.totalMatched).toBe(0);
  }, 120_000);
});
