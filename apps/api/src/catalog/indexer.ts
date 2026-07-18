import { createHash } from 'node:crypto';
import { withTenant } from '../db/tenant.js';
import { EMBEDDING_MODEL, embedDocuments, embeddableText, toVectorLiteral } from './embeddings.js';
import type { StableProduct } from './types.js';

export interface IndexResult {
  embedded: number;
  skipped: number;
  durationMs: number;
}

const WRITE_BATCH = 200;

/**
 * Brings a tenant's embeddings up to date with their products.
 *
 * Incremental by the same principle as W2's sync, one level deeper: a product is
 * re-embedded only when its DESCRIPTIVE text changed. A feed that rewrites every URL
 * changes every products.content_hash and re-embeds nothing.
 *
 * That distinction is worth ~2 minutes of CPU per full catalog. It is also what makes a
 * nightly sync viable on a 2-core VPS shared with the live API.
 */
export async function indexPending(organizationId: string): Promise<IndexResult> {
  const startedAt = Date.now();

  const pending = await withTenant(organizationId, async (tx) => {
    // LEFT JOIN, not a NOT EXISTS: this returns both never-embedded products and ones
    // whose text changed, in one pass.
    const { rows } = await tx.query<{
      id: string;
      sku: string;
      name: string;
      description: string | null;
      brand: string | null;
      category: string | null;
      attributes: Record<string, string>;
      source_hash: string | null;
      model: string | null;
      enriched_text: string | null;
    }>(
      `SELECT p.id, p.sku, p.name, p.description, p.brand, p.category, p.attributes,
              e.source_hash, e.model,
              -- Only APPROVED or EDITED enrichment shapes search. Pending enrichment has
              -- not been seen by the merchant and must not affect real customers yet.
              CASE WHEN en.status IN ('approved', 'edited')
                   THEN concat_ws('. ', en.use_case, en.good_for, en.search_terms)
                   ELSE NULL END AS enriched_text
       FROM products p
       LEFT JOIN product_embeddings e ON e.product_id = p.id
       LEFT JOIN product_enrichment en ON en.product_id = p.id`,
    );
    return rows;
  });

  const toEmbed: Array<{ id: string; text: string; hash: string }> = [];
  let skipped = 0;

  for (const row of pending) {
    const product: StableProduct = {
      sku: row.sku,
      name: row.name,
      description: row.description,
      brand: row.brand,
      category: row.category,
      attributes: row.attributes ?? {},
      images: [],
    };

    // The enriched text is part of what we embed, so it is part of the freshness hash:
    // approving a ficha changes this hash and re-embeds exactly that product.
    const baseText = embeddableText(product);
    const fullText = row.enriched_text ? `${baseText}. ${row.enriched_text}` : baseText;
    const hash = createHash('sha256').update(`${EMBEDDING_MODEL} ${fullText}`).digest('hex');

    // Model is part of the comparison: a model change must invalidate every vector, or
    // the index silently mixes incompatible embeddings and rankings turn to noise.
    if (row.source_hash === hash && row.model === EMBEDDING_MODEL) {
      skipped++;
      continue;
    }

    toEmbed.push({ id: row.id, text: fullText, hash });
  }

  if (toEmbed.length === 0) {
    return { embedded: 0, skipped, durationMs: Date.now() - startedAt };
  }

  const vectors = await embedDocuments(toEmbed.map((t) => t.text));

  for (let i = 0; i < toEmbed.length; i += WRITE_BATCH) {
    const slice = toEmbed.slice(i, i + WRITE_BATCH);
    const sliceVectors = vectors.slice(i, i + WRITE_BATCH);

    await withTenant(organizationId, async (tx) => {
      await tx.query(
        `INSERT INTO product_embeddings (organization_id, product_id, embedding, model, source_hash)
         SELECT $1, u.product_id::uuid, u.embedding::vector, $2, u.source_hash
         FROM unnest($3::text[], $4::text[], $5::text[]) AS u(product_id, embedding, source_hash)
         ON CONFLICT (product_id) DO UPDATE SET
           embedding   = EXCLUDED.embedding,
           model       = EXCLUDED.model,
           source_hash = EXCLUDED.source_hash,
           updated_at  = now()`,
        [
          organizationId,
          EMBEDDING_MODEL,
          slice.map((t) => t.id),
          sliceVectors.map(toVectorLiteral),
          slice.map((t) => t.hash),
        ],
      );
    });
  }

  return { embedded: toEmbed.length, skipped, durationMs: Date.now() - startedAt };
}

export async function embeddingCoverage(organizationId: string): Promise<{ products: number; embedded: number }> {
  return withTenant(organizationId, async (tx) => {
    const { rows } = await tx.query<{ products: number; embedded: number }>(
      `SELECT (SELECT count(*)::int FROM products) AS products,
              (SELECT count(*)::int FROM product_embeddings) AS embedded`,
    );
    return rows[0]!;
  });
}
