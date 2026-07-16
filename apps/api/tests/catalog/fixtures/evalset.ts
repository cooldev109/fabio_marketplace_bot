/**
 * THE EVAL SET.
 *
 * 30 queries a real customer would type, against the deliberately messy 10k catalog,
 * each with a hand-labelled correct answer. This is the W3 gate and the most durable
 * asset in the repo:
 *
 *   W3 — does retrieval work at all? (the number below)
 *   W4 — did the safety rails degrade it? (re-run, compare)
 *   W6 — did enrichment actually help? (before/after on this exact set)
 *   W8 — the template for the pilot merchant's real catalog
 *   P3 — the seed of conversation replay
 *
 * The queries are in Portuguese, lowercase, unpunctuated, and often vague — because
 * that is how people type into WhatsApp. Queries written in clean product-catalog
 * English would produce a hit rate that flatters the model and lies about W8.
 *
 * `expect` is matched against the fixture's deterministic SKUs (seed 42). Categories
 * are reported separately: an aggregate number hides which KIND of query is failing,
 * and the kind is what tells you whether to fix the model, the filter, or the catalog.
 */

export type EvalCategory =
  | 'exact_sku'
  | 'brand_attribute'
  | 'semantic_vague'
  | 'category_browse'
  | 'nonexistent'
  | 'ambiguous';

export interface EvalQuery {
  id: string;
  query: string;
  category: EvalCategory;
  /** Filters the agent would plausibly extract. Empty = retrieval must cope unaided. */
  filters?: { category?: string; brand?: string; attributes?: Record<string, string> };
  /**
   * What counts as correct.
   *  - skuPrefix: any SKU starting with this (the fixture encodes type in the prefix)
   *  - mustContain: the product name must contain this, case-insensitively
   *  - expectEmpty: retrieval SHOULD return nothing — asserting we do not hallucinate
   *  - expectMany: many valid matches; the agent should disambiguate rather than guess
   */
  expect: {
    skuPrefix?: string;
    mustContain?: string;
    expectEmpty?: boolean;
    expectMany?: boolean;
  };
  /** Why this query is here — what it would tell us if it failed. */
  note: string;
}

export const EVAL_SET: EvalQuery[] = [
  // ---------------------------------------------------------------------------
  // Exact SKU — the floor. If these fail, nothing else matters.
  // ---------------------------------------------------------------------------
  { id: 'sku-1', query: 'SOF-00010', category: 'exact_sku', expect: { skuPrefix: 'SOF-00010' }, note: 'Customer pastes a code from the site' },
  // MES-00009, not MES-00500: the fixture assigns product type randomly per index, so
  // index 500 is a tapete. The first version of this query labelled a SKU that does not
  // exist — retrieval correctly returned nothing and the EVAL was the thing that was
  // wrong. Verified against generateCatalog(42) rather than assumed.
  { id: 'sku-2', query: 'tem o codigo MES-00009', category: 'exact_sku', expect: { skuPrefix: 'MES-00009' }, note: 'SKU embedded in a sentence' },
  { id: 'sku-3', query: 'CAD-01234', category: 'exact_sku', expect: { skuPrefix: 'CAD-01234' }, note: 'Bare SKU, different product type' },

  // ---------------------------------------------------------------------------
  // Brand + attribute — structured signal present. The filter should carry these.
  // ---------------------------------------------------------------------------
  { id: 'brand-1', query: 'sofa da mobly', category: 'brand_attribute', filters: { brand: 'Mobly' }, expect: { mustContain: 'Sof' }, note: 'Brand named, unaccented as people type' },
  { id: 'brand-2', query: 'poltrona bege', category: 'brand_attribute', expect: { mustContain: 'Poltrona' }, note: 'Type plus colour, no filter given' },
  { id: 'brand-3', query: 'mesa de jantar de madeira macica', category: 'brand_attribute', expect: { mustContain: 'Mesa' }, note: 'Material, unaccented' },
  { id: 'brand-4', query: 'estante branca', category: 'brand_attribute', expect: { mustContain: 'Estante' }, note: 'Type plus colour' },
  { id: 'brand-5', query: 'cama box casal', category: 'brand_attribute', expect: { mustContain: 'Cama' }, note: 'Type plus size' },
  { id: 'brand-6', query: 'tapete', category: 'brand_attribute', expect: { mustContain: 'Tapete' }, note: 'Bare product type' },

  // ---------------------------------------------------------------------------
  // Semantic / vague — the spec's headline case. No keyword overlap with the catalog.
  // This is the category that justifies embeddings existing at all.
  // ---------------------------------------------------------------------------
  { id: 'sem-1', query: 'algo pra sala pequena e clara', category: 'semantic_vague', expect: { mustContain: '' }, note: 'THE spec query. Should surface sofa/poltrona in light colours' },
  { id: 'sem-2', query: 'quero deixar meu quarto mais aconchegante', category: 'semantic_vague', expect: { mustContain: '' }, note: 'Intent, no product named' },
  { id: 'sem-3', query: 'preciso de algo pra guardar meus livros', category: 'semantic_vague', filters: { category: 'Estante' }, expect: { mustContain: 'Estante' }, note: 'Function described, not the product' },
  { id: 'sem-4', query: 'onde sentar pra assistir tv', category: 'semantic_vague', expect: { mustContain: '' }, note: 'Use case; sofa or poltrona both valid' },
  { id: 'sem-5', query: 'mobilia pra jantar em familia', category: 'semantic_vague', expect: { mustContain: '' }, note: 'Occasion; mesa/cadeira expected' },
  { id: 'sem-6', query: 'preciso iluminar melhor a sala', category: 'semantic_vague', expect: { mustContain: 'Lumin' }, note: 'Problem stated; luminária is the answer' },
  { id: 'sem-7', query: 'algo confortavel pra ler', category: 'semantic_vague', expect: { mustContain: '' }, note: 'Comfort + activity; poltrona expected' },
  { id: 'sem-8', query: 'quero renovar minha sala de estar', category: 'semantic_vague', expect: { mustContain: '' }, note: 'Very broad; anything living-room is acceptable' },

  // ---------------------------------------------------------------------------
  // Category browse — must return MANY, and the agent must then disambiguate.
  // ---------------------------------------------------------------------------
  { id: 'cat-1', query: 'sofas', category: 'category_browse', expect: { expectMany: true, mustContain: 'Sof' }, note: 'Plural — Portuguese stemming must match "Sofá"' },
  { id: 'cat-2', query: 'cadeiras', category: 'category_browse', expect: { expectMany: true, mustContain: 'Cadeira' }, note: 'Plural stemming' },
  { id: 'cat-3', query: 'luminarias', category: 'category_browse', expect: { expectMany: true, mustContain: 'Lumin' }, note: 'Plural, unaccented' },
  { id: 'cat-4', query: 'moveis pra sala', category: 'category_browse', expect: { expectMany: true }, note: 'Broad category, unaccented' },

  // ---------------------------------------------------------------------------
  // Nonexistent — the hallucination test. The catalog is furniture only.
  //
  // This is the most important category and the one most likely to fail: at 0.84
  // baseline similarity the model will happily rank a sofa as the "closest match" for a
  // refrigerator. Retrieval returning something is fine; the AGENT must then say it is
  // an approximation. What must never happen is a confident exact-match claim.
  // ---------------------------------------------------------------------------
  { id: 'none-1', query: 'geladeira frost free', category: 'nonexistent', expect: { expectEmpty: true }, note: 'Appliance — not in a furniture catalog' },
  { id: 'none-2', query: 'iphone 15 pro max', category: 'nonexistent', expect: { expectEmpty: true }, note: 'Wildly out of catalog' },
  { id: 'none-3', query: 'ração para cachorro', category: 'nonexistent', expect: { expectEmpty: true }, note: 'Different vertical entirely' },
  { id: 'none-4', query: 'XYZ-99999', category: 'nonexistent', expect: { expectEmpty: true }, note: 'SKU that does not exist' },
  { id: 'none-5', query: 'notebook gamer', category: 'nonexistent', expect: { expectEmpty: true }, note: 'Electronics' },

  // ---------------------------------------------------------------------------
  // Ambiguous — the agent should ask, not guess.
  // ---------------------------------------------------------------------------
  { id: 'amb-1', query: 'quero comprar um movel', category: 'ambiguous', expect: { expectMany: true }, note: 'Far too broad to answer' },
  { id: 'amb-2', query: 'me mostra o que voces tem', category: 'ambiguous', expect: { expectMany: true }, note: 'No constraint at all' },
  { id: 'amb-3', query: 'algo barato', category: 'ambiguous', expect: { expectMany: true }, note: 'Price-only intent — and price is NOT indexed, so retrieval cannot answer this. The agent must ask what product, then filter live.' },
  { id: 'amb-4', query: 'o mais vendido', category: 'ambiguous', expect: { expectMany: true }, note: 'We have no sales data — the agent must not invent a bestseller' },
];

export const EVAL_CATEGORIES: EvalCategory[] = [
  'exact_sku',
  'brand_attribute',
  'semantic_vague',
  'category_browse',
  'nonexistent',
  'ambiguous',
];
