/**
 * The vocabulary of the catalog layer.
 *
 * The split below is the whole architecture in one file: StableProduct is what a product
 * IS, PriceAndStock is what it COSTS AND WHETHER YOU CAN HAVE IT. The first is indexed
 * and searched. The second is fetched live, every time, and never stored.
 *
 * They are separate types rather than optional fields on one type, so that "just cache
 * the price on the product" is not a small edit — it is a type error, then a database
 * constraint violation, then a failing test. See CLAUDE.md invariant 2.
 */

/** The stable half. Safe to index, safe to serve from our own store. */
export interface StableProduct {
  sku: string;
  name: string;
  description?: string | null;
  brand?: string | null;
  category?: string | null;
  /** Structured facets: colour, size, material. Never price or stock — the database rejects those keys. */
  attributes: Record<string, string>;
  images: string[];
  url?: string | null;
}

/** A product as stored, with sync bookkeeping. */
export interface IndexedProduct extends StableProduct {
  id: string;
  organizationId: string;
  sourceId: string;
  contentHash: string;
  firstSeenAt: Date;
  updatedAt: Date;
}

/**
 * The volatile half. Note `fetchedAt` and `stale`: callers are told how fresh this is,
 * because "the price is R$99" and "the price was R$99 four hours ago" are different
 * claims and the agent must be able to tell the customer which one it is making.
 */
export interface PriceAndStock {
  sku: string;
  /** null = the source has no price for this SKU. Not "free", not zero — unknown. */
  price: number | null;
  currency: string;
  /** Quantity, when the source reports one. null = unknown. 0 = genuinely sold out. */
  stock: number | null;
  /**
   * Whether it can be bought. Separate from `stock` because many feeds carry
   * `availability: in stock` with no quantity at all — inventing a quantity from that
   * would be fabricating data the merchant never gave us.
   */
  available: boolean | null;
  fetchedAt: Date;
  /**
   * True when the value did not come from a live read — e.g. a spreadsheet imported last
   * Tuesday. The agent must qualify a stale price rather than assert it.
   */
  stale: boolean;
}

export interface OrderStatus {
  ref: string;
  status: string;
  placedAt?: Date | null;
  updatedAt?: Date | null;
  items?: Array<{ sku: string; quantity: number }>;
  tracking?: { carrier?: string; code?: string; url?: string } | null;
}

export interface ProductFilters {
  category?: string;
  brand?: string;
  /** Exact-match facets, ANDed: { cor: 'azul', tamanho: 'P' } */
  attributes?: Record<string, string>;
  limit?: number;
  offset?: number;
}

/**
 * THE single point of contact.
 *
 * The agent (W3) knows only this. It never learns that a tenant is on Shopify, or that
 * their catalog arrived as a CSV a colleague uploaded by hand. Supporting a new platform
 * is a new CatalogAdapter behind this interface — never a change to the agent.
 *
 * This is what keeps the subscription economics working: the product must not grow in
 * complexity per customer (CLAUDE.md invariant 3).
 */
export interface DataSource {
  searchProducts(organizationId: string, query: string, filters?: ProductFilters): Promise<IndexedProduct[]>;
  getProduct(organizationId: string, sku: string): Promise<IndexedProduct | null>;
  getPriceAndStock(organizationId: string, skus: string[]): Promise<PriceAndStock[]>;
  getOrderStatus(organizationId: string, orderRef: string): Promise<OrderStatus | null>;
}

/**
 * What each platform implements.
 *
 * Three methods. If supporting a new platform ever needs more than these, the
 * abstraction has leaked and the "days of work per adapter" claim is dead — say so
 * rather than widening the interface quietly.
 */
export interface CatalogAdapter {
  readonly kind: string;

  /**
   * The stable catalog, streamed. An async iterable rather than an array because a 10k
   * SKU feed should not have to exist in memory all at once, and a 100k one certainly
   * should not.
   */
  fetchCatalog(): AsyncIterable<StableProduct>;

  /** Live. Called on every response that mentions a price. Must be fast. */
  getPriceAndStock(skus: string[]): Promise<PriceAndStock[]>;

  /** Live. Returns null when the source cannot answer, not a fabricated status. */
  getOrderStatus(orderRef: string): Promise<OrderStatus | null>;
}

export interface CatalogSourceRecord {
  id: string;
  organizationId: string;
  kind: string;
  config: Record<string, unknown>;
  isActive: boolean;
}

/**
 * Raised when a source is malformed. Carries enough detail to tell a merchant what is
 * wrong with THEIR file — "row 4172: missing sku" beats "sync failed".
 */
export class FeedError extends Error {
  constructor(
    message: string,
    readonly detail?: { row?: number; sku?: string; cause?: unknown },
  ) {
    super(message);
    this.name = 'FeedError';
  }
}
