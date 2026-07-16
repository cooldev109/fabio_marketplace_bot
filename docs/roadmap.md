# Roadmap

Execution plan for the platform described in [job-description.md](job-description.md). Eight weeks to a real pilot, structured so the riskiest assumptions get tested early and nothing on the critical path waits on someone else's paperwork.

---

## 0. Read this first — the estimate vs. the scope

The 6–8 week figure was given to the client **before** the conversation added catalog search over ~10k SKUs, the adapter layer, catalog enrichment, and behavioral event collection. Those are not small additions. Honest reading:

| Interpretation | Verdict |
|---|---|
| All three phases in 6–8 weeks | **Not real.** Phase 3 also can't start meaningfully — it needs accumulated data |
| Phase 1 (automated service + onboarding + catalog + collection) in 6–8 weeks, piloted with a real merchant | **Achievable**, and matches what the proposal actually promised: "Começo pelo atendimento automatizado... funcionando com um cliente piloto real" |
| Phases 2 and 3 inside the same 8 weeks | **No.** Phase 2 is ~2–3 weeks after Phase 1; Phase 3 needs weeks of live traffic first |

**This roadmap plans Phase 1 across 8 weeks.** Phases 2 and 3 are sketched at the end with their own estimates. Align this with the client before the start date — if he's holding "6–8 weeks" to mean the entire scope including behavior profiling, that gap surfaces in week 7 as a fight, not a conversation.

---

## 1. Milestones

| # | Milestone | Target | Proves |
|---|---|---|---|
| **M0** | Environment live, tenant skeleton, CI/CD | End W1 | Foundations don't block feature work |
| **M1** | Agent answers over a real catalog in the widget | End W3 | The hard part works: hybrid retrieval + live price/stock |
| **M2** | Self-service onboarding completes unaided | End W5 | The subscription model is viable |
| **M3** | WhatsApp live, feature-complete Phase 1 | End W7 | Ready for a real merchant |
| **M4** | Pilot merchant in production, telemetry flowing | End W8 | **Phase 1 done** |

Each milestone is a **gate**: don't start the next block until the previous one demonstrably works on real data. The failure mode for this project is building all four journeys to 80% and having none of them usable.

---

## 2. Critical path and blockers

```
Tenancy ──► Adapter layer ──► Catalog ingest ──► Hybrid retrieval ──► Agent loop ──► Onboarding ──► Pilot
                                                                          │
                                            Widget ────────────────────────┤
                                            WhatsApp (BLOCKED) ────────────┘
```

**Client-side blockers — chase these before week 1:**

| Blocker | Blocks | Latest safe date |
|---|---|---|
| Authenticated Meta account (WhatsApp Business) | All WhatsApp work | **End of W4.** Meta Business verification can take days to weeks — start it now, not when we need it |
| Domain | WhatsApp webhooks, widget embed, production deploy | End of W4 |
| Reissued Anthropic API key | Agent work from W2 | **Before W1** |
| Pilot merchant identified, with feed URL + store platform | W6 onward; also informs which adapter is first | End of W3 |

**Design consequence:** the widget ships before WhatsApp. Same agent, same conversation model, but the widget has no external dependency — we own both ends. This means the agent gets validated on a real channel by W3 even if Meta verification drags. WhatsApp then becomes an adapter, not a rewrite. If the Meta account never arrives, the pilot still happens on the widget.

---

## 3. Phase 1 — week by week

### Week 1 — Foundations *(→ M0)*

- Repo, Docker, CI/CD, VPS, environments
- PostgreSQL schema: tenants, organizations, users, plans
- **Multi-tenant isolation from the first migration** — retrofitting tenant scoping later is a rewrite plus a data-leak class of bug
- Auth, organization creation, plan selection
- Secrets management (no keys in repo)
- **Event collection tables** (see W6 note — schema goes in now, cheap; backfill is impossible)

**Exit:** a new organization can be created and is provably isolated from another tenant's data.

### Week 2 — Adapter layer + catalog ingestion

- Define the **single point of contact** interface: `getProduct`, `searchProducts`, `getPriceAndStock`, `getOrderStatus`
- **Feed ingestion**: CSV/XML/JSON parser, URL polling, incremental sync (diff, not full reindex)
- First adapter: whichever platform the pilot merchant uses — pick from real need, not from a list
- Spreadsheet import (Plan B path)
- Product model: stable attributes vs. volatile (price/stock) split enforced at the schema level

**Exit:** a real 10k-SKU feed ingests, re-syncs incrementally, and price/stock resolve live through the adapter.

> **Watch:** this week is where "days of work per adapter" gets proven or disproven. If the first adapter takes two weeks, the subscription economics in §2.1 of the spec need revisiting — surface that immediately, don't absorb it.

### Week 3 — Hybrid retrieval + agent loop + widget *(→ M1)*

- Vector store; embed **descriptive text only**
- Hybrid query: structured filter (category, attribute, price range, availability) + semantic over descriptions
- Live price/stock resolution at response time — never from the index
- Agent loop with catalog-as-tool; **not** catalog-as-context
- Disambiguation (too many results → ask) and near-miss handling (zero results → closest + explicit approximation)
- Per-response recording: source, agent version, confidence, cost, tools invoked
- Widget: embed script, conversation UI, session handling

**Exit — M1:** a stranger can ask "something for a small, bright living room" in the widget, get a real in-stock product, and the response carries its source, confidence, and cost.

> **This is the highest-risk week and the reason it sits at W3, not W6.** Everything downstream assumes retrieval quality is adequate. If hybrid search over a poor catalog returns junk, we learn it with five weeks left to react, not one.

### Week 4 — Agent quality, actions, safety

- Intent coverage and the covered-intents list
- Knowledge gap detection
- Sensitive actions: explicit confirmation, additional authentication where required
- Permitted-action rules, privacy rules, handoff rules (rules engine — **not** a flow editor)
- Per-organization AI cost control and limits
- Knowledge base ingestion behind the same adapter interface

**Exit:** the agent refuses what it should, confirms what it must, and never answers without a traceable source.

### Week 5 — Self-service onboarding *(→ M2)*

- Guided flow: org → plan → channel → template → feed URL → sources
- Automatic content extraction and organization
- Agent templates
- Test scenario runner
- **Readiness score**: knowledge coverage, tests passed, outstanding risks, active integrations, consumption estimate

**Exit — M2:** someone who has never seen the product completes onboarding to a "safe to publish" score **with no help**. Test this literally — hand it to a person, watch, don't coach. Where they stall is the finding.

### Week 6 — Catalog enrichment + event collection *(→ M2.5)*

- Automatic sweep: feed, product page, photo, customer reviews
- AI-generated product profiles: what it's for, who for, when **not** to buy
- **Category-level review UI** — correct once, applies to 300 items. Never product-by-product
- Tacit knowledge capture by conversation (text and voice in, AI structures out)
- **Event collection wired live**: conversation happened, agent recommended X in context Y, outcome Z

> **Collection is non-negotiable this week.** Analysis waits for Phase 3, but every conversation that runs before collection is switched on is permanently lost. This is a few days of work that determines whether Phase 3 starts with six months of data or an empty table.

**Exit:** a deliberately poor catalog measurably improves after a sweep + one category review pass.

### Week 7 — WhatsApp + hardening *(→ M3)*

- WhatsApp Cloud API integration as a channel adapter
- 24h service window handling; template messages for outside it
- Message cost tracking per organization
- Load testing at 10k SKUs, concurrent conversations
- Security pass, error handling, observability

**Exit — M3:** feature-complete Phase 1 on both channels, holding up under real load.

### Week 8 — Pilot *(→ M4)*

- Onboard the real pilot merchant end-to-end, self-service, watched but not helped
- Live traffic on their real catalog
- Monitor: resolution rate, retrieval quality, cost per conversation, unsourced responses
- Fix what real usage reveals — reserve the whole week for this, it will fill

**Exit — M4: Phase 1 complete.** A paying-shaped merchant is live and telemetry is accumulating for Phase 3.

---

## 4. Phase 2 — Human service *(~2–3 weeks after Phase 1)*

Deliberately after the pilot: handoff design should be informed by watching where the agent actually fails, not by guessing in week 2.

- Agent console, conversation queue, assignment
- **Handoff with full context** — the customer repeats nothing. This is the promise in the proposal; it's the whole point
- Close-out capture: reason, outcome, summary, quality, KB update opportunities
- Handoff triggers from the rules defined in W4

---

## 5. Phase 3 — Continuous improvement *(~3–4 weeks, gated on data)*

**Do not start until the pilot has produced weeks of real conversations.** Building failure clustering against an empty table is theater.

- Supervisor review: handoffs, negative ratings, unresolved contacts, sourceless responses
- AI failure clustering by pattern → content and flow suggestions
- **Historical conversation replay with regression checking** — improve the target scenario without degrading the others. This is the piece that makes the agent compound instead of oscillate
- Agent versioning and publish gates
- Behavior profiling and commercial intelligence over the Phase 1 event data — the client's stated end goal
- Mercado Livre channel, if the API assessment (below) clears it

---

## 6. Parallel tracks

Small, non-blocking, run alongside:

| Track | When | Why |
|---|---|---|
| **Mercado Livre API assessment** | W2–W4, timeboxed to ~2 days | Committed to the client. Answers one question: does the API permit third-party automated replies? Answer shapes Phase 3 channel scope |
| **Meta pricing verification** | W1 | The client's claim of per-interaction charging from 2026-10-01. Affects plan pricing, not architecture. Verify against official Meta sources — a plan priced on a wrong assumption is a slow-motion problem |
| **Client demos** | End of each week | Chat, screenshots, video — the agreed communication model. Weekly cadence substitutes for the meetings language makes impractical |

---

## 7. Risks

| Risk | Impact | Mitigation |
|---|---|---|
| **Meta account/verification late** | WhatsApp slips | Widget-first sequencing. Pilot survives on widget alone. Chase from day 1 |
| **Pilot merchant's catalog is poor** | Bad sales results, looks like the agent failed | This is *expected*, not a surprise — it's why enrichment (W6) exists. Frame it with the client upfront: sales quality starts low and climbs |
| **Retrieval quality inadequate at 10k SKUs** | Core value proposition fails | Tested at W3, not W7. Five weeks of runway to react |
| **First adapter takes far longer than days** | Subscription economics break | Learned in W2. Escalate immediately |
| **Scope drift toward Phase 2/3 features** | Phase 1 ships at 80%, pilot never happens | Gates. M4 is the only week-8 deliverable that counts |
| **Client expects all 3 phases in 8 weeks** | Relationship damage at the finish line | **Resolve before start.** See §0 |
| **No budget agreed** | Profiling scope was flagged as costing more, never priced | Price Phase 3 before it's assumed included |

---

## 8. Assumptions

- One developer. Add capacity and W2/W3 parallelize; W5 and W6 don't compress well regardless.
- Pilot merchant is available and has a feed. If they don't, W2 shifts to spreadsheet import and W6 matters more.
- Claude (Anthropic API) for the agent; per-org cost tracking from W3.
- The client reviews weekly and unblocks credentials promptly. The single biggest schedule risk on this project is not code — it's waiting.
