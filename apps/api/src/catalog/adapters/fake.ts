import type { CatalogAdapter, OrderStatus, PriceAndStock, StableProduct } from '../types.js';

export interface FakeAdapterConfig {
  products?: StableProduct[];
  volatile?: Record<string, { price?: number | null; stock?: number | null; available?: boolean | null; currency?: string }>;
  orders?: Record<string, OrderStatus>;
  /** Make the adapter fail, to test that callers handle a dead source. */
  failOn?: { fetchCatalog?: boolean; getPriceAndStock?: boolean; getOrderStatus?: boolean };
  stale?: boolean;
}

/**
 * In-memory adapter for tests.
 *
 * It exists so the contract suite has something to run against with zero I/O, and so
 * W3's agent tests can drive a catalog without a database or a network. It is registered
 * as a real adapter kind rather than living in the test folder, because an adapter that
 * cannot be constructed the same way as the others is not evidence that the abstraction
 * holds.
 */
export class FakeAdapter implements CatalogAdapter {
  readonly kind = 'fake';

  constructor(private readonly config: FakeAdapterConfig = {}) {}

  async *fetchCatalog(): AsyncIterable<StableProduct> {
    if (this.config.failOn?.fetchCatalog) throw new Error('fake adapter: fetchCatalog failed');
    for (const product of this.config.products ?? []) {
      yield product;
    }
  }

  async getPriceAndStock(skus: string[]): Promise<PriceAndStock[]> {
    if (this.config.failOn?.getPriceAndStock) throw new Error('fake adapter: getPriceAndStock failed');

    const fetchedAt = new Date();
    return skus.map((sku) => {
      const v = this.config.volatile?.[sku];
      return {
        sku,
        price: v?.price ?? null,
        currency: v?.currency ?? 'BRL',
        stock: v?.stock ?? null,
        available: v?.available ?? (v?.stock !== undefined && v.stock !== null ? v.stock > 0 : null),
        fetchedAt,
        stale: this.config.stale ?? false,
      };
    });
  }

  async getOrderStatus(orderRef: string): Promise<OrderStatus | null> {
    if (this.config.failOn?.getOrderStatus) throw new Error('fake adapter: getOrderStatus failed');
    return this.config.orders?.[orderRef] ?? null;
  }
}
