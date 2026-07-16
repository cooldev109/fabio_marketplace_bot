import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createSource } from '../../src/catalog/adapters/registry.js';
import { dataSource } from '../../src/catalog/dataSource.js';
import { syncSource } from '../../src/catalog/sync.js';
import { pool } from '../../src/db/pool.js';
import { withTenant } from '../../src/db/tenant.js';
import { closeAdminPool, createActor, resetDatabase, testApp } from '../helpers.js';
import { generateCatalog, toCsv, toJson, toXml, type GeneratedProduct } from './fixtures/generate.js';

/**
 * The W2 test gate.
 *
 * The 10k fixture is deliberately messy — missing descriptions, inconsistent categories,
 * drifting attribute keys, Brazilian number formatting. Clean data here would sail
 * through and then lie to W3 about retrieval quality.
 */

const CATALOG_SIZE = 10_000;

let server: Server;
// A Buffer, not a string: the encoding tests need to serve raw Latin-1 bytes, and a
// string would be re-encoded as UTF-8 on the way out — testing nothing.
let feedBuffer: Buffer = Buffer.alloc(0);
let feedContentType = 'text/csv; charset=utf-8';
let feedStatus = 200;
let baseUrl: string;

function setFeed(body: string | Buffer, contentType = 'text/csv; charset=utf-8', status = 200): void {
  feedBuffer = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  feedContentType = contentType;
  feedStatus = status;
}

beforeAll(async () => {
  server = createServer((_req, res) => {
    res.writeHead(feedStatus, { 'content-type': feedContentType });
    res.end(feedBuffer);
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

function serveCsv(products: GeneratedProduct[]): void {
  setFeed(toCsv(products));
}

describe('catalog sync', () => {
  let orgId: string;

  beforeEach(async () => {
    await resetDatabase();
    orgId = await makeOrg('sync@youshops.cloud', 'Sync Shop');
  });

  describe('10,000 SKUs', () => {
    it('ingests a messy 10k-SKU feed and reports the time', async () => {
      const products = generateCatalog(CATALOG_SIZE);
      serveCsv(products);

      const source = await createSource(orgId, 'feed', { url: baseUrl });
      const result = await syncSource(orgId, source.id);

      expect(result.status).toBe('ok');
      expect(result.productsSeen).toBe(CATALOG_SIZE);
      expect(result.created).toBe(CATALOG_SIZE);
      expect(result.updated).toBe(0);
      expect(result.unchanged).toBe(0);

      const stored = await withTenant(orgId, async (tx) => {
        const { rows } = await tx.query<{ n: number }>('SELECT count(*)::int AS n FROM products');
        return rows[0]!.n;
      });
      expect(stored).toBe(CATALOG_SIZE);

      // Reported, not asserted against a threshold — a number that moves with the
      // hardware would make this test flaky and prove nothing. The value is the record.
      console.log(`\n  [W2 GATE] initial 10k sync: ${result.durationMs}ms (${Math.round(CATALOG_SIZE / (result.durationMs / 1000))} SKU/s)\n`);
    });

    it('preserves the mess rather than sanitising it', async () => {
      const products = generateCatalog(CATALOG_SIZE);
      serveCsv(products);
      const source = await createSource(orgId, 'feed', { url: baseUrl });
      await syncSource(orgId, source.id);

      const stats = await withTenant(orgId, async (tx) => {
        const { rows } = await tx.query(`
          SELECT count(*) FILTER (WHERE description IS NULL OR description = '')::int AS no_description,
                 count(*) FILTER (WHERE brand IS NULL OR brand = '')::int AS no_brand,
                 count(DISTINCT category)::int AS distinct_categories
          FROM products
        `);
        return rows[0]!;
      });

      // If these come back clean, the fixture has stopped being realistic and W3's
      // retrieval numbers will be optimistic fiction.
      expect(stats.no_description).toBeGreaterThan(CATALOG_SIZE * 0.2);
      expect(stats.no_brand).toBeGreaterThan(CATALOG_SIZE * 0.2);
      expect(stats.distinct_categories).toBeGreaterThan(20);

      console.log(
        `\n  [W2 GATE] catalog mess: ${stats.no_description} without description, ` +
          `${stats.no_brand} without brand, ${stats.distinct_categories} category spellings\n`,
      );
    });
  });

  describe('incremental sync', () => {
    it('touches exactly the changed rows — not a full reindex', async () => {
      const products = generateCatalog(CATALOG_SIZE);
      serveCsv(products);
      const source = await createSource(orgId, 'feed', { url: baseUrl });
      await syncSource(orgId, source.id);

      const before = await withTenant(orgId, async (tx) => {
        const { rows } = await tx.query<{ sku: string; updated_at: Date }>(
          'SELECT sku, updated_at FROM products ORDER BY sku',
        );
        return new Map(rows.map((r) => [r.sku, r.updated_at.getTime()]));
      });

      // Change exactly 5 products.
      const changed = [products[10]!, products[500]!, products[1234]!, products[7777]!, products[9999]!];
      for (const p of changed) p.name = `${p.name} ATUALIZADO`;
      serveCsv(products);

      const result = await syncSource(orgId, source.id);

      expect(result.updated).toBe(5);
      expect(result.created).toBe(0);
      expect(result.deleted).toBe(0);
      expect(result.unchanged).toBe(CATALOG_SIZE - 5);

      // The counters could lie. This checks the database: exactly 5 rows have a new
      // updated_at, and 9,995 were not written at all.
      const after = await withTenant(orgId, async (tx) => {
        const { rows } = await tx.query<{ sku: string; updated_at: Date }>(
          'SELECT sku, updated_at FROM products ORDER BY sku',
        );
        return new Map(rows.map((r) => [r.sku, r.updated_at.getTime()]));
      });

      const touched = [...after.entries()].filter(([sku, ts]) => before.get(sku) !== ts).map(([sku]) => sku);
      expect(touched.sort()).toEqual(changed.map((p) => p.sku).sort());

      console.log(`\n  [W2 GATE] incremental re-sync of 10k with 5 changes: ${result.durationMs}ms, ${touched.length} rows written\n`);
    });

    it('a re-sync with no changes writes nothing', async () => {
      const products = generateCatalog(500);
      serveCsv(products);
      const source = await createSource(orgId, 'feed', { url: baseUrl });
      await syncSource(orgId, source.id);

      const result = await syncSource(orgId, source.id);

      expect(result.unchanged).toBe(500);
      expect(result.created).toBe(0);
      expect(result.updated).toBe(0);
    });

    it('removes products that disappeared from the feed', async () => {
      const products = generateCatalog(100);
      serveCsv(products);
      const source = await createSource(orgId, 'feed', { url: baseUrl });
      await syncSource(orgId, source.id);

      serveCsv(products.slice(0, 90));
      const result = await syncSource(orgId, source.id);

      // A product the merchant stopped selling must stop being recommended.
      expect(result.deleted).toBe(10);
      const remaining = await withTenant(orgId, async (tx) => {
        const { rows } = await tx.query<{ n: number }>('SELECT count(*)::int AS n FROM products');
        return rows[0]!.n;
      });
      expect(remaining).toBe(90);
    });
  });

  describe('malformed feeds fail loudly and specifically', () => {
    async function expectSyncError(body: string, contentType: string, pattern: RegExp): Promise<void> {
      setFeed(body, contentType);
      const source = await createSource(orgId, 'feed', { url: baseUrl });
      await expect(syncSource(orgId, source.id)).rejects.toThrow(pattern);
    }

    it('rejects a CSV with no SKU column, naming what it found', async () => {
      await expectSyncError('titulo;valor\nCadeira;10\n', 'text/csv', /no SKU column.*Found: titulo, valor/s);
    });

    it('rejects a CSV with no name column', async () => {
      await expectSyncError('sku;valor\nABC-1;10\n', 'text/csv', /no product name column/);
    });

    it('rejects a row with an empty SKU, naming the row', async () => {
      await expectSyncError('sku;nome\nABC-1;Cadeira\n;Mesa\n', 'text/csv', /Row 3: SKU is empty/);
    });

    it('rejects duplicate SKUs instead of silently keeping one', async () => {
      await expectSyncError(
        'sku;nome\nABC-1;Cadeira\nABC-1;Cadeira Diferente\n',
        'text/csv',
        /Duplicate SKU 'ABC-1'/,
      );
    });

    it('rejects broken XML', async () => {
      await expectSyncError('<?xml version="1.0"?><rss><channel><item><g:id>A', 'application/xml', /XML|Feed/i);
    });

    it('rejects XML with no items', async () => {
      await expectSyncError('<?xml version="1.0"?><rss><channel><title>Vazio</title></channel></rss>', 'application/xml', /no <item>/);
    });

    it('rejects broken JSON', async () => {
      await expectSyncError('{"products": [{"sku": "A"', 'application/json', /JSON could not be parsed/);
    });

    it('rejects an empty feed', async () => {
      await expectSyncError('', 'text/csv', /empty/i);
    });

    it('reports an HTTP failure with the status', async () => {
      setFeed('Not Found', 'text/plain', 404);
      const source = await createSource(orgId, 'feed', { url: baseUrl });
      await expect(syncSource(orgId, source.id)).rejects.toThrow(/HTTP 404/);
    });

    it('records the failure reason on the sync run', async () => {
      setFeed('titulo;valor\nCadeira;10\n');
      const source = await createSource(orgId, 'feed', { url: baseUrl });
      await expect(syncSource(orgId, source.id)).rejects.toThrow();

      const run = await withTenant(orgId, async (tx) => {
        const { rows } = await tx.query<{ status: string; error: string }>(
          'SELECT status, error FROM sync_runs ORDER BY started_at DESC LIMIT 1',
        );
        return rows[0]!;
      });

      // "Sync failed" with no reason is how a catalog goes stale for a week unnoticed.
      expect(run.status).toBe('failed');
      expect(run.error).toMatch(/no SKU column/);
    });

    it('rejects a non-http feed url at configuration time, not at sync time', async () => {
      // A merchant-supplied URL is untrusted input this server will fetch.
      await expect(createSource(orgId, 'feed', { url: 'file:///etc/passwd' })).rejects.toThrow(/http or https/);
    });
  });

  describe('encoding', () => {
    it('reads a Latin-1 feed without mangling accents', async () => {
      // The realistic Brazilian failure: an ERP exports Latin-1, we decode as UTF-8, and
      // "Refrigeração" becomes "Refrigera��o" — indexed, embedded, and served to
      // customers. It never throws; it just quietly corrupts.
      const csv = 'sku;nome;descricao;categoria\nREF-1;Açaí & Refrigeração;Móvel com pé de madeira;Decoração\n';
      // Raw Latin-1 bytes, and NO charset in the Content-Type — the common case, which
      // forces real detection rather than trusting a declaration.
      setFeed(Buffer.from(csv, 'latin1'), 'text/csv');

      const source = await createSource(orgId, 'feed', { url: baseUrl });
      await syncSource(orgId, source.id);

      const product = await dataSource.getProduct(orgId, 'REF-1');
      expect(product!.name).toBe('Açaí & Refrigeração');
      expect(product!.description).toBe('Móvel com pé de madeira');
      expect(product!.category).toBe('Decoração');
      expect(product!.name).not.toContain('�');
    });

    it('reads a UTF-8 feed with a BOM', async () => {
      // Explicit BOM bytes rather than a ﻿ string literal, so this tests what a real
      // Windows-exported file actually sends down the wire.
      const csv = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('sku;nome\nBOM-1;Sofá Cinza\n', 'utf8')]);
      setFeed(csv, 'text/csv');

      const source = await createSource(orgId, 'feed', { url: baseUrl });
      await syncSource(orgId, source.id);

      const product = await dataSource.getProduct(orgId, 'BOM-1');
      expect(product!.name).toBe('Sofá Cinza');
      expect(product!.sku).toBe('BOM-1');
    });
  });

  describe('formats', () => {
    it('ingests XML (Google Shopping RSS)', async () => {
      const products = generateCatalog(50);
      setFeed(toXml(products), 'application/xml');

      const source = await createSource(orgId, 'feed', { url: baseUrl });
      const result = await syncSource(orgId, source.id);

      expect(result.created).toBe(50);
      const product = await dataSource.getProduct(orgId, products[0]!.sku);
      expect(product!.name).toBe(products[0]!.name);
    });

    it('ingests JSON', async () => {
      const products = generateCatalog(50);
      setFeed(toJson(products), 'application/json');

      const source = await createSource(orgId, 'feed', { url: baseUrl });
      const result = await syncSource(orgId, source.id);

      expect(result.created).toBe(50);
      const product = await dataSource.getProduct(orgId, products[0]!.sku);
      expect(product!.name).toBe(products[0]!.name);
    });
  });
});
