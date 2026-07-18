-- W6: catalog enrichment.
--
-- "Catálogo rico não é pré-requisito, é consequência do uso." A poor catalog is the
-- single biggest quality limiter there is — bigger than model choice. This is where the
-- platform does the heavy lifting the merchant will never do themselves.
--
-- The defining rule of this schema: enrichment is GENERATED data, kept in its own table,
-- never mixed with what the merchant supplied. Three reasons, each of which bites if you
-- get it wrong:
--
--   1. Provenance. "The merchant wrote this" and "the AI guessed this" must never be
--      confused. A merchant reviewing their catalog has to see which is which.
--   2. Re-sync safety. A feed re-sync overwrites products from source. If enrichment
--      lived on the products row, every sync would wipe it. Separate table = the AI's
--      work survives the merchant updating their feed.
--   3. Regeneration. A better model, or a merchant correction, means re-enriching without
--      touching the source catalog at all.

CREATE TABLE product_enrichment (
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  product_id       uuid PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,

  -- The ficha: what a feed never contains and a customer always asks. Generated from the
  -- product's OWN data — name, description, attributes, category — and nothing else. The
  -- engine is forbidden from inventing specifications (see enrichment.ts).
  --
  --   summary:      one honest line about what this product is
  --   good_for:     use cases / who it suits ("salas pequenas", "quem tem pet")
  --   not_for:      when it is the wrong choice — the thing that builds trust
  --   search_terms: words a customer would use that are not in the product's own text
  use_case         text,
  good_for         text,
  not_for          text,
  search_terms     text,

  -- Which model produced this, so a model change can invalidate and regenerate without
  -- touching source data. Same discipline as the embeddings table.
  model            text NOT NULL,
  -- Hash of the SOURCE fields the enrichment was derived from. If the merchant edits the
  -- product, this no longer matches and the row is stale — regenerate. If they edit an
  -- unrelated field, it still matches and the enrichment survives.
  source_hash      text NOT NULL,

  -- Merchant review state. Enrichment is AI-generated and must be reviewable BEFORE it
  -- shapes answers to real customers.
  --   pending:  generated, not yet seen by the merchant
  --   approved: merchant accepted it (individually or via a category sweep)
  --   edited:   merchant changed it — their version wins and is never regenerated over
  --   rejected: merchant turned it off for this product
  status           text NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'approved', 'edited', 'rejected')),

  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX product_enrichment_org_idx ON product_enrichment (organization_id, status);
-- The review UI works by category: "correct once, apply to 300 items". This index makes
-- "all pending enrichment in category X" fast, which is the query that screen runs.
CREATE INDEX product_enrichment_review_idx ON product_enrichment (organization_id, status, product_id);

-- ---------------------------------------------------------------------------
-- Category-level corrections.
--
-- "O lojista entra só pra revisar, e por categoria, não produto a produto. Corrige uma
-- vez e vale pros 300 itens." A merchant states a fact about a whole category once —
-- "todos os nossos sofás são sob encomenda, 30 dias" — and it applies to every product
-- in it, present and future, without re-touching each one.
--
-- This is a rule, not a flow node (invariant 8): the merchant writes a sentence.
-- ---------------------------------------------------------------------------
CREATE TABLE category_notes (
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  category         text NOT NULL,
  note             text NOT NULL,
  is_active        boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, category)
);
CREATE INDEX category_notes_org_idx ON category_notes (organization_id, is_active);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['product_enrichment', 'category_notes'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($f$
      CREATE POLICY org_isolation ON %I
        USING (organization_id = current_org_id())
        WITH CHECK (organization_id = current_org_id())
    $f$, t);
  END LOOP;
END $$;
