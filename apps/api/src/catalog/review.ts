import { withTenant } from '../db/tenant.js';

/**
 * Merchant review of enrichment.
 *
 * "O lojista entra só pra revisar, e por categoria, não produto a produto." The unit of
 * review is the CATEGORY, not the product. A merchant with 300 sofás approves the sofá
 * enrichment once; they do not click 300 times.
 */

export interface CategorySummary {
  category: string;
  total: number;
  pending: number;
  approved: number;
  /** A few sample fichas so the merchant sees what they are approving before they do. */
  samples: Array<{ sku: string; name: string; useCase: string; goodFor: string; notFor: string }>;
}

export async function reviewByCategory(organizationId: string): Promise<CategorySummary[]> {
  return withTenant(organizationId, async (tx) => {
    const { rows: categories } = await tx.query<{ category: string; total: number; pending: number; approved: number }>(
      `SELECT COALESCE(p.category, '(sem categoria)') AS category,
              count(*)::int AS total,
              count(*) FILTER (WHERE e.status = 'pending')::int AS pending,
              count(*) FILTER (WHERE e.status IN ('approved', 'edited'))::int AS approved
       FROM products p
       JOIN product_enrichment e ON e.product_id = p.id
       GROUP BY p.category
       ORDER BY count(*) DESC`,
    );

    const summaries: CategorySummary[] = [];
    for (const cat of categories) {
      const { rows: samples } = await tx.query<{ sku: string; name: string; use_case: string; good_for: string; not_for: string }>(
        `SELECT p.sku, p.name, e.use_case, e.good_for, e.not_for
         FROM products p JOIN product_enrichment e ON e.product_id = p.id
         WHERE COALESCE(p.category, '(sem categoria)') = $1 AND e.status = 'pending'
         LIMIT 3`,
        [cat.category],
      );
      summaries.push({
        ...cat,
        samples: samples.map((s) => ({
          sku: s.sku,
          name: s.name,
          useCase: s.use_case,
          goodFor: s.good_for,
          notFor: s.not_for,
        })),
      });
    }
    return summaries;
  });
}

/** Approve every pending ficha in a category. One click, N products. */
export async function approveCategory(organizationId: string, category: string): Promise<number> {
  return withTenant(organizationId, async (tx) => {
    const { rowCount } = await tx.query(
      `UPDATE product_enrichment e
       SET status = 'approved', updated_at = now()
       FROM products p
       WHERE e.product_id = p.id
         AND COALESCE(p.category, '(sem categoria)') = $1
         AND e.status = 'pending'`,
      [category],
    );
    return rowCount ?? 0;
  });
}

/**
 * A category note is the "corrige uma vez, vale pros 300" mechanism. Setting it resets
 * that category's enrichment to pending, because the fichas were generated WITHOUT the
 * note and must be regenerated with it — otherwise the correction only takes effect for
 * products the merchant hasn't enriched yet.
 */
export async function setCategoryNote(organizationId: string, category: string, note: string): Promise<void> {
  await withTenant(organizationId, async (tx) => {
    await tx.query(
      `INSERT INTO category_notes (organization_id, category, note)
       VALUES ($1, $2, $3)
       ON CONFLICT (organization_id, category) DO UPDATE SET note = EXCLUDED.note, is_active = true`,
      [organizationId, category, note.trim()],
    );

    await tx.query(
      `UPDATE product_enrichment e
       SET source_hash = 'stale', status = 'pending'
       FROM products p
       WHERE e.product_id = p.id
         AND COALESCE(p.category, '(sem categoria)') = $2
         AND e.status <> 'edited'`,
      [organizationId, category],
    );
  });
}

/** A merchant editing one product's ficha. Their version wins and is never overwritten. */
export async function editEnrichment(
  organizationId: string,
  productId: string,
  ficha: { useCase: string; goodFor: string; notFor: string; searchTerms: string },
): Promise<void> {
  await withTenant(organizationId, async (tx) => {
    await tx.query(
      `UPDATE product_enrichment
       SET use_case = $2, good_for = $3, not_for = $4, search_terms = $5,
           status = 'edited', updated_at = now()
       WHERE product_id = $1`,
      [productId, ficha.useCase, ficha.goodFor, ficha.notFor, ficha.searchTerms],
    );
  });
}
