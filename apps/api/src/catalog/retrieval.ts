import { withTenant } from '../db/tenant.js';
import { embedQuery, toVectorLiteral } from './embeddings.js';
import type { IndexedProduct, ProductFilters } from './types.js';

export interface RetrievedProduct extends IndexedProduct {
  /** Reciprocal-rank-fusion score. Comparable within one result set, meaningless across queries. */
  score: number;
  semanticRank: number | null;
  lexicalRank: number | null;
}

export interface RetrievalResult {
  products: RetrievedProduct[];
  /** Matches before the limit — the agent needs this to decide whether to disambiguate. */
  totalMatched: number;
  strategy: 'hybrid' | 'filter_only' | 'exact_sku';
}

const DEFAULT_LIMIT = 10;
const CANDIDATE_POOL = 60;

/**
 * Reciprocal Rank Fusion constant. 60 is the value from the original RRF paper and the
 * conventional default; it damps the top ranks so a single list cannot dominate.
 */
const RRF_K = 60;

/**
 * Hybrid retrieval: structured filter, then semantic + lexical fused.
 *
 * The structured filter runs FIRST and is not negotiable. Measured on our own model, a
 * correct sofa scores 0.895 for "algo pra sala pequena e clara" — and a refrigerator
 * scores 0.843. Vector similarity ranks correctly but discriminates weakly, so pure
 * semantic search returns a confident wrong answer the moment the catalog lacks the
 * right product. The filter decides what is *plausible*; semantics only orders what
 * survives.
 *
 * Semantic and lexical are fused with RRF rather than a weighted score sum, because
 * their scores are not on comparable scales (cosine ~0.8-0.9 and compressed; ts_rank
 * unbounded and sparse). Fusing ranks sidesteps the calibration problem entirely.
 *
 * Price and stock are NOT here. Retrieval runs against the stable index; the caller
 * resolves volatile fields live for the final candidates only (CLAUDE.md invariant 2).
 */
/**
 * A SKU is an identifier, not a concept.
 *
 * Embedding "SOF-00010" places it next to every other "SOF-*" code in vector space, so
 * semantic search returns SOF-03327 — confidently, and wrong. Lexical search does no
 * better: the tsvector holds descriptive text, and Portuguese stemming has nothing
 * sensible to do with a part number.
 *
 * Identifiers get an exact lookup. This is not an optimisation; it is the difference
 * between "here is the product you asked for" and "here is a different sofa".
 */
const SKU_PATTERN = /\b([A-Z]{2,6}-?\d{3,8})\b/i;

async function findBySku(organizationId: string, query: string): Promise<RetrievalResult | null> {
  const match = query.match(SKU_PATTERN);
  if (!match) return null;

  const candidate = match[1]!.toUpperCase();

  const products = await withTenant(organizationId, async (tx) => {
    const { rows } = await tx.query<IndexedProduct>(
      `SELECT id, organization_id AS "organizationId", source_id AS "sourceId", sku, name,
              description, brand, category, attributes, images, url,
              content_hash AS "contentHash", first_seen_at AS "firstSeenAt", updated_at AS "updatedAt"
       FROM products
       WHERE upper(sku) = $1
       LIMIT 1`,
      [candidate],
    );
    return rows;
  });

  // A SKU-shaped string that matches nothing is a real answer: "that code is not in this
  // catalog". Falling through to fuzzy search here would answer a precise question with
  // an approximation — the exact behaviour that makes an agent untrustworthy.
  return {
    products: products.map((p) => ({ ...p, score: 1, semanticRank: null, lexicalRank: null })),
    totalMatched: products.length,
    strategy: 'exact_sku',
  };
}

export async function retrieve(
  organizationId: string,
  query: string,
  filters: ProductFilters = {},
): Promise<RetrievalResult> {
  const limit = Math.min(filters.limit ?? DEFAULT_LIMIT, 50);
  const trimmed = query.trim();

  // Identifier lookup runs before anything fuzzy.
  const exact = await findBySku(organizationId, trimmed);
  if (exact) return exact;

  const conditions: string[] = [];
  const params: unknown[] = [];

  if (filters.category) {
    params.push(filters.category);
    conditions.push(`p.category ILIKE $${params.length}`);
  }
  if (filters.brand) {
    params.push(filters.brand);
    conditions.push(`p.brand ILIKE $${params.length}`);
  }
  if (filters.attributes && Object.keys(filters.attributes).length > 0) {
    params.push(JSON.stringify(filters.attributes));
    conditions.push(`p.attributes @> $${params.length}::jsonb`);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  // No query text: browsing by filter alone. There is nothing to rank semantically, and
  // embedding an empty string would return an arbitrary corner of vector space.
  if (!trimmed) {
    return withTenant(organizationId, async (tx) => {
      const { rows } = await tx.query<IndexedProduct & { total: number }>(
        `SELECT p.id, p.organization_id AS "organizationId", p.source_id AS "sourceId", p.sku, p.name,
                p.description, p.brand, p.category, p.attributes, p.images, p.url,
                p.content_hash AS "contentHash", p.first_seen_at AS "firstSeenAt", p.updated_at AS "updatedAt",
                count(*) OVER ()::int AS total
         FROM products p ${where}
         ORDER BY p.name
         LIMIT ${limit}`,
        params,
      );
      return {
        products: rows.map((r) => ({ ...r, score: 0, semanticRank: null, lexicalRank: null })),
        totalMatched: rows[0]?.total ?? 0,
        strategy: 'filter_only' as const,
      };
    });
  }

  const queryVector = toVectorLiteral(await embedQuery(trimmed));
  params.push(queryVector, trimmed, CANDIDATE_POOL);
  const vecParam = `$${params.length - 2}`;
  const textParam = `$${params.length - 1}`;
  const poolParam = `$${params.length}`;

  return withTenant(organizationId, async (tx) => {
    const { rows } = await tx.query<RetrievedProduct & { total: number }>(
      `WITH filtered AS (
         SELECT p.id FROM products p ${where}
       ),
       semantic AS (
         SELECT e.product_id,
                row_number() OVER (ORDER BY e.embedding <=> ${vecParam}::vector) AS rank
         FROM product_embeddings e
         JOIN filtered f ON f.id = e.product_id
         ORDER BY e.embedding <=> ${vecParam}::vector
         LIMIT ${poolParam}
       ),
       lexical AS (
         SELECT p.id AS product_id,
                row_number() OVER (
                  ORDER BY ts_rank(p.search_text, plainto_tsquery('portuguese', ${textParam})) DESC
                ) AS rank
         FROM products p
         JOIN filtered f ON f.id = p.id
         WHERE p.search_text @@ plainto_tsquery('portuguese', ${textParam})
         ORDER BY ts_rank(p.search_text, plainto_tsquery('portuguese', ${textParam})) DESC
         LIMIT ${poolParam}
       ),
       fused AS (
         SELECT COALESCE(s.product_id, l.product_id) AS product_id,
                -- RRF: a product found by both lists outranks one found by either alone,
                -- without ever comparing a cosine distance to a ts_rank.
                COALESCE(1.0 / (${RRF_K} + s.rank), 0) + COALESCE(1.0 / (${RRF_K} + l.rank), 0) AS score,
                s.rank AS semantic_rank,
                l.rank AS lexical_rank
         FROM semantic s
         FULL OUTER JOIN lexical l ON l.product_id = s.product_id
       )
       SELECT p.id, p.organization_id AS "organizationId", p.source_id AS "sourceId", p.sku, p.name,
              p.description, p.brand, p.category, p.attributes, p.images, p.url,
              p.content_hash AS "contentHash", p.first_seen_at AS "firstSeenAt", p.updated_at AS "updatedAt",
              fused.score::float8 AS score,
              fused.semantic_rank::int AS "semanticRank",
              fused.lexical_rank::int AS "lexicalRank",
              count(*) OVER ()::int AS total
       FROM fused
       JOIN products p ON p.id = fused.product_id
       ORDER BY fused.score DESC, p.name
       LIMIT ${limit}`,
      params,
    );

    return {
      products: rows,
      totalMatched: rows[0]?.total ?? 0,
      strategy: 'hybrid' as const,
    };
  });
}
