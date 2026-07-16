import { createHash } from 'node:crypto';
import { withTenant } from '../db/tenant.js';
import { buildAdapter, getSource } from './adapters/registry.js';
import { FeedError, type StableProduct } from './types.js';

export interface SyncResult {
  runId: string;
  status: 'ok' | 'failed';
  productsSeen: number;
  created: number;
  updated: number;
  unchanged: number;
  deleted: number;
  durationMs: number;
  error?: string;
}

const UPSERT_BATCH_SIZE = 500;

/**
 * Hash of the stable fields, and only the stable fields.
 *
 * This is the mechanism that makes sync incremental: a product whose hash matches what
 * we stored is skipped entirely — no UPDATE, no index churn, no embedding recomputation
 * in W3 (which is where this stops being an optimisation and starts being the difference
 * between a 12-second sync and a very expensive one).
 *
 * Key order is normalised because JSON.stringify preserves insertion order, and a feed
 * that emits the same attributes in a different order on Tuesday would otherwise look
 * like 10,000 changed products.
 */
export function hashProduct(p: StableProduct): string {
  const canonical = JSON.stringify({
    sku: p.sku,
    name: p.name,
    description: p.description ?? null,
    brand: p.brand ?? null,
    category: p.category ?? null,
    attributes: sortKeys(p.attributes),
    images: [...p.images].sort(),
    url: p.url ?? null,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function sortKeys(obj: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(obj).sort(([a], [b]) => a.localeCompare(b)));
}

/**
 * Pulls a source's catalog into the stable index.
 *
 * Never writes price or stock — there is nowhere to put them (the schema has no such
 * columns) and the parser dropped them before they got here.
 */
export async function syncSource(organizationId: string, sourceId: string): Promise<SyncResult> {
  const startedAt = Date.now();

  const source = await getSource(organizationId, sourceId);
  if (!source) throw new FeedError(`Source ${sourceId} not found for this organization`);

  const runId = await withTenant(organizationId, async (tx) => {
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO sync_runs (organization_id, source_id, status) VALUES ($1, $2, 'running') RETURNING id`,
      [organizationId, sourceId],
    );
    return rows[0]!.id;
  });

  try {
    const adapter = buildAdapter(source);

    // Existing hashes, read once. For 10k SKUs this is a few hundred KB — far cheaper
    // than 10k individual SELECTs, and it is what lets us decide create/update/skip
    // without touching the database per product.
    const existing = await withTenant(organizationId, async (tx) => {
      const { rows } = await tx.query<{ sku: string; content_hash: string }>(
        `SELECT sku, content_hash FROM products WHERE source_id = $1`,
        [sourceId],
      );
      return new Map(rows.map((r) => [r.sku, r.content_hash]));
    });

    const seen = new Set<string>();
    const toWrite: Array<StableProduct & { hash: string }> = [];
    let created = 0;
    let updated = 0;
    let unchanged = 0;
    let productsSeen = 0;

    for await (const product of adapter.fetchCatalog()) {
      productsSeen++;

      // A feed with the same SKU twice is a merchant data error, not something to
      // silently last-write-wins. Whichever row we kept would be a coin flip, and the
      // agent would quote whichever one it happened to index.
      if (seen.has(product.sku)) {
        throw new FeedError(`Duplicate SKU '${product.sku}' in feed (seen at product ${productsSeen})`, {
          sku: product.sku,
          row: productsSeen,
        });
      }
      seen.add(product.sku);

      const hash = hashProduct(product);
      const previous = existing.get(product.sku);

      if (previous === hash) {
        unchanged++;
        continue;
      }

      if (previous === undefined) created++;
      else updated++;

      toWrite.push({ ...product, hash });

      if (toWrite.length >= UPSERT_BATCH_SIZE) {
        await upsertBatch(organizationId, sourceId, toWrite.splice(0, toWrite.length));
      }
    }

    if (toWrite.length > 0) {
      await upsertBatch(organizationId, sourceId, toWrite);
    }

    // Gone from the feed means gone from the shop. Leaving them indexed means the agent
    // recommends products the merchant no longer sells.
    const deleted = await deleteMissing(organizationId, sourceId, seen);

    const durationMs = Date.now() - startedAt;
    await finishRun(organizationId, runId, sourceId, 'ok', {
      productsSeen,
      created,
      updated,
      unchanged,
      deleted,
    });

    return { runId, status: 'ok', productsSeen, created, updated, unchanged, deleted, durationMs };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await finishRun(organizationId, runId, sourceId, 'failed', {}, message);

    // Rethrow. A failed sync must be loud: onboarding shows it, and a merchant whose
    // catalog silently stopped updating is a merchant whose agent silently went wrong.
    throw err;
  }
}

async function upsertBatch(
  organizationId: string,
  sourceId: string,
  batch: Array<StableProduct & { hash: string }>,
): Promise<void> {
  if (batch.length === 0) return;

  await withTenant(organizationId, async (tx) => {
    // One statement per batch via unnest, rather than one per product. At 10k SKUs the
    // round-trip cost dominates everything else.
    await tx.query(
      `INSERT INTO products (organization_id, source_id, sku, name, description, brand, category, attributes, images, url, content_hash)
       SELECT $1, $2, u.sku, u.name, u.description, u.brand, u.category, u.attributes::jsonb, u.images::jsonb, u.url, u.content_hash
       FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[], $11::text[])
         AS u(sku, name, description, brand, category, attributes, images, url, content_hash)
       ON CONFLICT (organization_id, sku) DO UPDATE SET
         source_id    = EXCLUDED.source_id,
         name         = EXCLUDED.name,
         description  = EXCLUDED.description,
         brand        = EXCLUDED.brand,
         category     = EXCLUDED.category,
         attributes   = EXCLUDED.attributes,
         images       = EXCLUDED.images,
         url          = EXCLUDED.url,
         content_hash = EXCLUDED.content_hash,
         updated_at   = now()`,
      [
        organizationId,
        sourceId,
        batch.map((p) => p.sku),
        batch.map((p) => p.name),
        batch.map((p) => p.description ?? null),
        batch.map((p) => p.brand ?? null),
        batch.map((p) => p.category ?? null),
        batch.map((p) => JSON.stringify(p.attributes)),
        batch.map((p) => JSON.stringify(p.images)),
        batch.map((p) => p.url ?? null),
        batch.map((p) => p.hash),
      ],
    );
  });
}

async function deleteMissing(organizationId: string, sourceId: string, seen: Set<string>): Promise<number> {
  return withTenant(organizationId, async (tx) => {
    const { rowCount } = await tx.query(
      `DELETE FROM products WHERE source_id = $1 AND NOT (sku = ANY($2::text[]))`,
      [sourceId, [...seen]],
    );
    return rowCount ?? 0;
  });
}

async function finishRun(
  organizationId: string,
  runId: string,
  sourceId: string,
  status: 'ok' | 'failed',
  counts: { productsSeen?: number; created?: number; updated?: number; unchanged?: number; deleted?: number },
  error?: string,
): Promise<void> {
  await withTenant(organizationId, async (tx) => {
    await tx.query(
      `UPDATE sync_runs
       SET status = $1, products_seen = $2, created_count = $3, updated_count = $4,
           unchanged_count = $5, deleted_count = $6, error = $7, finished_at = now()
       WHERE id = $8`,
      [
        status,
        counts.productsSeen ?? 0,
        counts.created ?? 0,
        counts.updated ?? 0,
        counts.unchanged ?? 0,
        counts.deleted ?? 0,
        error ?? null,
        runId,
      ],
    );
    await tx.query(
      `UPDATE catalog_sources SET last_sync_at = now(), last_sync_status = $1 WHERE id = $2`,
      [status, sourceId],
    );
  });
}
