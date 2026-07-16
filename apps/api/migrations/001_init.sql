-- W1 foundations: identity, organizations (the tenant boundary), and row-level security.
--
-- The organization IS the tenant. A merchant signs up, gets one organization, and that
-- organization is the isolation boundary for every piece of their data. A separate
-- `tenants` table above `organizations` would add a layer that nothing currently needs.
--
-- Isolation model: docs/adr/001-tenant-isolation.md

-- ---------------------------------------------------------------------------
-- Plans — global reference data, not tenant-scoped.
-- ---------------------------------------------------------------------------
CREATE TABLE plans (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code        text NOT NULL UNIQUE,
  name        text NOT NULL,
  -- Limits the agent enforces later (W4 cost control). Shape stays loose until
  -- there are real numbers to enforce; guessing the columns now would be fiction.
  limits      jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_active   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- No payment provider integration. Plan selection is a field until the client decides
-- whether billing is in the MVP — see docs/credentials.md §5.1.
INSERT INTO plans (code, name, limits) VALUES
  ('starter',      'Starter',      '{"monthly_ai_cost_limit_usd": 50,  "max_skus": 1000}'),
  ('professional', 'Professional', '{"monthly_ai_cost_limit_usd": 250, "max_skus": 10000}'),
  ('scale',        'Scale',        '{"monthly_ai_cost_limit_usd": 1000,"max_skus": 100000}');

-- ---------------------------------------------------------------------------
-- Users — global. A person may belong to several organizations, so users are not
-- themselves tenant-scoped; membership is what binds a user to a tenant.
-- ---------------------------------------------------------------------------
CREATE TABLE users (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email          text NOT NULL,
  password_hash  text NOT NULL,
  name           text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);

-- Case-insensitive uniqueness: "Fabio@x.com" and "fabio@x.com" are one account.
CREATE UNIQUE INDEX users_email_lower_idx ON users (lower(email));

CREATE TABLE sessions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  text NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_user_id_idx ON sessions (user_id);
CREATE INDEX sessions_expires_at_idx ON sessions (expires_at);

-- ---------------------------------------------------------------------------
-- Organizations — the tenant boundary.
-- ---------------------------------------------------------------------------
CREATE TABLE organizations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  slug        text NOT NULL UNIQUE,
  plan_id     uuid NOT NULL REFERENCES plans(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id          uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role             text NOT NULL CHECK (role IN ('owner', 'admin', 'agent')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, user_id)
);
CREATE INDEX memberships_user_id_idx ON memberships (user_id);

-- ---------------------------------------------------------------------------
-- Event collection — CLAUDE.md invariant 7.
--
-- Nothing writes to these until W3. They exist now because an unrecorded conversation
-- is gone permanently: there is no backfill, and Phase 3 (behaviour profiling, the
-- client's stated end goal) is built entirely on this data. Getting the shape wrong is
-- cheap to fix now and impossible to fix retroactively.
-- ---------------------------------------------------------------------------
CREATE TABLE conversations (
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  channel          text NOT NULL CHECK (channel IN ('widget', 'whatsapp')),
  -- Channel-side identifier (WhatsApp message thread, widget session).
  external_ref     text,
  -- Merchant's customer identifier once known. Nullable: most conversations start anonymous.
  customer_ref     text,
  status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'handed_off', 'closed')),
  started_at       timestamptz NOT NULL DEFAULT now(),
  ended_at         timestamptz
);
CREATE INDEX conversations_org_started_idx ON conversations (organization_id, started_at DESC);
CREATE INDEX conversations_org_customer_idx ON conversations (organization_id, customer_ref);

CREATE TABLE messages (
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id  uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role             text NOT NULL CHECK (role IN ('customer', 'agent', 'human_agent', 'system')),
  content          text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX messages_org_conversation_idx ON messages (organization_id, conversation_id, created_at);

-- One row per agent response. This is invariant 5: source, version, confidence, cost,
-- tools. A response that cannot fill these in is a defect, not a degraded answer.
CREATE TABLE agent_actions (
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id  uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  message_id       uuid REFERENCES messages(id) ON DELETE SET NULL,
  agent_version    text NOT NULL,
  action_type      text NOT NULL CHECK (action_type IN ('answer', 'ask', 'execute', 'handoff')),
  -- 0..1. Nullable only for actions where confidence is meaningless (e.g. a handoff
  -- triggered by an explicit rule rather than by the model).
  confidence       numeric(4,3) CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  cost_usd         numeric(10,6) NOT NULL DEFAULT 0,
  -- Which SKUs / documents grounded this response. [] is legal only for 'handoff'
  -- and 'ask'; enforced in application code at W3, not here, because the rule needs
  -- context the database does not have.
  sources          jsonb NOT NULL DEFAULT '[]'::jsonb,
  tools_invoked    jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_actions_org_conversation_idx ON agent_actions (organization_id, conversation_id, created_at);

-- Separate from agent_actions on purpose: Phase 3 asks "what did we recommend, in what
-- context, and did it sell?" That query should not have to unpack a jsonb blob.
CREATE TABLE recommendations (
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id  uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  agent_action_id  uuid REFERENCES agent_actions(id) ON DELETE SET NULL,
  sku              text NOT NULL,
  position         integer NOT NULL DEFAULT 0,
  -- Why this SKU surfaced: query, filters applied, retrieval scores. This is what makes
  -- "audit why the agent suggested that" answerable.
  context          jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX recommendations_org_sku_idx ON recommendations (organization_id, sku);
CREATE INDEX recommendations_org_conversation_idx ON recommendations (organization_id, conversation_id);

CREATE TABLE outcomes (
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id  uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  type             text NOT NULL CHECK (type IN ('resolved', 'handed_off', 'abandoned', 'purchased', 'rated')),
  value            jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outcomes_org_conversation_idx ON outcomes (organization_id, conversation_id);
CREATE INDEX outcomes_org_type_idx ON outcomes (organization_id, type, created_at DESC);

-- ---------------------------------------------------------------------------
-- Row-Level Security — data plane only.
--
-- Two planes, deliberately (docs/adr/001-tenant-isolation.md):
--
--   Control plane (users, sessions, organizations, memberships, plans): NOT RLS-scoped.
--     These queries are inherently cross-organization — "which organizations do I
--     belong to?" cannot answer itself from inside a single organization's context.
--     Authorization here is a membership check in the application layer.
--
--   Data plane (everything holding merchant business data): RLS-scoped, always.
--     This is where a leak is catastrophic — catalog, conversations, customers. It is
--     also where queries are always legitimately single-organization, so RLS costs
--     nothing and buys a fail-closed guarantee.
--
-- current_setting('app.organization_id', true) returns NULL when unset, so a data-plane
-- query issued outside withTenant() matches zero rows. It fails closed, not open.
--
-- WITH CHECK matters as much as USING: without it a tenant could INSERT rows carrying
-- another tenant's organization_id — a write leak rather than a read leak.
--
-- Every future data-plane table (catalog, products, knowledge base — W2 onward) MUST be
-- added to this list in its own migration. tests/isolation.test.ts enumerates the
-- database and fails if a table with an organization_id column has no policy, so this
-- is enforced mechanically rather than remembered.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION current_org_id() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.organization_id', true), '')::uuid
$$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'conversations', 'messages', 'agent_actions', 'recommendations', 'outcomes'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($f$
      CREATE POLICY org_isolation ON %I
        USING (organization_id = current_org_id())
        WITH CHECK (organization_id = current_org_id())
    $f$, t);
  END LOOP;
END $$;
