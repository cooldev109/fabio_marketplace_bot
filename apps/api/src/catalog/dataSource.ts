import { withTenant } from '../db/tenant.js';
import { buildAdapter, getActiveSource } from './adapters/registry.js';
import type { DataSource, IndexedProduct, OrderStatus, PriceAndStock, ProductFilters } from './types.js';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

/**
 * The single point of contact, implemented.
 *
 * The division of labour is the architecture:
 *
 *   searchProducts / getProduct  -> our own index, populated by sync. Fast, filterable,
 *                                   and it works even when the merchant's platform is
 *                                   down.
 *   getPriceAndStock / getOrderStatus -> the tenant's adapter, live, every time.
 *
 * The agent (W3) sees only these four methods. It never learns whether a tenant is on
 * Shopify, a CSV feed, or a spreadsheet someone emailed over — which is exactly what
 * keeps a new merchant from being a new project (CLAUDE.md invariant 3).
 */
export class PlatformDataSource implements DataSource {
  async searchProducts(
    organizationId: string,
    query: string,
    filters: ProductFilters = {},
  ): Promise<IndexedProduct[]> {
    const limit = Math.min(filters.limit ?? DEFAULT_LIMIT, MAX_LIMIT);
    const offset = filters.offset ?? 0;

    const conditions: string[] = [];
    const params: unknown[] = [];

    if (query.trim()) {
      params.push(`%${query.trim()}%`);
      // W2 is deliberately literal matching. Semantic search over descriptions lands in
      // W3 — pretending to do it now with ILIKE would produce a number that lies about
      // retrieval quality, which is the one thing W3 must measure honestly.
      conditions.push(`(name ILIKE $${params.length} OR description ILIKE $${params.length} OR sku ILIKE $${params.length})`);
    }

    if (filters.category) {
      params.push(filters.category);
      conditions.push(`category = $${params.length}`);
    }

    if (filters.brand) {
      params.push(filters.brand);
      conditions.push(`brand = $${params.length}`);
    }

    if (filters.attributes && Object.keys(filters.attributes).length > 0) {
      params.push(JSON.stringify(filters.attributes));
      // @> uses the GIN index on attributes.
      conditions.push(`attributes @> $${params.length}::jsonb`);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(limit, offset);

    return withTenant(organizationId, async (tx) => {
      const { rows } = await tx.query<IndexedProduct>(
        `SELECT id, organization_id AS "organizationId", source_id AS "sourceId", sku, name,
                description, brand, category, attributes, images, url,
                content_hash AS "contentHash", first_seen_at AS "firstSeenAt", updated_at AS "updatedAt"
         FROM products
         ${where}
         ORDER BY name
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
      );
      return rows;
    });
  }

  async getProduct(organizationId: string, sku: string): Promise<IndexedProduct | null> {
    return withTenant(organizationId, async (tx) => {
      const { rows } = await tx.query<IndexedProduct>(
        `SELECT id, organization_id AS "organizationId", source_id AS "sourceId", sku, name,
                description, brand, category, attributes, images, url,
                content_hash AS "contentHash", first_seen_at AS "firstSeenAt", updated_at AS "updatedAt"
         FROM products WHERE sku = $1`,
        [sku],
      );
      return rows[0] ?? null;
    });
  }

  /**
   * Always live, never cached here. The adapter decides what "live" costs — a platform
   * API call, or a re-read of the feed within its freshness window — but this layer never
   * stores the answer. The moment it does, someone will serve it an hour later.
   */
  async getPriceAndStock(organizationId: string, skus: string[]): Promise<PriceAndStock[]> {
    if (skus.length === 0) return [];

    const source = await getActiveSource(organizationId);
    if (!source) {
      // No source configured: unknown, explicitly. The agent must say it cannot check
      // rather than invent a price.
      const fetchedAt = new Date();
      return skus.map((sku) => ({
        sku,
        price: null,
        currency: 'BRL',
        stock: null,
        available: null,
        fetchedAt,
        stale: true,
      }));
    }

    return buildAdapter(source).getPriceAndStock(skus);
  }

  async getOrderStatus(organizationId: string, orderRef: string): Promise<OrderStatus | null> {
    const source = await getActiveSource(organizationId);
    if (!source) return null;
    return buildAdapter(source).getOrderStatus(orderRef);
  }
}

export const dataSource = new PlatformDataSource();
