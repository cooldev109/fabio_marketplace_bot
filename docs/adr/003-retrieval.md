# ADR 003 — Hybrid retrieval, and why the agent must judge relevance

**Status:** Accepted (W3)
**Invariants:** [CLAUDE.md](../../CLAUDE.md) #1 (catalog is a tool), #2 (price never indexed)

## Context

W3 needs semantic search over product descriptions. Two questions had to be answered with measurements rather than opinions: where embeddings come from, and whether they actually work.

## Decision 1 — Embeddings run locally

**Anthropic has no embeddings API.** Claude is completions and tool use. The options were a second vendor (Voyage, OpenAI — another key, another bill, another thing the client must agree to) or a small model on our own VPS.

Measured on the production box (2 cores):

| | |
|---|---|
| Model | `multilingual-e5-small`, 384 dims |
| Throughput | **36 products/sec** → 10k SKUs in ~5 minutes |
| Query latency | **7ms** |
| Marginal cost | **zero** |
| New credentials | **none** |

Multilingual is not negotiable — an English-only model embeds *"sofá em linho bege"* as noise, and this is a Portuguese market.

If the eval shows the small model is insufficient, Voyage becomes an upgrade justified by a number. Today it isn't needed: every semantic query in the eval set passes.

## Decision 2 — The measurement that changed the design

The plan was: semantic search, with a distance threshold to reject out-of-catalog queries. **The calibration killed it.**

Cosine distance to the nearest product in a 10k furniture catalog:

| Query | Valid? | Distance |
|---|---|---|
| `mesa de jantar madeira` | yes | 0.0914 |
| `sofa bege` | yes | 0.0998 |
| `poltrona veludo` | yes | 0.1068 |
| `preciso iluminar melhor a sala` | yes | 0.1352 |
| **`algo pra sala pequena e clara`** | **yes — the spec's headline query** | **0.1529** |
| **`ração para cachorro`** | **no — dog food** | **0.1519** |
| `geladeira frost free` | no | 0.1600 |
| `XYZ-99999` | no | 0.1773 |
| `iphone 15 pro max` | no | 0.1942 |
| `notebook gamer` | no | 0.2058 |

**The bands overlap.** The single query this product is designed around scores *worse* than dog food. No threshold separates them. A lexical gate fails for the same reason: valid vague queries have no keyword overlap either — that's what makes them vague.

### What follows from this

**Relevance is the agent's judgement, not the retrieval layer's.** Retrieval returns candidates and reports how it found them (`semanticRank`, `lexicalRank`, `strategy`, `totalMatched`). The agent looks at what came back and decides whether it answers the question.

This is not a workaround — it is why the spec says *"quando retorna zero, oferece o mais próximo e deixa claro que é aproximação"*. The design already assumed the agent qualifies its answers; this measurement proves it is load-bearing rather than polish. It is also why the catalog is a **tool** and not context: the agent has to see the actual products to judge them.

## The design

1. **Exact SKU first.** A SKU is an identifier, not a concept. Embedding `SOF-00010` puts it next to every other `SOF-*` code — the eval caught this returning `SOF-03327`, confidently and wrong. Identifiers get an exact lookup, and a SKU that matches nothing returns nothing rather than a near-miss.
2. **Structured filter next.** Category, brand, attributes. This is what decides *plausibility*, since similarity can't.
3. **Semantic + lexical, fused by RRF.** Fusing *ranks* rather than scores, because cosine (~0.09–0.21, compressed) and `ts_rank` (unbounded, sparse) are not on comparable scales. Portuguese stemming so `sofas` matches `Sofá`.
4. **Price and stock resolved live, after retrieval, for final candidates only.**

Embeddings live in their own table: a product must be filterable the instant it syncs even if its vector lands later, a model change must invalidate vectors without touching catalog data, and `source_hash` covers only the *descriptive* text — so a feed that rewrites every URL re-embeds nothing.

## The number

30 hand-labelled Portuguese queries against the deliberately messy 10k catalog (30% no description, 34 category spellings):

| Category | Hit rate |
|---|---|
| Exact SKU | **3/3 — 100%** |
| Brand + attribute | **6/6 — 100%** |
| **Semantic / vague** | **8/8 — 100%** |
| Category browse | **4/4 — 100%** |
| Ambiguous | **4/4 — 100%** |
| Nonexistent | **1/5 — 20%** |
| **Overall** | **26/30 — 87%** |

Latency p50 **55ms**, p95 **74ms**.

**The 4 misses are all `nonexistent`, and they are not fixable at this layer** — that is what the distance table above proves. They are the agent's responsibility and are asserted in the agent tests, not here.

Read the 100% on `semantic_vague` with care: the judgement is top-3 and, for the broadest queries, "any living-room furniture is acceptable". That is the honest bar for a query like *"quero renovar minha sala de estar"* — but it is a generous one, and it is not the same claim as "the agent recommends well".

## Consequences

- **The eval set is the regression baseline** for W4 (did safety rails degrade retrieval?) and W6 (did enrichment help? — before/after on this exact set).
- **The eval is excluded from `npm test`** (`npm run eval` runs it). It embeds 10k products, ~5 minutes; putting that in the suite every contributor runs on every change would get the suite ignored.
- **The eval had a bug and the code was right.** A query labelled `MES-00500` expected a SKU that doesn't exist — index 500 is a *tapete*. Retrieval correctly returned nothing. Labels are now verified against the fixture rather than assumed. Worth remembering when the pilot's real eval set is built in W8: a failing eval is not automatically a failing system.
