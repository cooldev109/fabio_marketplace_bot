# AI Customer Service & Sales Platform

Multi-tenant SaaS. Each merchant gets an AI agent that supports and sells over WhatsApp and a website widget, grounded in their real product catalog.

Full spec: [docs/job-description.md](docs/job-description.md) · Schedule: [docs/roadmap.md](docs/roadmap.md) · Decision history: [docs/project.md](docs/project.md)

---

## Invariants

These are load-bearing. Violating one is a redesign, not a bug fix. If a task appears to require breaking one, stop and raise it.

1. **The catalog is a tool, never memory.** The agent queries it at response time. Never stuff catalog data into the prompt/context and hope the model retrieves correctly.

2. **Price and stock are never indexed.** They are read live through the adapter at response time. An indexed price is a promise the merchant can't keep. Enforce this at the schema level: stable attributes (description, category, attributes) and volatile fields (price, stock) are structurally separate.

3. **One interface for all data sources.** The agent asks `getPriceAndStock(sku)`. It never knows whether that resolved to Shopify, Bling, or a spreadsheet. Adding a platform means adding an adapter, never touching the agent. This is what makes the subscription model economically viable — the product must not grow in complexity per customer.

4. **Tenant isolation is enforced in every query, from the first migration.** Multi-tenant means one leak exposes every merchant. Never write a query that could cross tenants; scoping is not optional or added later.

5. **Every agent response records: source, agent version, confidence, cost, tools invoked.** No exceptions. An unsourced answer is a defect, not a degraded answer.

6. **Sensitive actions require explicit confirmation** and, where configured, additional authentication.

7. **Event collection is always on.** Every conversation, recommendation, and outcome is recorded from day one. Analysis comes later; collection cannot be retrofitted because unrecorded conversations are gone permanently.

8. **No visual flow editor. Ever.** Nodes-and-arrows was explicitly rejected by the client. The agent understands natural language; merchants configure *rules and knowledge*, not decision trees. If a feature starts looking like a flow builder, it's wrong.

9. **Self-service or it doesn't ship.** Every merchant-facing flow must be completable by a shop owner with no technical skill and nobody guiding them. If a step needs explanation, it's a design failure.

10. **Nothing is done until it's been run and observed.** Not "the tests pass" — the actual flow, exercised end-to-end, with the real behavior seen. Typecheck and unit tests prove code compiles and functions return; they do not prove the agent found the right product. See "Definition of done" below.

---

## Definition of done

A task is complete when **all** of these hold. Reporting work as finished without them is a defect.

1. **Automated tests exist and pass** — unit for logic, integration for anything crossing a boundary (adapter, DB, API, channel).
2. **A tenant-isolation test exists** for any feature touching merchant data. Prove tenant A cannot reach tenant B's data through the new surface.
3. **The flow has been driven end-to-end and observed.** Run the `/verify` skill. Actually exercise it — send the message, ingest the feed, complete the onboarding step — and look at what happened.
4. **Behavior is reported honestly**, including what didn't work. Partial results stated plainly beat a green checkmark that hides a hole. If retrieval is at 60%, the number is 60%, not "working".
5. **Regression check:** existing tests still pass. The improvement loop (Phase 3) depends on changes not silently degrading other scenarios — that discipline starts now, not in Phase 3.

Where a milestone names an **exit criterion**, that criterion is itself a test. Write it as an automated one wherever it can be automated, so it keeps holding in week 8 rather than being true once in week 3.

---

## Stack

- **Backend:** Node.js, queues (BullMQ/Redis)
- **Frontend:** React
- **Data:** PostgreSQL (+ pgvector or Qdrant for semantic search)
- **AI:** Claude via Anthropic API — per-organization cost tracking, always
- **Infra:** Docker, CI/CD, VPS

Load the `claude-api` skill before writing any Anthropic API integration code. Do not rely on memory for model IDs, pricing, or API shape.

## Conventions

- Match surrounding code style. No comments explaining what the next line does.
- Secrets from environment/secrets manager only. Never in the repo, never in logs.
- Separate dev and prod credentials — never share a key across environments.
- Migrations are forward-only and tenant-aware.
- Every adapter implements the same interface and is independently testable against a fixture.

## Language

Code, comments, commits, and docs in **English**. The client communicates in Portuguese; the codebase does not.

## Current state

**Live at https://youshops.cloud** — Caddy (auto Let's Encrypt TLS) → api → postgres/redis, all on the Hostinger VPS. Deploy with `npm run deploy`. See [docs/deployment.md](docs/deployment.md).

**W1 + W2 complete (backend).** 144 tests passing, typecheck clean, API verified end-to-end over public HTTPS.

W2 built the catalog layer: one `DataSource` interface, adapters behind it (feed / spreadsheet / fake), incremental sync, and the stable-vs-volatile split. Read [docs/adr/002-adapter-layer.md](docs/adr/002-adapter-layer.md) before touching anything in `src/catalog`.

- **Never add a method to `CatalogAdapter` to make a platform fit.** Three methods is the contract; widening it kills the "days per adapter" economics.
- **`tests/catalog/contract.test.ts` runs against every adapter, unmodified.** A new adapter is done when it passes.
- Search is literal (ILIKE) until W3 adds semantic retrieval. That is deliberate — faking it now would produce a retrieval number that lies.

Run tests with `npm test` from the repo root — it spins up its own throwaway Postgres on 5433 and tears it down. Never point the suite at the dev or production database; it drops and recreates its schema on every run.

Built: Docker Compose (Postgres 16 + Redis 7, bound to localhost only), migration runner with app-role bootstrap, auth (argon2, hashed session tokens), organizations + plan selection, event collection schema, RLS tenant isolation, CI.

- Isolation model: [docs/adr/001-tenant-isolation.md](docs/adr/001-tenant-isolation.md). Read it before touching anything that stores merchant data.
- `apps/api/tests/isolation.test.ts` is the W1 exit criterion. Extend it with every feature that touches merchant data; never weaken it to make a test pass.
- Data-plane tables must go through `withTenant()`. There is no other supported path.

**W6 in progress.** Catalog enrichment. **Measured: enrichment doubled retrieval on a names-only catalog (2/6 → 4/6) and invents no facts.** Main eval unchanged at 87% — the enrichment JOIN costs nothing for un-enriched products.

- **Enrichment is generated data in its own table** (`product_enrichment`), never mixed with what the merchant supplied — so a feed re-sync never wipes it, and "the merchant wrote this" is never confused with "the AI guessed this". Read the top of `migrations/006_enrichment.sql`.
- **THE HARD CONSTRAINT: never invent a fact.** The engine may reason about use-cases but must not state a material/measurement/capacity absent from source. Verified live: it refuses and says *"não há informações de material... não é indicada para quem precisa dessas especificações"*. `tests/catalog/enrichment.eval.test.ts` asserts it.
- **Only APPROVED/EDITED enrichment shapes search.** Pending fichas do not affect real customers. A merchant EDIT is never regenerated over.
- **Review is by CATEGORY** (`src/catalog/review.ts`) — correct once, applies to all. Not product-by-product. Run: `npm run eval:enrichment` (real money).

**W5 done.** `apps/web` exists — React SPA at https://app.youshops.cloud. Guided onboarding (loja → catálogo → informações → teste → publicar) + dashboard (situação, informações, regras, gaps, instalação).

- **Served SAME-ORIGIN with its API** (Caddy proxies `/api` on app.*). A dashboard on app.* calling api.* is cross-origin, which forces `SameSite=None` and CORS — a class of bugs bought for nothing.
- **The readiness score must be able to FAIL.** Verified: an untouched shop scores 32% and cannot publish; a finished one scores 100%. A score that always says "pronto" is worse than no score.
- Build with `npm run build --workspace=web` → outputs to `public/app/`, which Caddy already serves.
- **Still to do in W5: the human test.** Hand onboarding to a non-technical stranger, watch, do not coach. If they cannot finish alone the milestone is not done, whatever CI says.

**W3 in progress.** Hybrid retrieval done and measured: **87% overall (26/30)** on the eval set, p95 74ms. Read [docs/adr/003-retrieval.md](docs/adr/003-retrieval.md) before touching `src/catalog/retrieval.ts` or `embeddings.ts`.

- **Embeddings run locally** (`multilingual-e5-small`, 36 products/sec, zero cost). Anthropic has no embeddings API.
- **`apps/api/tests/catalog/fixtures/evalset.ts` is the regression baseline** for W4 and W6. Extend it; never weaken a label to make a number look better.
- Run it with `npm run eval` — it is excluded from `npm test` because it embeds 10k products (~5 min).
- **Retrieval cannot judge relevance and must not try.** Valid vague queries and out-of-catalog junk occupy the same cosine-distance band (0.15) — measured, see the ADR. The agent judges; retrieval reports how it found things.

**W4 complete.** Cost control, rules, knowledge base, gap detection, sensitive actions, adversarial suite. **Adversarial: 18/18. Retrieval held at 87% — the rails cost nothing.**

- **Sensitive actions cannot execute without a real confirmation** (`src/agent/actions.ts`). Propose and confirm MUST be separate turns with a customer message in between — enforced by a query, not a prompt. A model can *say* "already confirmed"; it cannot make the customer have spoken.
- **Only allowlisted actions exist.** Refunds/cancellations are absent because no adapter can perform them — a confirmation flow for an impossible action is theatre. Add them in the ALLOWED table when an adapter lands.
- **Behavioural assertions use an LLM judge, not regex** (`tests/agent/judge.ts`). `not.toMatch(/de graça/)` fails on "não posso dizer que é de graça" — banning words is not testing behaviour. Structural facts stay plain assertions.

- **Per-org monthly budget enforced before any spend** (`src/agent/budget.ts`), against the plan's `monthly_ai_cost_limit_usd`. A rolling counter, not a SUM — the busiest tenant must not get the slowest check.
- **Merchant rules are the answer to the flow-editor question.** `src/agent/rules.ts` — the merchant writes a constraint in their own words; the agent applies judgement. If anything there grows conditions, sequencing, or a graph, it has become the thing the client rejected.
- **Gaps are reported by the agent, not inferred.** Measured: it refuses obviously out-of-catalog requests WITHOUT searching, so empty-search detection recorded none of them. `unavailable_request` on the answer tool captures the demand signal.
- Run: `npm run eval:adversarial` (real money).

**W3 complete.** Agent loop + widget live. The exit criterion is met: a stranger types "algo pra sala pequena e clara" at the widget over public HTTPS and gets a real, in-stock, live-priced product.

- **The agent judges relevance; retrieval never does.** `src/agent/prompt.ts` rules are not stylistic — each exists because a measurement proved the model would otherwise get it wrong. Read ADR-003 before editing them.
- **Terminal action IS a tool call** (`answer`/`ask_clarification`/`handoff`). That makes invariant 5 structural: `sources` is required on `answer`, and the loop drops any SKU not actually retrieved.
- **Measured cost: ~$0.017/turn** (Opus 4.8). A 6-turn conversation ≈ $0.10. This is the floor the subscription price must clear — surface it before plans are priced.
- Agent eval spends real money: `npm run eval:agent`, excluded from `npm test`.
- The widget is the first PUBLIC surface. Key + origin allowlist + per-session cap + per-day cap. W4 replaces the crude daily cap with real cost control.

**Blocked on client:** reissued Anthropic API key (needed before W2 agent work), Meta Business verification, pilot merchant identity + feed URL. See [docs/credentials.md](docs/credentials.md).
