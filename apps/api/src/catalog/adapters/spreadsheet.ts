import { withTenant } from '../../db/tenant.js';
import { detectFormat, parseFeed, type FeedFormat } from '../parsers/index.js';
import { parseVolatile } from '../parsers/volatile.js';
import { FeedError, type CatalogAdapter, type OrderStatus, type PriceAndStock, type StableProduct } from '../types.js';

export interface SpreadsheetAdapterConfig {
  /** Row in catalog_uploads holding the merchant's file. */
  uploadId: string;
  organizationId: string;
  format?: FeedFormat;
}

interface LoadedUpload {
  buffer: Buffer;
  contentType?: string;
  uploadedAt: Date;
}

/**
 * Plan B: the merchant has neither a feed URL nor an API, so they upload a spreadsheet.
 *
 * The critical difference from every other adapter is honesty about freshness. There is
 * no live source here — the file was true whenever it was exported, and it has been
 * decaying ever since. So `stale` is ALWAYS true, and `fetchedAt` reports when the file
 * was uploaded, not when we read it.
 *
 * That flag is not pedantry. It is what lets the agent say "R$1.299,90, mas confirmo o
 * valor atual antes de fechar" instead of asserting a price from a file uploaded in
 * March. A spreadsheet merchant gets a working agent with an explicit caveat, which is
 * the honest product — not a confident one that is quietly wrong.
 */
export class SpreadsheetAdapter implements CatalogAdapter {
  readonly kind = 'spreadsheet';
  private cache: LoadedUpload | null = null;

  constructor(private readonly config: SpreadsheetAdapterConfig) {
    if (!config.uploadId) throw new FeedError('Spreadsheet adapter requires an uploadId');
    if (!config.organizationId) throw new FeedError('Spreadsheet adapter requires an organizationId');
  }

  async *fetchCatalog(): AsyncIterable<StableProduct> {
    const upload = await this.load();
    const format = this.config.format ?? detectFormat(upload.buffer, upload.contentType);
    for (const product of parseFeed(upload.buffer, format, upload.contentType)) {
      yield product;
    }
  }

  async getPriceAndStock(skus: string[]): Promise<PriceAndStock[]> {
    if (skus.length === 0) return [];

    const upload = await this.load();
    const format = this.config.format ?? detectFormat(upload.buffer, upload.contentType);
    const volatile = parseVolatile(upload.buffer, format, upload.contentType);

    return skus.map((sku) => {
      const found = volatile.get(sku);
      const base = found ?? { sku, price: null, currency: 'BRL', stock: null, available: null };
      return {
        ...base,
        // When the file was uploaded — not when we parsed it. The agent needs to know how
        // old this claim is, and "we read the file two milliseconds ago" is not the
        // question anyone is asking.
        fetchedAt: upload.uploadedAt,
        stale: true,
      };
    });
  }

  async getOrderStatus(_orderRef: string): Promise<OrderStatus | null> {
    // A spreadsheet of products has no orders in it.
    return null;
  }

  private async load(): Promise<LoadedUpload> {
    if (this.cache) return this.cache;

    // An upload is immutable — replacing the catalog creates a new row and repoints the
    // source — so an unbounded cache is safe here, unlike the feed's TTL.
    //
    // withTenant, not the raw pool: catalog_uploads is RLS-scoped, so a bare query would
    // match zero rows and this would report "upload not found" for a file that exists.
    const row = await withTenant(this.config.organizationId, async (tx) => {
      const { rows } = await tx.query<{ content: Buffer; content_type: string | null; uploaded_at: Date }>(
        `SELECT content, content_type, uploaded_at
         FROM catalog_uploads
         WHERE id = $1`,
        [this.config.uploadId],
      );
      return rows[0];
    });

    if (!row) {
      throw new FeedError(`Upload ${this.config.uploadId} not found for this organization`);
    }

    this.cache = {
      buffer: row.content,
      contentType: row.content_type ?? undefined,
      uploadedAt: row.uploaded_at,
    };
    return this.cache;
  }
}

/** Stores a merchant's uploaded catalog file and returns its id. */
export async function storeUpload(
  organizationId: string,
  filename: string,
  content: Buffer,
  contentType?: string,
): Promise<string> {
  return withTenant(organizationId, async (tx) => {
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO catalog_uploads (organization_id, filename, content_type, content, byte_size)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [organizationId, filename, contentType ?? null, content, content.byteLength],
    );
    return rows[0]!.id;
  });
}
