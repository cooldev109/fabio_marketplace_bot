-- W3: the widget channel.
--
-- This is the first PUBLIC surface. Everything before it sat behind a login; this one is
-- reachable by anyone who can load a merchant's website, and every message it accepts
-- costs real money (~$0.017/turn, measured). The schema is shaped around that fact.

-- ---------------------------------------------------------------------------
-- Per-merchant widget configuration.
--
-- `allowed_origins` is the merchant's own site. A widget key is public by necessity —
-- it ships in the page source — so the origin check is what stops someone lifting a
-- merchant's key and running their conversations on that merchant's budget.
-- ---------------------------------------------------------------------------
CREATE TABLE widget_configs (
  organization_id  uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  -- Public. Embedded in the merchant's page. Not a secret and must never be treated as one.
  public_key       text NOT NULL UNIQUE,
  is_enabled       boolean NOT NULL DEFAULT true,
  -- Empty array = allow any origin. Correct for local development, and a decision the
  -- merchant makes knowingly during onboarding — not a default we pick for them.
  allowed_origins  jsonb NOT NULL DEFAULT '[]'::jsonb,

  -- Merchant-authored rules and knowledge. Rules, not a decision tree (invariant 8).
  agent_instructions text,
  greeting         text,

  -- Abuse limits. Defaults chosen against the measured cost: 30 messages/session is a
  -- long genuine conversation and about $0.50; 2000/day per org is ~$34 and far above
  -- any pilot's real traffic, while still bounding a scripted attack.
  max_messages_per_session integer NOT NULL DEFAULT 30,
  max_messages_per_day     integer NOT NULL DEFAULT 2000,

  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- One browser session. Maps a visitor to a conversation without any login.
-- ---------------------------------------------------------------------------
CREATE TABLE widget_sessions (
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id  uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,

  -- Hashed, like the login session tokens in 001. A database read must not yield a
  -- replayable session that can spend the merchant's budget.
  token_hash       text NOT NULL UNIQUE,

  message_count    integer NOT NULL DEFAULT 0,
  origin           text,
  expires_at       timestamptz NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX widget_sessions_org_idx ON widget_sessions (organization_id, created_at DESC);
CREATE INDEX widget_sessions_expires_idx ON widget_sessions (expires_at);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['widget_configs', 'widget_sessions'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;

-- widget_configs keys on organization_id as its primary key, so the policy scopes on
-- that column directly rather than a separate one.
CREATE POLICY org_isolation ON widget_configs
  USING (organization_id = current_org_id())
  WITH CHECK (organization_id = current_org_id());

CREATE POLICY org_isolation ON widget_sessions
  USING (organization_id = current_org_id())
  WITH CHECK (organization_id = current_org_id());

-- ---------------------------------------------------------------------------
-- Public key lookup.
--
-- The chicken-and-egg problem: resolving a public key to an organization must happen
-- BEFORE we know which organization to scope to, so it cannot run inside withTenant().
--
-- A SECURITY DEFINER function is the narrow, auditable answer. It exposes exactly one
-- fact — key → organization id — and nothing else. The alternative, granting the app
-- role a general RLS bypass, would hand it the keys to every merchant's data in order to
-- solve a lookup.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION resolve_widget_key(key text)
RETURNS TABLE (organization_id uuid, max_messages_per_session integer, max_messages_per_day integer, allowed_origins jsonb, agent_instructions text, greeting text)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
STABLE
AS $$
  SELECT w.organization_id, w.max_messages_per_session, w.max_messages_per_day,
         w.allowed_origins, w.agent_instructions, w.greeting
  FROM widget_configs w
  WHERE w.public_key = key AND w.is_enabled = true
$$;

REVOKE ALL ON FUNCTION resolve_widget_key(text) FROM PUBLIC;
