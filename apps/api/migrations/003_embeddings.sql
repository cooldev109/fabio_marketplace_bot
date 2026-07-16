-- W3: semantic retrieval.
--
-- Embeddings live in their own table rather than as a column on products, for three
-- reasons that all bite later if you get this wrong:
--
--   1. Embedding is slow and fallible. A product must be searchable by structured filter
--      the instant it syncs, even if its vector lands minutes later or fails entirely.
--      A nullable column on products would make "synced" and "embedded" the same row and
--      the same transaction.
--   2. The model is versioned. Changing the embedding model invalidates every vector but
--      no product data. Separate table = re-embed without touching the catalog.
--   3. The text that gets embedded is derived, not stored. Keeping `source_hash` here
--      lets sync skip re-embedding a product whose DESCRIPTION did not change, even if
--      some other stable field did.
--
-- What is embedded: descriptive text ONLY (name, description, category, brand,
-- attributes). Never price, never stock — they are not in this database at all
-- (CLAUDE.md invariant 2), and embedding a number would be useless anyway: "R$1.299,90"
-- carries no semantic signal, it just poisons the vector with digit noise.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE product_embeddings (
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  product_id       uuid PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,

  -- 384 dims = multilingual-e5-small. Multilingual is not optional: an English-only
  -- model embeds "sofá em linho bege" as noise, and this is a Portuguese market.
  embedding        vector(384) NOT NULL,

  -- Which model produced this vector. A model change makes every vector meaningless,
  -- and a mixed-model index silently returns garbage rankings — the failure would look
  -- like "retrieval got worse" rather than "someone swapped the model".
  model            text NOT NULL,

  -- Hash of the DESCRIPTIVE TEXT that was embedded, not of the whole product. A feed
  -- that changes a product's URL changes products.content_hash but not this one, so the
  -- vector survives. At 10k SKUs and ~12ms per embedding, that distinction is the
  -- difference between a 2-minute re-sync and a 2-second one.
  source_hash      text NOT NULL,

  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX product_embeddings_org_idx ON product_embeddings (organization_id);

-- HNSW over cosine distance. The vectors are normalised at write time, so cosine and
-- inner product agree; cosine is the conventional choice and reads clearly in queries.
--
-- HNSW rather than IVFFlat: IVFFlat needs training data to build its lists and degrades
-- badly on a table that starts empty and fills incrementally — which is exactly what a
-- merchant onboarding looks like.
CREATE INDEX product_embeddings_vector_idx ON product_embeddings
  USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

ALTER TABLE product_embeddings ENABLE ROW LEVEL SECURITY;
ALTER TABLE product_embeddings FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON product_embeddings
  USING (organization_id = current_org_id())
  WITH CHECK (organization_id = current_org_id());

-- ---------------------------------------------------------------------------
-- Lexical half of hybrid retrieval.
--
-- Semantic search alone is not enough, and the reason is measurable: on this model a
-- correct sofa match scores 0.895 while a REFRIGERATOR scores 0.843 for the same query.
-- The ranking is right but the margin is nothing — meaning pure vector search returns a
-- confident wrong answer whenever the catalog lacks the right product.
--
-- Portuguese stemming so "geladeiras" matches "geladeira". Generated column so it can
-- never drift from the row it describes.
-- ---------------------------------------------------------------------------
ALTER TABLE products ADD COLUMN search_text tsvector
  GENERATED ALWAYS AS (
    setweight(to_tsvector('portuguese', coalesce(name, '')), 'A') ||
    setweight(to_tsvector('portuguese', coalesce(brand, '')), 'B') ||
    setweight(to_tsvector('portuguese', coalesce(category, '')), 'B') ||
    setweight(to_tsvector('portuguese', coalesce(description, '')), 'C')
  ) STORED;

CREATE INDEX products_search_text_idx ON products USING gin (search_text);
