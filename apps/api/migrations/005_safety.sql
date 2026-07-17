-- W4: cost control, rules, and sensitive actions.

-- ---------------------------------------------------------------------------
-- Cost ledger.
--
-- A rolling counter, not a SUM over agent_actions. The check runs before EVERY customer
-- message, and a table scan per message is a scan that grows with the merchant's
-- success — the busiest tenant would get the slowest limit check, which is exactly
-- backwards.
--
-- The period is a month bucket ('2026-07'). Plans bill monthly, so the limit resets
-- monthly, and a bucketed row means no window function and no date arithmetic on the
-- hot path.
-- ---------------------------------------------------------------------------
CREATE TABLE cost_counters (
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  period           text NOT NULL,
  cost_usd         numeric(12,6) NOT NULL DEFAULT 0,
  message_count    integer NOT NULL DEFAULT 0,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, period)
);

-- ---------------------------------------------------------------------------
-- Rules. Configuration, NOT a decision tree (CLAUDE.md invariant 8).
--
-- Every rule is a condition and a consequence the merchant states in their own terms:
-- "when someone mentions a refund, get a human". There are no nodes, no branches, and no
-- ordering the merchant has to reason about — the agent reads these as constraints and
-- applies judgement, which is the entire reason a flow editor was rejected.
-- ---------------------------------------------------------------------------
CREATE TABLE agent_rules (
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),

  kind             text NOT NULL CHECK (kind IN ('handoff', 'privacy', 'permitted_action', 'knowledge')),

  -- What the merchant typed. Shown back to them verbatim in the dashboard, and rendered
  -- into the agent's prompt as a constraint. Their words, not a serialised expression —
  -- a merchant must be able to read their own rule back and recognise it.
  rule             text NOT NULL,

  is_active        boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_rules_org_idx ON agent_rules (organization_id, kind, is_active);

-- ---------------------------------------------------------------------------
-- Sensitive actions awaiting confirmation (CLAUDE.md invariant 6).
--
-- The row IS the guarantee. An action the agent wants to take exists only as a proposal
-- until a confirmation arrives; nothing executes off the back of a model deciding it
-- should. The customer's own words are the confirmation, but the state lives here — not
-- in the conversation, where a prompt injection could fabricate it.
-- ---------------------------------------------------------------------------
CREATE TABLE pending_actions (
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id  uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,

  action_kind      text NOT NULL,
  -- What the agent proposes to do. Rendered to the customer for confirmation.
  summary          text NOT NULL,
  payload          jsonb NOT NULL DEFAULT '{}'::jsonb,

  status           text NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'confirmed', 'rejected', 'expired', 'executed')),

  -- Confirmation is not open-ended. An "ok" an hour later is not consent to something
  -- the customer has forgotten proposing.
  expires_at       timestamptz NOT NULL,
  confirmed_at     timestamptz,
  executed_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX pending_actions_org_conv_idx ON pending_actions (organization_id, conversation_id, status);

-- ---------------------------------------------------------------------------
-- Knowledge base — merchant answers that are not products.
--
-- Behind the same conceptual boundary as the catalog: the agent asks, it never learns
-- where the answer lives. Delivery, returns, opening hours — the things a feed will
-- never contain and the merchant knows by heart.
-- ---------------------------------------------------------------------------
CREATE TABLE knowledge_entries (
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),

  question         text NOT NULL,
  answer           text NOT NULL,
  -- Merchant-authored grouping. Free text on purpose — imposing a taxonomy is the kind
  -- of upfront work that makes onboarding fail.
  topic            text,

  is_active        boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX knowledge_entries_org_idx ON knowledge_entries (organization_id, is_active);

-- Same Portuguese full-text treatment as products. No embeddings here yet: a merchant
-- has dozens of these, not thousands, and lexical search over dozens is exact and free.
-- Revisit if a merchant ever uploads a manual.
ALTER TABLE knowledge_entries ADD COLUMN search_text tsvector
  GENERATED ALWAYS AS (
    setweight(to_tsvector('portuguese', coalesce(question, '')), 'A') ||
    setweight(to_tsvector('portuguese', coalesce(topic, '')), 'B') ||
    setweight(to_tsvector('portuguese', coalesce(answer, '')), 'C')
  ) STORED;
CREATE INDEX knowledge_entries_search_idx ON knowledge_entries USING gin (search_text);

-- ---------------------------------------------------------------------------
-- Knowledge gaps — what customers ask that we cannot answer.
--
-- This is the raw material for W6's enrichment loop and the supervisor review in the
-- spec's Jornada de Melhoria Contínua. Recorded from now, because a question nobody
-- logged is a question nobody can learn from.
-- ---------------------------------------------------------------------------
CREATE TABLE knowledge_gaps (
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id  uuid REFERENCES conversations(id) ON DELETE SET NULL,

  question         text NOT NULL,
  -- Why the agent could not answer: no product matched, no knowledge entry, a rule
  -- forbade it. Distinguishing these is what makes the gap actionable.
  reason           text NOT NULL,
  occurrences      integer NOT NULL DEFAULT 1,
  resolved_at      timestamptz,
  first_seen_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX knowledge_gaps_org_idx ON knowledge_gaps (organization_id, resolved_at, occurrences DESC);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'cost_counters', 'agent_rules', 'pending_actions', 'knowledge_entries', 'knowledge_gaps'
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
