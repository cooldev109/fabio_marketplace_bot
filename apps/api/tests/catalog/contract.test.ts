import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeAdapter } from '../../src/catalog/adapters/fake.js';
import { FeedAdapter } from '../../src/catalog/adapters/feed.js';
import { SpreadsheetAdapter, storeUpload } from '../../src/catalog/adapters/spreadsheet.js';
import { pool } from '../../src/db/pool.js';
import type { CatalogAdapter, StableProduct } from '../../src/catalog/types.js';
import { closeAdminPool, createActor, resetDatabase, testApp } from '../helpers.js';

/**
 * THE CONTRACT.
 *
 * Every adapter must pass this suite, unmodified. It is what makes "supporting a new
 * platform is a few days of work" a measurable claim rather than a hope: when Shopify
 * arrives, the work is done when these tests pass against ShopifyAdapter.
 *
 * If a future adapter needs this suite relaxed to pass, the abstraction has leaked and
 * the subscription economics need re-examining — say so out loud rather than adding an
 * exception here.
 */

const CATALOG: StableProduct[] = [
  {
    sku: 'SOFA-2L-BEG',
    name: 'Sofá 2 Lugares Bege',
    description: 'Sofá em linho bege, ideal para salas pequenas.',
    brand: 'Casa Bella',
    category: 'Sofá',
    attributes: { cor: 'Bege', lugares: '2' },
    images: ['https://cdn.example.com/sofa.jpg'],
    url: 'https://loja.example.com/sofa-2l-beg',
  },
  {
    sku: 'MESA-4L-MAD',
    name: 'Mesa de Jantar 4 Lugares',
    description: null,
    brand: null,
    category: 'Mesa',
    attributes: { material: 'Madeira Maciça' },
    images: [],
    url: null,
  },
];

interface Harness {
  name: string;
  make: () => Promise<CatalogAdapter>;
  /** Spreadsheets have no live source, so their prices are always stale. See ADR-002. */
  expectStale: boolean;
}

let server: Server;
let baseUrl: string;
let orgId: string;
let uploadId: string;

const CSV = [
  'sku;nome;descricao;marca;categoria;cor;lugares;material;preco;estoque;disponibilidade;imagem;link',
  'SOFA-2L-BEG;Sofá 2 Lugares Bege;"Sofá em linho bege, ideal para salas pequenas.";Casa Bella;Sofá;Bege;2;;R$ 1.299,90;7;in stock;https://cdn.example.com/sofa.jpg;https://loja.example.com/sofa-2l-beg',
  'MESA-4L-MAD;Mesa de Jantar 4 Lugares;;;Mesa;;;Madeira Maciça;R$ 899,00;0;out of stock;;',
].join('\n');

beforeAll(async () => {
  const app = testApp();
  await app.ready();
  await resetDatabase();
  const actor = await createActor(app, 'contract@youshops.cloud', 'Contract Shop');
  orgId = actor.organizationId;
  await app.close();

  uploadId = await storeUpload(orgId, 'catalogo.csv', Buffer.from(CSV, 'utf8'), 'text/csv');

  server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8' });
    res.end(CSV);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/feed.csv`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
  await closeAdminPool();
});

const harnesses: Harness[] = [
  {
    name: 'FakeAdapter',
    expectStale: false,
    make: async () =>
      new FakeAdapter({
        products: CATALOG,
        volatile: {
          'SOFA-2L-BEG': { price: 1299.9, stock: 7, currency: 'BRL' },
          'MESA-4L-MAD': { price: 899, stock: 0, currency: 'BRL' },
        },
      }),
  },
  {
    name: 'FeedAdapter',
    expectStale: false,
    make: async () => new FeedAdapter({ url: baseUrl }),
  },
  {
    name: 'SpreadsheetAdapter',
    expectStale: true,
    make: async () => new SpreadsheetAdapter({ uploadId, organizationId: orgId }),
  },
];

describe.each(harnesses)('adapter contract: $name', ({ make, expectStale }) => {
  it('yields the stable catalog', async () => {
    const adapter = await make();
    const products: StableProduct[] = [];
    for await (const p of adapter.fetchCatalog()) products.push(p);

    expect(products).toHaveLength(2);
    const sofa = products.find((p) => p.sku === 'SOFA-2L-BEG')!;
    expect(sofa.name).toBe('Sofá 2 Lugares Bege');
    expect(sofa.category).toBe('Sofá');
  });

  it('NEVER yields price or stock in the stable catalog', async () => {
    const adapter = await make();
    for await (const product of adapter.fetchCatalog()) {
      // The type forbids it, but a type is a promise about compile time. This asserts it
      // at run time, for every adapter, forever. CLAUDE.md invariant 2.
      const keys = Object.keys(product);
      expect(keys).not.toContain('price');
      expect(keys).not.toContain('stock');

      const attrKeys = Object.keys(product.attributes).map((k) => k.toLowerCase());
      for (const banned of ['price', 'preco', 'preço', 'stock', 'estoque', 'quantidade', 'disponibilidade', 'availability']) {
        expect(attrKeys, `${product.sku} leaked a volatile field into attributes`).not.toContain(banned);
      }

      const serialised = JSON.stringify(product);
      expect(serialised).not.toMatch(/R\$/);
    }
  });

  it('resolves price and stock live', async () => {
    const adapter = await make();
    const [sofa] = await adapter.getPriceAndStock(['SOFA-2L-BEG']);

    expect(sofa!.sku).toBe('SOFA-2L-BEG');
    expect(sofa!.price).toBeCloseTo(1299.9);
    expect(sofa!.currency).toBe('BRL');
    expect(sofa!.stock).toBe(7);
    expect(sofa!.available).toBe(true);
    expect(sofa!.fetchedAt).toBeInstanceOf(Date);
  });

  it('reports staleness honestly', async () => {
    const adapter = await make();
    const [result] = await adapter.getPriceAndStock(['SOFA-2L-BEG']);
    // A spreadsheet is never live. A feed just read is. The agent phrases the answer
    // differently based on this flag, so getting it wrong means asserting a price we
    // cannot stand behind.
    expect(result!.stale).toBe(expectStale);
  });

  it('distinguishes sold out from unknown', async () => {
    const adapter = await make();
    const [mesa] = await adapter.getPriceAndStock(['MESA-4L-MAD']);

    expect(mesa!.stock).toBe(0);
    expect(mesa!.available).toBe(false);
  });

  it('returns explicit unknowns for an unknown SKU, never a guess', async () => {
    const adapter = await make();
    const [result] = await adapter.getPriceAndStock(['NAO-EXISTE-999']);

    expect(result).toBeDefined();
    expect(result!.sku).toBe('NAO-EXISTE-999');
    expect(result!.price).toBeNull();
    expect(result!.stock).toBeNull();
    expect(result!.available).toBeNull();
  });

  it('returns one result per requested SKU, in order', async () => {
    const adapter = await make();
    const skus = ['MESA-4L-MAD', 'NAO-EXISTE-999', 'SOFA-2L-BEG'];
    const results = await adapter.getPriceAndStock(skus);

    // Callers zip these against their request. Silently dropping the unknown one would
    // misalign every result after it.
    expect(results.map((r) => r.sku)).toEqual(skus);
  });

  it('handles an empty SKU list without hitting the source', async () => {
    const adapter = await make();
    expect(await adapter.getPriceAndStock([])).toEqual([]);
  });

  it('returns null for an unknown order rather than fabricating one', async () => {
    const adapter = await make();
    expect(await adapter.getOrderStatus('PED-DOES-NOT-EXIST')).toBeNull();
  });

  it('declares its kind', async () => {
    const adapter = await make();
    expect(typeof adapter.kind).toBe('string');
    expect(adapter.kind.length).toBeGreaterThan(0);
  });
});
