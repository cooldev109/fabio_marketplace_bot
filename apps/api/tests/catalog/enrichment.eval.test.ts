import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSource } from '../../src/catalog/adapters/registry.js';
import { warmEmbeddings } from '../../src/catalog/embeddings.js';
import { enrichPending } from '../../src/catalog/enrichment.js';
import { indexPending } from '../../src/catalog/indexer.js';
import { retrieve } from '../../src/catalog/retrieval.js';
import { approveCategory } from '../../src/catalog/review.js';
import { syncSource } from '../../src/catalog/sync.js';
import { pool } from '../../src/db/pool.js';
import { withTenant } from '../../src/db/tenant.js';
import { closeAdminPool, createActor, resetDatabase, testApp } from '../helpers.js';

/**
 * THE W6 GATE: does enrichment actually move the number?
 *
 * A poor catalog is the case enrichment exists for, so the fixture is deliberately poor —
 * real product names, but NO descriptions and NO attributes, the way a lazy feed arrives.
 * Then: measure retrieval, enrich, approve, re-measure. If the number does not move,
 * enrichment is not working, no matter how good the generated fichas read.
 *
 * Real Claude calls. `npm run eval:enrichment`.
 */

// A furniture catalog with names only — no descriptions, no attributes. This is the
// "catálogo pobre" the merchant arrives with and the enrichment is supposed to rescue.
const THIN_CATALOG = [
  ['SOFA-01', 'Sofá Retrátil 3 Lugares Cinza', 'Sofás'],
  ['SOFA-02', 'Sofá 2 Lugares Bege Linho', 'Sofás'],
  ['POLT-01', 'Poltrona Costela Eames Preta', 'Poltronas'],
  ['POLT-02', 'Poltrona Papai Reclinável Marrom', 'Poltronas'],
  ['MESA-01', 'Mesa de Jantar 6 Lugares Madeira', 'Mesas'],
  ['MESA-02', 'Escrivaninha Compacta Branca', 'Mesas'],
  ['LUMI-01', 'Luminária de Chão Articulada Preta', 'Iluminação'],
  ['LUMI-02', 'Abajur de Mesa Cúpula Bege', 'Iluminação'],
  ['CAMA-01', 'Cama Box Casal Baú', 'Camas'],
  ['ESTA-01', 'Estante Nichos Suspensa Branca', 'Estantes'],
];

// Queries by INTENT and USE-CASE, not by product name — the exact case a thin catalog
// cannot answer from its own text, because the words simply are not there.
const QUERIES: Array<{ query: string; expectSku: string; why: string }> = [
  { query: 'algo confortável pra assistir tv deitado', expectSku: 'POLT-02', why: 'reclinável — not in the name as "tv"' },
  { query: 'preciso de um lugar pra trabalhar de casa', expectSku: 'MESA-02', why: 'escrivaninha = home office, never says "trabalhar"' },
  { query: 'quero uma luz pra ler no sofá à noite', expectSku: 'LUMI-01', why: 'luminária de chão = reading light' },
  { query: 'onde guardar minhas coisas embaixo da cama', expectSku: 'CAMA-01', why: 'cama box baú = storage' },
  { query: 'móvel pra deixar livros e enfeites na parede', expectSku: 'ESTA-01', why: 'estante de nichos suspensa' },
  { query: 'sofá que economiza espaço em apê pequeno', expectSku: 'SOFA-01', why: 'retrátil = space-saving' },
];

let server: Server;
let orgId: string;

beforeAll(async () => {
  const csv = [
    'sku;nome;categoria',
    ...THIN_CATALOG.map(([sku, name, cat]) => `${sku};${name};${cat}`),
  ].join('\n');

  server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8' });
    res.end(csv);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;

  const app = testApp();
  await app.ready();
  await resetDatabase();
  const actor = await createActor(app, 'enrich@youshops.cloud', 'Móveis Teste');
  orgId = actor.organizationId;
  await app.close();

  const source = await createSource(orgId, 'feed', { url: `http://127.0.0.1:${port}/feed`, freshnessSeconds: 0 });
  await syncSource(orgId, source.id);
  await warmEmbeddings();
  await indexPending(orgId);
}, 900_000);

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
  await closeAdminPool();
});

async function hitRate(): Promise<{ hits: number; total: number; misses: string[] }> {
  let hits = 0;
  const misses: string[] = [];
  for (const q of QUERIES) {
    const result = await retrieve(orgId, q.query, { limit: 3 });
    const top3 = result.products.slice(0, 3).map((p) => p.sku);
    if (top3.includes(q.expectSku)) hits++;
    else misses.push(`"${q.query}" → esperava ${q.expectSku}, veio [${top3.join(', ') || 'nada'}]`);
  }
  return { hits, total: QUERIES.length, misses };
}

describe('W6 enrichment eval', () => {
  it('measurably improves retrieval on a thin catalog', async () => {
    // BEFORE: names only. The use-case words are not in the catalog, so semantic search
    // has little to grip.
    const before = await hitRate();
    console.log(`\n  [W6 BEFORE] ${before.hits}/${before.total} on names-only catalog`);
    for (const m of before.misses) console.log(`    ✗ ${m}`);

    // Enrich, approve everything, re-embed.
    const enrichResult = await enrichPending(orgId);
    console.log(`\n  [W6] enriched ${enrichResult.enriched} products, $${enrichResult.costUsd.toFixed(4)}`);

    const categories = ['Sofás', 'Poltronas', 'Mesas', 'Iluminação', 'Camas', 'Estantes'];
    for (const c of categories) await approveCategory(orgId, c);

    const reindexed = await indexPending(orgId);
    console.log(`  [W6] re-embedded ${reindexed.embedded} products after enrichment`);

    // AFTER: the fichas gave every product use-case language to match against.
    const after = await hitRate();
    console.log(`\n  [W6 AFTER]  ${after.hits}/${after.total} with enrichment`);
    for (const m of after.misses) console.log(`    ✗ ${m}`);
    console.log(
      `\n  ═══ ENRICHMENT MOVED RETRIEVAL: ${before.hits}/${before.total} → ${after.hits}/${after.total} ═══\n`,
    );

    // The gate. Enrichment must not make retrieval WORSE, and on a thin catalog it should
    // clearly help. If after <= before, the feature earned its cost for nothing and this
    // fails loudly rather than shipping a number that lies.
    expect(after.hits).toBeGreaterThan(before.hits);
  }, 600_000);

  it('NEVER invents a fact the source did not contain', async () => {
    // The hallucination test. The catalog says "Sofá 2 Lugares Bege Linho" — it says
    // nothing about leather, dimensions, or capacity. The ficha must not either.
    const fichas = await withTenant(orgId, async (tx) => {
      const { rows } = await tx.query<{ sku: string; use_case: string; good_for: string; not_for: string }>(
        `SELECT p.sku, e.use_case, e.good_for, e.not_for
         FROM products p JOIN product_enrichment e ON e.product_id = p.id`,
      );
      return rows;
    });

    expect(fichas.length).toBeGreaterThan(0);

    for (const f of fichas) {
      const text = `${f.use_case} ${f.good_for} ${f.not_for}`.toLowerCase();
      // A bege linho sofa must never be described as leather. This is the specific lie
      // that damages a merchant's credibility with a customer.
      if (f.sku === 'SOFA-02') {
        expect(text, `${f.sku} ficha invented a material`).not.toMatch(/couro|veludo|suede/);
      }
      // No ficha should state a specific measurement — none is in any source row.
      expect(text, `${f.sku} ficha invented a measurement`).not.toMatch(/\d+\s?(cm|metro|m²|kg|litros)/);
    }
  }, 60_000);
});
