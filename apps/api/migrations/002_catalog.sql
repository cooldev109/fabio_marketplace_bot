-- W2: catalog ingestion and the data-source abstraction.
--
-- The defining rule of this schema is what is ABSENT: there is no price column and no
-- stock column, anywhere. Those are volatile and are resolved live through the adapter
-- at response time (CLAUDE.md invariant 2). A stored price is a promise the merchant
-- cannot keep — the agent would cheerfully sell a product at last week's price, or
-- recommend something that sold out this morning.
--
-- Everything here is the STABLE half: what the product is. The volatile half never lands.

-- ---------------------------------------------------------------------------
-- Where a tenant's catalog comes from. One active source per organization for now;
-- the table allows several because a merchant with a feed AND an order API is the
-- normal case from W7 onward.
-- ---------------------------------------------------------------------------
CREATE TABLE catalog_sources (
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- The adapter that handles this source. Adding a platform means adding a value here
  -- and an adapter class — never a change to the agent (CLAUDE.md invariant 3).
  kind             text NOT NULL CHECK (kind IN ('feed', 'spreadsheet', 'fake')),
  -- Adapter-specific: feed url and format, spreadsheet upload ref, fixture name.
  -- Deliberately loose — every platform's config shape differs, and guessing a common
  -- column set before the second real adapter exists would be fiction.
  config           jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_active        boolean NOT NULL DEFAULT true,
  last_sync_at     timestamptz,
  last_sync_status text CHECK (last_sync_status IS NULL OR last_sync_status IN ('ok', 'failed')),
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX catalog_sources_org_idx ON catalog_sources (organization_id, is_active);

-- ---------------------------------------------------------------------------
-- Uploaded source files — the Plan B path for merchants with neither feed nor API.
--
-- The raw bytes are kept, not just the parsed result, and that is deliberate: this file
-- IS the merchant's source of truth for price and stock. The spreadsheet adapter reads
-- it on demand exactly as the feed adapter re-reads a URL. Storing the parsed prices in
-- a column instead would put a price in the index by another name.
--
-- bytea rather than object storage because there is no object storage yet and a
-- spreadsheet is a few megabytes. Revisit if merchants start uploading 100MB files.
-- ---------------------------------------------------------------------------
CREATE TABLE catalog_uploads (
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  filename         text NOT NULL,
  content_type     text,
  content          bytea NOT NULL,
  byte_size        integer NOT NULL,
  uploaded_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX catalog_uploads_org_idx ON catalog_uploads (organization_id, uploaded_at DESC);

-- ---------------------------------------------------------------------------
-- The stable product index.
-- ---------------------------------------------------------------------------
CREATE TABLE products (
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id        uuid NOT NULL REFERENCES catalog_sources(id) ON DELETE CASCADE,

  sku              text NOT NULL,
  name             text NOT NULL,
  description      text,
  brand            text,
  category         text,

  -- Structured facets for filtering: colour, size, material, voltage. Populated from
  -- whatever the feed carries; enrichment (W6) fills the gaps.
  attributes       jsonb NOT NULL DEFAULT '{}'::jsonb,
  images           jsonb NOT NULL DEFAULT '[]'::jsonb,
  url              text,

  -- Hash of the stable fields as last seen from the source. Incremental sync compares
  -- this instead of rewriting every row: a 10k-SKU feed where 5 products changed must
  -- touch 5 rows, not 10,000.
  content_hash     text NOT NULL,

  first_seen_at    timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),

  -- Two merchants selling SKU "CAMISETA-P" are selling different shirts. Scoping the
  -- uniqueness to the organization is what stops them colliding.
  UNIQUE (organization_id, sku),

  -- Mechanical enforcement of invariant 2. A feed WILL carry price and stock columns,
  -- and the tempting shortcut is to shovel them into attributes "just for reference".
  -- The database refuses. This is not a style preference: a stale price in the index is
  -- the difference between a sale and a complaint.
  CONSTRAINT products_no_volatile_attributes CHECK (
    NOT (attributes ?| ARRAY[
      'price', 'stock', 'quantity', 'availability', 'inventory', 'sale_price',
      'preco', 'preço', 'estoque', 'quantidade', 'disponibilidade'
    ])
  )
);
CREATE INDEX products_org_sku_idx ON products (organization_id, sku);
CREATE INDEX products_org_category_idx ON products (organization_id, category);
CREATE INDEX products_org_brand_idx ON products (organization_id, brand);
CREATE INDEX products_org_source_idx ON products (organization_id, source_id);
-- GIN over attributes for structured facet filtering (W3 hybrid retrieval).
CREATE INDEX products_attributes_idx ON products USING gin (attributes);

-- ---------------------------------------------------------------------------
-- One row per sync attempt. This is the audit trail that answers "why does the catalog
-- look wrong" — and the evidence that incremental sync is actually incremental.
-- ---------------------------------------------------------------------------
CREATE TABLE sync_runs (
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id        uuid NOT NULL REFERENCES catalog_sources(id) ON DELETE CASCADE,
  status           text NOT NULL CHECK (status IN ('running', 'ok', 'failed')),

  products_seen    integer NOT NULL DEFAULT 0,
  created_count    integer NOT NULL DEFAULT 0,
  updated_count    integer NOT NULL DEFAULT 0,
  unchanged_count  integer NOT NULL DEFAULT 0,
  deleted_count    integer NOT NULL DEFAULT 0,

  -- Specific and loud. "Sync failed" with no reason is how a merchant's catalog quietly
  -- goes stale for a week.
  error            text,

  started_at       timestamptz NOT NULL DEFAULT now(),
  finished_at      timestamptz
);
CREATE INDEX sync_runs_org_source_idx ON sync_runs (organization_id, source_id, started_at DESC);

-- ---------------------------------------------------------------------------
-- RLS. Same rules as 001: data plane, fail closed, USING + WITH CHECK.
-- tests/isolation.test.ts enumerates the database and fails if any of these is missed.
-- ---------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['catalog_sources', 'catalog_uploads', 'products', 'sync_runs'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($f$
      CREATE POLICY org_isolation ON %I
        USING (organization_id = current_org_id())
        WITH CHECK (organization_id = current_org_id())
    $f$, t);
  END LOOP;
END $$;
