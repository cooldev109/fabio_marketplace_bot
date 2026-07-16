import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createSource } from '../../src/catalog/adapters/registry.js';
import { dataSource } from '../../src/catalog/dataSource.js';
import { syncSource } from '../../src/catalog/sync.js';
import { pool } from '../../src/db/pool.js';
import { withTenant } from '../../src/db/tenant.js';
import { closeAdminPool, createActor, resetDatabase, testApp } from '../helpers.js';
import { generateCatalog, toCsv } from './fixtures/generate.js';

/**
 * The two W2 invariants that are not allowed to fail.
 *
 * Both are enforced in more than one place on purpose: types, a parser boundary, a
 * database constraint, and these tests. Any single mechanism can be worked around by a
 * future contributor in a hurry; all four cannot be, quietly.
 */

let server: Server;
let feedBody = '';
let baseUrl: string;

beforeAll(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8' });
    res.end(feedBody);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/feed`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
  await closeAdminPool();
});

async function makeOrg(email: string, name: string): Promise<string> {
  const app = testApp();
  await app.ready();
  const actor = await createActor(app, email, name);
  await app.close();
  return actor.organizationId;
}

describe('INVARIANT: price and stock never reach the index', () => {
  let orgId: string;

  beforeEach(async () => {
    await resetDatabase();
    orgId = await makeOrg('invariant@youshops.cloud', 'Invariant Shop');
  });

  it('the products table has no price or stock column at all', async () => {
    const { rows } = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'products'`,
    );
    const columns = rows.map((r) => r.column_name.toLowerCase());

    // The strongest form of the guarantee: there is nowhere to put a price. Someone
    // would have to write a migration to break this, which is a reviewable act.
    for (const banned of ['price', 'preco', 'sale_price', 'stock', 'estoque', 'quantity', 'availability', 'inventory']) {
      expect(columns, `products.${banned} must not exist`).not.toContain(banned);
    }
  });

  it('a feed full of prices ingests with no price anywhere in the index', async () => {
    // The fixture's CSV carries preco, preco_promocional, estoque and disponibilidade on
    // every row — exactly like a real feed. All of it must be dropped at the parse
    // boundary.
    feedBody = toCsv(generateCatalog(200));
    const source = await createSource(orgId, 'feed', { url: baseUrl });
    await syncSource(orgId, source.id);

    const leaked = await withTenant(orgId, async (tx) => {
      const { rows } = await tx.query<{ sku: string; attributes: Record<string, string> }>(
        'SELECT sku, attributes FROM products',
      );
      return rows.filter((r) =>
        Object.keys(r.attributes).some((k) =>
          ['price', 'preco', 'preço', 'preco_promocional', 'sale_price', 'stock', 'estoque', 'disponibilidade', 'availability', 'quantidade'].includes(
            k.toLowerCase(),
          ),
        ),
      );
    });

    expect(leaked, `${leaked.length} products leaked volatile data into attributes`).toEqual([]);
  });

  it('the database itself rejects a price smuggled into attributes', async () => {
    const source = await createSource(orgId, 'feed', { url: baseUrl });

    // The mechanical enforcement. Even a developer writing raw SQL, bypassing the parser
    // and the types entirely, cannot put a price in the index.
    await expect(
      withTenant(orgId, async (tx) => {
        await tx.query(
          `INSERT INTO products (organization_id, source_id, sku, name, attributes, content_hash)
           VALUES ($1, $2, 'HACK-1', 'Contrabando', '{"preco": "1299.90"}'::jsonb, 'x')`,
          [orgId, source.id],
        );
      }),
    ).rejects.toThrow(/products_no_volatile_attributes/);
  });

  it('rejects the English spelling too', async () => {
    const source = await createSource(orgId, 'feed', { url: baseUrl });
    await expect(
      withTenant(orgId, async (tx) => {
        await tx.query(
          `INSERT INTO products (organization_id, source_id, sku, name, attributes, content_hash)
           VALUES ($1, $2, 'HACK-2', 'Smuggled', '{"stock": "5"}'::jsonb, 'x')`,
          [orgId, source.id],
        );
      }),
    ).rejects.toThrow(/products_no_volatile_attributes/);
  });

  it('price comes back live from the adapter, not from storage', async () => {
    feedBody = [
      'sku;nome;preco;estoque;disponibilidade',
      'LIVE-1;Produto Vivo;R$ 100,00;5;in stock',
    ].join('\n');
    const source = await createSource(orgId, 'feed', { url: baseUrl });
    await syncSource(orgId, source.id);

    const [before] = await dataSource.getPriceAndStock(orgId, ['LIVE-1']);
    expect(before!.price).toBeCloseTo(100);
    expect(before!.stock).toBe(5);

    // The merchant changes the price and sells out. No re-sync happens — the index still
    // holds the old stable data, and it should, because none of this is stable data.
    feedBody = [
      'sku;nome;preco;estoque;disponibilidade',
      'LIVE-1;Produto Vivo;R$ 79,90;0;out of stock',
    ].join('\n');

    // freshnessSeconds: 0 so the adapter re-reads rather than serving its 60s cache.
    const liveSource = await createSource(orgId, 'feed', { url: baseUrl, freshnessSeconds: 0 });
    await withTenant(orgId, async (tx) => {
      await tx.query('UPDATE catalog_sources SET is_active = false WHERE id = $1', [source.id]);
    });

    const [after] = await dataSource.getPriceAndStock(orgId, ['LIVE-1']);

    // This is the whole architecture in one assertion: the price moved without a sync,
    // because it was never stored in the first place.
    expect(after!.price).toBeCloseTo(79.9);
    expect(after!.stock).toBe(0);
    expect(after!.available).toBe(false);
    expect(liveSource.id).toBeDefined();
  });
});

describe('INVARIANT: two tenants with the same SKU never collide', () => {
  let shopA: string;
  let shopB: string;

  beforeEach(async () => {
    await resetDatabase();
    shopA = await makeOrg('a@shop-a.com', 'Shop A');
    shopB = await makeOrg('b@shop-b.com', 'Shop B');
  });

  it('the same SKU code means different products in different shops', async () => {
    // "CAMISETA-P" is a shirt at one merchant and a completely different shirt at
    // another. Nothing stops two shops picking the same code — they have never heard of
    // each other.
    feedBody = ['sku;nome;descricao;preco;estoque', 'CAMISETA-P;Camiseta Preta Shop A;Algodão premium;R$ 59,90;10'].join('\n');
    const sourceA = await createSource(shopA, 'feed', { url: baseUrl });
    await syncSource(shopA, sourceA.id);

    feedBody = ['sku;nome;descricao;preco;estoque', 'CAMISETA-P;Camiseta Polo Shop B;Piquet;R$ 129,90;3'].join('\n');
    const sourceB = await createSource(shopB, 'feed', { url: baseUrl, freshnessSeconds: 0 });
    await syncSource(shopB, sourceB.id);

    const productA = await dataSource.getProduct(shopA, 'CAMISETA-P');
    const productB = await dataSource.getProduct(shopB, 'CAMISETA-P');

    expect(productA!.name).toBe('Camiseta Preta Shop A');
    expect(productB!.name).toBe('Camiseta Polo Shop B');
    expect(productA!.id).not.toBe(productB!.id);
  });

  it('neither shop can see the other product through search', async () => {
    feedBody = ['sku;nome;preco', 'CAMISETA-P;Camiseta Preta Shop A;R$ 59,90'].join('\n');
    const sourceA = await createSource(shopA, 'feed', { url: baseUrl });
    await syncSource(shopA, sourceA.id);

    feedBody = ['sku;nome;preco', 'CAMISETA-P;Camiseta Polo Shop B;R$ 129,90'].join('\n');
    const sourceB = await createSource(shopB, 'feed', { url: baseUrl, freshnessSeconds: 0 });
    await syncSource(shopB, sourceB.id);

    const resultsA = await dataSource.searchProducts(shopA, 'Camiseta');
    const resultsB = await dataSource.searchProducts(shopB, 'Camiseta');

    expect(resultsA.map((p) => p.name)).toEqual(['Camiseta Preta Shop A']);
    expect(resultsB.map((p) => p.name)).toEqual(['Camiseta Polo Shop B']);
  });

  it('a sync for one shop never deletes the other shop products', async () => {
    // deleteMissing removes SKUs absent from the feed. Scoped wrongly, Shop B's sync
    // would wipe Shop A's catalog — the kind of bug that ends a business.
    feedBody = ['sku;nome;preco', 'CAMISETA-P;Camiseta Shop A;R$ 59,90', 'CALCA-M;Calça Shop A;R$ 199,90'].join('\n');
    const sourceA = await createSource(shopA, 'feed', { url: baseUrl });
    await syncSource(shopA, sourceA.id);

    feedBody = ['sku;nome;preco', 'CAMISETA-P;Camiseta Shop B;R$ 129,90'].join('\n');
    const sourceB = await createSource(shopB, 'feed', { url: baseUrl, freshnessSeconds: 0 });
    const result = await syncSource(shopB, sourceB.id);

    expect(result.deleted).toBe(0);

    const stillThere = await dataSource.searchProducts(shopA, '');
    expect(stillThere).toHaveLength(2);
  });

  it('price lookups do not cross tenants', async () => {
    feedBody = ['sku;nome;preco;estoque', 'CAMISETA-P;Camiseta Shop A;R$ 59,90;10'].join('\n');
    const sourceA = await createSource(shopA, 'feed', { url: baseUrl, freshnessSeconds: 0 });
    await syncSource(shopA, sourceA.id);
    const [priceA] = await dataSource.getPriceAndStock(shopA, ['CAMISETA-P']);

    feedBody = ['sku;nome;preco;estoque', 'CAMISETA-P;Camiseta Shop B;R$ 129,90;3'].join('\n');
    const sourceB = await createSource(shopB, 'feed', { url: baseUrl, freshnessSeconds: 0 });
    await syncSource(shopB, sourceB.id);
    const [priceB] = await dataSource.getPriceAndStock(shopB, ['CAMISETA-P']);

    expect(priceA!.price).toBeCloseTo(59.9);
    expect(priceB!.price).toBeCloseTo(129.9);
  });
});
