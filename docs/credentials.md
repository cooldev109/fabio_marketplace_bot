# Credentials & Access Checklist

Everything needed to build and run the platform, who provides it, and what it blocks. Week references map to [roadmap.md](roadmap.md).

**Rule for all of it:** nothing in this document ever goes in the repository, in chat, or in a screenshot. Secrets manager or environment variables only. Separate credentials for development and production — never the same key in both.

---

## 1. Blocking — needed before or during Week 1

### 1.1 Anthropic API key ⚠️

| | |
|---|---|
| **Provider** | Client (his Anthropic account, his billing) |
| **Blocks** | All agent work from W2 |
| **Needed by** | Before W1 |

- The key shared in chat is **compromised** — it went through a marketplace chat log. **Revoke it in the Anthropic Console and issue a new one.**
- Issue **two separate keys**: one for development, one for production. Different spend limits.
- The client was correctly advised to create a dedicated key — do that per environment, not one key for everything.
- Set a **monthly spend limit** on the dev key. A retrieval bug in a loop over 10k SKUs is an expensive way to learn.
- Delivery: secrets manager, password manager share, or the client sets it directly on the VPS. **Not chat.**

### 1.2 VPS / hosting

| | |
|---|---|
| **Provider** | Client (his account, his billing) — or developer-provisioned and transferred |
| **Blocks** | Every deploy, M0 |
| **Needed by** | W1 |

- Root or sudo SSH access, key-based (not password).
- Decide ownership now: if the client owns the account, he keeps control and continuity after handoff. Recommended.
- Sizing: PostgreSQL + vector store + queues + app. Modest at pilot scale, but the vector index over 10k SKUs per tenant wants RAM.

### 1.3 Domain + DNS access

| | |
|---|---|
| **Provider** | Client |
| **Blocks** | WhatsApp webhooks, widget embed, TLS, production deploy |
| **Needed by** | End of W4 (WhatsApp), but W1 is better |

- Registrar login **or** DNS record delegation — the latter is enough and safer.
- Needs: app subdomain, API/webhook subdomain, widget CDN host.
- TLS is mandatory for Meta webhooks. Let's Encrypt covers it; no purchase needed.

### 1.4 Git repository + CI/CD

| | |
|---|---|
| **Provider** | Developer, client added as owner |
| **Blocks** | M0 |
| **Needed by** | W1 |

- Client should own or co-own the repo from day one, not receive a dump at the end.
- CI/CD secrets stored in the platform's secret store (GitHub Actions secrets or equivalent).

---

## 2. WhatsApp / Meta — start immediately, arrives slowly ⚠️

**This is the long pole and it is not a technical task — it's someone else's approval queue.** Meta Business verification can take days to weeks. Start it in W1 even though the code that needs it lands in W7. The roadmap sequences the widget first precisely so this can't stall the pilot, but WhatsApp cannot ship without all of the below.

| Credential | Provider | Notes |
|---|---|---|
| **Meta Business Account** | Client | Must be **verified** (business documents — CNPJ, etc.). This is the slow step. Start now |
| **WhatsApp Business Account (WABA)** | Client | Created under the Business Account |
| **Dedicated phone number** | Client | **Must not be active on the regular WhatsApp app.** A number already in use on consumer WhatsApp has to be migrated or abandoned — this catches people out. Use a fresh number |
| **Meta App (App ID + App Secret)** | Client, developer-configured | Created in developers.facebook.com under the Business Account |
| **System User permanent access token** | Client | Generate a System User token — **not** a user token. User tokens expire and take production down at the worst moment. Scopes: `whatsapp_business_messaging`, `whatsapp_business_management` |
| **Phone Number ID** | Derived | Read from the API once the number is registered |
| **WABA ID** | Derived | Same |
| **Webhook verify token** | Developer | We generate this — it's an arbitrary shared secret, not something Meta issues |

- **Payment method on the Meta Business Account** — required before messages send in production. Client's card.
- Test numbers are available for development, so W7 work can begin before verification clears. Production cannot.

---

## 3. Pilot merchant — needed by end of W3

Not "the client's" credentials — these belong to the real merchant who pilots. Identifying that merchant is itself on the critical path, because their platform determines which adapter gets built first (W2).

| Item | Why |
|---|---|
| **Catalog feed URL** | The primary ingestion path. CSV/XML/JSON. Usually already exists for Google Shopping |
| **E-commerce platform API credentials** | Live price/stock. Shopify (Admin API access token), Nuvemshop (client ID/secret + store token), Bling (API key), or whatever they run. **Format depends entirely on which platform — ask once the merchant is named** |
| **Order system access** | Order status lookups, if in scope for the pilot |
| **CRM access** | Only if customer history is in scope for the pilot |
| **Product page access** | For the enrichment sweep (W6) — usually just the public site, no credentials |
| **Written authorization to use their data** | Real customer conversations and catalog data. Get it in writing before W8, not after |

**If the merchant has no feed and no API**, W2 shifts to spreadsheet import and the enrichment work in W6 carries more weight. Worth knowing before W2, not during it.

---

## 4. Infrastructure — developer-provisioned

Self-hosted on the VPS unless the client prefers managed. No client credentials needed; listed so nothing is forgotten.

| Component | Notes |
|---|---|
| **PostgreSQL** | Self-hosted or managed. Separate dev/prod instances |
| **Vector store** | Self-hosted (pgvector, Qdrant) needs no external account. Managed (Pinecone, Qdrant Cloud) needs an account + API key — **client's account if managed**, so billing and ownership stay with him |
| **Redis** | Queues (Node.js + queues per the stack) |
| **Object storage** | Product images from the enrichment sweep, uploads. S3 / Cloudflare R2 / VPS disk. Client's account if cloud |
| **Error monitoring** | Sentry or similar. Optional but cheap; free tier covers pilot scale |

---

## 5. Open questions — not yet decided, needed before the relevant week

### 5.1 Payment / billing provider ⚠️ — never discussed

The spec has the merchant **selecting a service plan** during onboarding (§3 of [job-description.md](job-description.md)), and the whole product is a **subscription**. But no payment provider was ever discussed with the client. This is a real gap:

- **If plan selection must actually charge money in Phase 1**, we need a provider (Stripe, Pagar.me, Asaas, Mercado Pago — Brazilian market probably means one of the latter three) plus API keys, and it's meaningful additional work: plans, subscriptions, webhooks, dunning, invoices.
- **If the pilot is free/manual billing**, plan selection is just a field and this defers entirely.

**Recommendation:** defer real billing past the pilot. One pilot merchant doesn't need automated subscription management, and it's a week of work that teaches you nothing about whether the agent sells. But **ask the client explicitly** — he may assume it's included.

### 5.2 Mercado Livre developer account

- Needed only for the timeboxed API assessment (W2–W4).
- A free personal developer account is enough to read the API docs and test scopes. No client credentials required yet.
- Real integration credentials only matter if the assessment clears and it enters Phase 3.

### 5.3 Transactional email

- Needed if onboarding sends verification, invites, or password resets. Likely yes.
- SMTP or a provider (Resend, SendGrid, SES) + API key + a sending domain — which ties back to the domain in §1.3 (SPF/DKIM records).

---

## 6. What to send the client

Short version to paste into chat:

1. **Revoke the Anthropic key you sent me in chat and issue two new ones** — one dev, one prod, each with a spend limit. Send them through a password manager, not here.
2. **Start Meta Business verification today.** It's the slowest item and it's not something either of us can speed up. You'll need business documents.
3. **A fresh phone number for WhatsApp** — one that has never been used on the normal WhatsApp app.
4. **Domain + DNS access.**
5. **VPS** in your account (you keep ownership).
6. **Who is the pilot merchant, what platform do they run, and what's their feed URL?** This decides which integration I build first, so it's needed by week 3.
7. **Do you want real billing in the MVP, or manual for the pilot?** *(My recommendation: manual — see §5.1.)*

---

## 7. Security notes

- The Anthropic key already leaked once through chat. Treat that as the baseline expectation for how these things go wrong, and route everything through a password manager or secrets store instead.
- Development and production credentials must be different. A dev mistake should never be able to touch production data or spend production budget.
- Meta System User tokens are long-lived by design — that also means a leak is long-lived. Store accordingly.
- Multi-tenant means one leaked credential can expose **every merchant's data**, not just one. Isolation is enforced in code (W1), but credential hygiene is what keeps that promise honest.
- Client owns the accounts wherever possible. It protects him, and it protects you from being the single point of failure for his business after handoff.
