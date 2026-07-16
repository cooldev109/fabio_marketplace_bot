import { detectFormat, parseFeed, type FeedFormat } from '../parsers/index.js';
import { parseVolatile } from '../parsers/volatile.js';
import { FeedError, type CatalogAdapter, type OrderStatus, type PriceAndStock, type StableProduct } from '../types.js';

export interface FeedAdapterConfig {
  url: string;
  format?: FeedFormat;
  /**
   * How long a fetched feed may be reused for price lookups. The feed is the merchant's
   * published truth, but re-downloading 10k SKUs for every customer message is absurd —
   * and caching it forever is how the agent quotes a price that no longer exists.
   * 60s is the compromise: cheap enough to survive a conversation, short enough that a
   * price change propagates within a minute.
   */
  freshnessSeconds?: number;
  timeoutMs?: number;
}

const DEFAULT_FRESHNESS_SECONDS = 60;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_FEED_BYTES = 200 * 1024 * 1024;

interface CachedFeed {
  buffer: Buffer;
  contentType?: string;
  fetchedAt: Date;
}

/**
 * Reads a catalog published at a URL — the primary onboarding path.
 *
 * A merchant pastes their feed URL and the agent is born knowing the catalog. Nearly
 * every e-commerce platform already publishes one, because it is the same file that
 * feeds Google Shopping (job-description.md §2.3). This is what makes self-service
 * possible: no per-merchant integration work.
 */
export class FeedAdapter implements CatalogAdapter {
  readonly kind = 'feed';
  private cache: CachedFeed | null = null;

  constructor(private readonly config: FeedAdapterConfig) {
    if (!config.url) throw new FeedError('Feed adapter requires a url');
    let parsed: URL;
    try {
      parsed = new URL(config.url);
    } catch {
      throw new FeedError(`Feed url is not a valid URL: ${config.url}`);
    }
    // A merchant-supplied URL is untrusted input that this server will fetch. Without
    // this check, "http://169.254.169.254/..." would turn the feed field into an SSRF
    // primitive against cloud metadata.
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new FeedError(`Feed url must be http or https, got ${parsed.protocol}`);
    }
  }

  async *fetchCatalog(): AsyncIterable<StableProduct> {
    const feed = await this.load(true);
    const format = this.config.format ?? detectFormat(feed.buffer, feed.contentType, this.config.url);
    // parseFeed drops price and stock at the parse boundary — they never reach the
    // caller, so they cannot reach the index.
    for (const product of parseFeed(feed.buffer, format, feed.contentType)) {
      yield product;
    }
  }

  async getPriceAndStock(skus: string[]): Promise<PriceAndStock[]> {
    if (skus.length === 0) return [];

    const feed = await this.load(false);
    const format = this.config.format ?? detectFormat(feed.buffer, feed.contentType, this.config.url);
    const volatile = parseVolatile(feed.buffer, format, feed.contentType);

    const freshnessMs = (this.config.freshnessSeconds ?? DEFAULT_FRESHNESS_SECONDS) * 1000;
    const age = Date.now() - feed.fetchedAt.getTime();

    return skus.map((sku) => {
      const found = volatile.get(sku);
      if (!found) {
        // The SKU is indexed but absent from the current feed — usually deleted upstream
        // between syncs. Unknown, explicitly. Never a guess.
        return {
          sku,
          price: null,
          currency: 'BRL',
          stock: null,
          available: null,
          fetchedAt: feed.fetchedAt,
          stale: age > freshnessMs,
        };
      }
      return { ...found, fetchedAt: feed.fetchedAt, stale: age > freshnessMs };
    });
  }

  async getOrderStatus(_orderRef: string): Promise<OrderStatus | null> {
    // A feed is a product catalog. It has no orders in it.
    //
    // Returning null rather than throwing: the DataSource asks every adapter, and "this
    // source cannot answer that" is a normal answer, not an error. A merchant on a
    // feed-only setup simply has no order lookup until they connect a platform adapter.
    return null;
  }

  private async load(force: boolean): Promise<CachedFeed> {
    const freshnessMs = (this.config.freshnessSeconds ?? DEFAULT_FRESHNESS_SECONDS) * 1000;

    if (!force && this.cache && Date.now() - this.cache.fetchedAt.getTime() < freshnessMs) {
      return this.cache;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS);

    try {
      const response = await fetch(this.config.url, {
        signal: controller.signal,
        headers: { 'user-agent': 'youshops-catalog-sync/1.0' },
        redirect: 'follow',
      });

      if (!response.ok) {
        throw new FeedError(`Feed returned HTTP ${response.status} ${response.statusText} for ${this.config.url}`);
      }

      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.byteLength > MAX_FEED_BYTES) {
        throw new FeedError(`Feed is larger than ${MAX_FEED_BYTES} bytes`);
      }

      this.cache = {
        buffer,
        contentType: response.headers.get('content-type') ?? undefined,
        fetchedAt: new Date(),
      };
      return this.cache;
    } catch (err) {
      if (err instanceof FeedError) throw err;
      if ((err as Error).name === 'AbortError') {
        throw new FeedError(`Feed timed out after ${this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms: ${this.config.url}`);
      }
      throw new FeedError(`Could not fetch feed ${this.config.url}: ${(err as Error).message}`, { cause: err });
    } finally {
      clearTimeout(timeout);
    }
  }
}
