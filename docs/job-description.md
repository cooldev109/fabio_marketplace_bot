# AI Customer Service & Sales Platform — Project Description

**Consolidated version.** Rewrites the original requirement with everything settled during the client conversation folded in. Where the original requirement and the conversation conflict, the conversation wins. See [project.md](project.md) for the full transcript and decision history.

---

## 1. The product

A **multi-tenant SaaS subscription platform** that gives each merchant their own AI agent to **support and sell** on the channels their customers already use — starting with WhatsApp and a website widget.

Scope covers four journeys: deployment, automated service, human service, and continuous improvement.

### What makes this product different

Three premises run through the entire scope. Dropping any one of them means redesigning the rest:

1. **Real self-service.** The merchant onboards alone, with nobody guiding them. This is what makes the subscription model work: the product cannot grow in complexity with every new customer.
2. **The agent acts, it doesn't just answer.** A conversation that ends in an action resolves. A conversation that ends in information just pushes the problem downstream.
3. **A rich catalog is a consequence of usage, not a prerequisite.** The platform does the heavy lifting on enrichment; the merchant only reviews.

### Out of scope (explicit decisions)

- **Visual flow editor** (nodes and arrows). Rejected. Every node exists because the bot can't understand free text — for the end customer it becomes a phone menu, and for the merchant it's programming with a mouse and becomes the single biggest onboarding objection. The agent understands natural language; the merchant configures **rules and knowledge**, not paths.
- **Per-client custom integration.** Every new source enters as an adapter, never as a change to the agent.
- **Behavior analysis and correlation screens.** Later phase (see §7).

---

## 2. Architecture — structural decisions

### 2.1 Single point of contact for data sources

The agent speaks **one language only**: *"what is the price and stock for SKU X?"*, *"what is the status of order Y?"*. Behind that interface, **one adapter per platform** translates to Shopify, Nuvemshop, Bling, Mercado Livre, the merchant's own ERP, CRM, or knowledge base.

Consequences:
- Supporting a new platform means writing one adapter (days of work), without touching the agent.
- It applies to any source, not just the catalog: orders, customer records, knowledge base, the merchant's own system.
- It is the protection against channel and platform lock-in — including against unilateral pricing or policy changes from Meta or Mercado Livre.

### 2.2 The catalog is a tool, not memory

The common failure is dumping the whole catalog into a vector store and hoping the model gets it right. The correct design:

| Aspect | Decision |
|---|---|
| **Search** | Hybrid: structured filtering in the database (category, attribute, price range, availability) + semantic search **only** over the descriptive text, for vague queries ("something for a small, bright living room") |
| **Price and stock** | **Never** embedded in the index. Read live from the API at response time — otherwise the agent promises what no longer exists |
| **Sync** | Feed or API with **incremental** updates; no full reindex on every change |
| **Too many results** | The agent asks for what's missing instead of guessing (disambiguation) |
| **Zero results** | Offers the closest match and states explicitly that it's an approximation |
| **Auditability** | Every recommendation records which SKU was consulted and why |

Target reference scale: **~10,000 SKUs per tenant**.

### 2.3 Catalog ingestion

- **Preferred: the feed.** A URL or file (CSV/XML/JSON) with SKU, name, description, attributes, price, stock, image, link. Nearly every e-commerce platform already generates one natively — it's the same file that feeds Google Shopping. During onboarding the merchant **pastes their feed URL** and the agent is born knowing the catalog. This is what makes self-service viable.
- **The feed supplies what is stable** (description, attributes) → becomes the search index.
- **Price and stock come from the live API.**
- **Plan B:** spreadsheet import, for merchants with neither feed nor API.

---

## 3. Deployment Journey (self-service onboarding)

The manager must be able to do all of this alone, on day one:

1. Create an organization and select a service plan.
2. Connect a channel: WhatsApp (official Cloud API) or install the website widget.
3. Select an agent template.
4. Connect the catalog (feed URL) and data sources via adapters.
5. Automatic content extraction and organization.
6. Review identified **knowledge gaps** and the **list of covered intents**.
7. Run **test scenarios**.
8. Review **handoff, privacy, and permitted-action rules**.

### Readiness score

Onboarding culminates in a score covering:
- Knowledge coverage
- Tests passed
- Outstanding risks
- Active integrations
- Initial consumption estimate

**Goal:** a first safe agent in production **the same day**, for simple cases.

### Catalog enrichment (part of onboarding, ongoing afterward)

A poor catalog is the **single biggest quality limiter there is** — it matters more than model choice. No AI invents information that exists nowhere. So enrichment is the platform's job, not the merchant's:

1. **Automatic sweep** of everything that already exists: the feed, the product page, the photo, customer reviews.
2. **The AI builds the profile** with what catalogs never contain and customers always ask about: what it's for, who it's for, when it is **not** the right fit.
3. **Review by category, not product by product.** The merchant corrects once and it applies to all 300 items.
4. **Tacit knowledge through conversation, not forms.** What substitutes for what when stock runs out, what pairs well, why the expensive one is worth more, what to say when the customer thinks it's expensive — that's what sells, and it only exists in the merchant's head. The platform asks, they answer by text or voice, the AI structures it.
5. **Continuous enrichment** driven by the real questions arriving in conversations.

---

## 4. Automated Service Journey

The agent identifies the customer and the intent, retrieves authorized information, and decides the best action: **answer**, **request more data**, **execute an action**, or **hand off to a human**.

### Mandatory per-response record

Every generated response records:
- Source consulted
- Agent version
- Confidence level
- Associated cost
- Tools invoked

### Sensitive actions

Require **explicit user confirmation** and, in some cases, **additional authentication**.

### Performance expectation (stated honestly)

The reference result — **>70% of conversations resolved without human intervention** — came from a multi-tenant scheduling SaaS (restaurants, barbershops, aesthetics clinics) with a business model nearly identical to this project. It worked for two specific reasons: a **closed** set of intents (a dozen covered almost everything) and the agent **acted** (it had access to the real calendar).

**Catalog selling is harder than scheduling.** A calendar is born structured and unambiguous; 10,000 SKUs with poor descriptions are the opposite. Therefore:

- **Support:** a similar level, reachable quickly — it's the same class of problem.
- **Sales:** starts lower and climbs as the catalog enriches and the agent learns from real questions. **No promise of 70% autonomous sales on day one.**
- **What transfers directly** from the previous project is the architecture: multi-tenant, customer self-connection, single point of contact, an agent with tools to act, and an improvement loop over real conversations.

---

## 5. Human Service Journey

- On handoff, the agent receives the conversation with **full context**. The customer **repeats nothing** they already provided.
- On close, the system records: reason for contact, outcome, conversation summary, service quality, and **knowledge base update opportunities**.

---

## 6. Continuous Improvement Journey

The supervisor reviews:
- Handoffs
- Negative ratings
- Unresolved contacts
- Responses without a clear source

The AI **clusters similar failures** by pattern and suggests new content or conversation flows.

**Before publishing any change**, the supervisor replays historical conversations to verify the new version improved the target scenario **without degrading the others** (regression check).

---

## 7. Customer profiling and commercial intelligence

The client's end goal: behavior profiles correlated with relationship history, to lift conversion and support upsell and probability-driven promotions.

**Decision: collect in Phase 1, analyze in a later phase.**

- **Collecting** means recording the event: this conversation happened, the agent recommended this product in this context, the outcome was this. One table and one record per action — a few days inside Phase 1, negligible in the budget.
- **Analyzing** is the expensive part: screens, charts, correlation, rate-based recommendations. It can and should wait — with no data there is nothing to analyze.
- **Why collection cannot wait:** a conversation that happened and wasn't recorded is gone. There is no recovering it. Switching collection on only in Phase 2 zeroes out everything that runs until then, and analysis would start six months later from the same empty base as today.

---

## 8. Channels and dependency strategy

### MVP: official WhatsApp Cloud API + own widget

Validates fast and costs little.

### Marketplaces (Mercado Livre and similar) — evaluated in parallel

The client's diagnosis is correct: it's where product merchants overwhelmingly are, Mercado Livre exposes very rich product data, and it doesn't charge per message sent.

Caveats raised:
- **Swapping WhatsApp for a marketplace doesn't remove the dependency, it just changes the landlord.** Mercado Livre also changes the rules when it wants to.
- **Marketplaces tend to be more closed than WhatsApp** to third-party bots replying automatically. **To verify:** whether the Mercado Livre API permits what the platform needs to do.
- **The real protection isn't picking the right channel, it's depending on none of them** — and the adapter layer (§2.1) already delivers that.

**Agreed path:** MVP on WhatsApp + widget; Mercado Livre API assessment in parallel; if viable, it becomes the next channel.

### Messaging cost — open question

Position presented: Meta doesn't charge for replies inside the 24-hour window after the customer initiates contact; since the agent is reactive, nearly every conversation falls inside that window and the real cost lands on the AI, not on WhatsApp.

**Client's counterpoint, to be validated before locking the channel strategy:** *"Meta will charge for replies sent by businesses on the official WhatsApp Business API starting October 1, 2026. The rate will be US$0.0068 (about R$0.035) per interaction. The consumer app is unaffected — only integrated systems."*

If confirmed, the free-window argument weakens and the MVP's unit economics change. **The architecture does not change** — that's precisely what the single point of contact is for. ⚠️ **Verify the date and rate against official Meta sources before treating it as a pricing basis for the plan.**

---

## 9. Stack

| Layer | Technology |
|---|---|
| Backend | Node.js with queues |
| Frontend | React |
| Data | PostgreSQL + vector store (semantic search) |
| Infra | Docker, CI/CD, VPS |
| AI | Claude (Anthropic API), with **per-organization cost control** |
| Isolation | Multi-tenant with per-tenant data isolation |

**Visual reference:** https://loopia.com.br/ (Brazilian player — a reference for visual feel, not for scope).

---

## 10. Phasing

**Total estimate: 6 to 8 weeks.** Compression is possible, but 6–8 weeks is what a good result requires. The main risk is trying to ship everything at once.

### Phase 1 — Automated service *(pilot with a real customer)*
- Channels: WhatsApp Cloud API + widget
- Basic onboarding with readiness score
- Catalog: feed ingestion, hybrid search, live price/stock
- Adapter layer and single point of contact
- Per-response recording (source, version, confidence, cost, tools)
- Sensitive actions with confirmation
- **Event collection switched on from day one**

### Phase 2 — Human service
- Handoff with full context
- Close-out with reason, outcome, summary, quality, and KB opportunities

### Phase 3 — Continuous improvement and commercial intelligence
- Review of handoffs, negative ratings, unresolved contacts, sourceless responses
- Failure clustering and content/flow suggestions
- Historical conversation replay with regression checking
- Profile and behavior analysis over the data accumulated in Phase 1

---

## 11. Open items

| Item | Status |
|---|---|
| Start date | Open |
| Budget | Open — the profiling/behavior scope implies a larger budget |
| Domain | Pending from client |
| Authenticated Meta account (WhatsApp Business) | Pending from client |
| Anthropic API key | ⚠️ **Shared in plaintext in chat — revoke and reissue.** Store in a secrets manager / environment variable, never in the repository |
| Meta pricing change effective 2026-10-01 | Verify against official sources |
| Mercado Livre API | Assess feasibility for third-party automated replies |

---

## 12. Communication

Client and developer do not share a language; voice meetings are not viable as the default. Agreed:
- Communication via **chat, screenshots, and video** on the platform.
- Meetings only when urgent, with interpreter support.
- Progress tracking through the same channel.
