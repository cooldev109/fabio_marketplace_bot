# ADR 002 — The adapter layer and the stable/volatile split

**Status:** Accepted (W2)
**Invariants:** [CLAUDE.md](../../CLAUDE.md) #2 (price never indexed), #3 (one interface for all sources)

## Context

The product is a subscription. That single fact drives this entire design: **the product must not grow in complexity per customer.** If merchant #50 costs what merchant #1 cost, there is no business — every new customer becomes a project, and the margin disappears into integration work.

Two decisions follow.

## Decision 1 — One interface, adapters behind it

The agent asks `getPriceAndStock(sku)`. It never learns whether that resolved to Shopify, Bling, a CSV at a URL, or a spreadsheet someone emailed over.

Supporting a new platform is: write a class implementing three methods, add one `kind` value in a migration, add one `case` to [registry.ts](../../apps/api/src/catalog/adapters/registry.ts). Nothing else in the codebase learns the platform exists.

The **contract test suite** ([tests/catalog/contract.test.ts](../../apps/api/tests/catalog/contract.test.ts)) is what makes this claim measurable rather than aspirational. Every adapter runs the same suite unmodified. When Shopify arrives, the work is done when those tests pass.

> If a future adapter needs the contract relaxed to pass, the abstraction has leaked and the "days of work per adapter" claim is dead. Say so out loud — it is a business finding, not a coding detail.

## Decision 2 — Stable and volatile are different things

| | Stable | Volatile |
|---|---|---|
| What | name, description, brand, category, attributes, images | price, stock, availability |
| Where | our index, synced | the source, read live at response time |
| Why | changes rarely; searching it is the point | changes constantly; a stored copy is a lie |

A stored price is a promise the merchant cannot keep. The agent would quote last week's price, or recommend something that sold out this morning — and it would do so *confidently*, which is worse than not answering.

### Enforced in four places, deliberately

Any one mechanism can be worked around by someone in a hurry. All four cannot be, quietly:

1. **Types** — `StableProduct` and `PriceAndStock` are separate types, not one type with optional fields. Caching a price is a type error, not a judgement call.
2. **The parser boundary** — volatile columns are dropped in [parsers/index.ts](../../apps/api/src/catalog/parsers/index.ts) before a product object exists. They are never in memory long enough to be persisted by accident. A *separate* module ([parsers/volatile.ts](../../apps/api/src/catalog/parsers/volatile.ts)) reads the volatile half; the two never share an object.
3. **The database** — `products` has no price column, and a CHECK constraint (`products_no_volatile_attributes`) rejects `price`/`preco`/`estoque`/etc. smuggled into the attributes JSON. Breaking this requires writing a migration, which is reviewable.
4. **Tests** — the contract suite asserts no adapter ever yields a price in its stable output; the invariant suite asserts a feed full of prices ingests with none reaching the index.

Verified by sabotage: making the parser stop dropping volatile fields produces **14 failures**, including the database constraint rejecting the write outright.

### Freshness is reported, not assumed

`PriceAndStock` carries `fetchedAt` and `stale`. This is not bookkeeping — it is what lets the agent distinguish *"the price is R$99"* from *"the price was R$99 when this file was uploaded in March"*. Those are different claims and only one of them is honest for a spreadsheet merchant.

- **FeedAdapter** — re-reads the feed, 60s freshness window. Re-downloading 10k SKUs per customer message is absurd; caching forever quotes dead prices. 60s is the compromise.
- **SpreadsheetAdapter** — `stale: true`, always. There is no live source. `fetchedAt` is when the file was *uploaded*, not when we parsed it.

## Consequences

- **A feed-only merchant still works.** Price comes from re-reading their feed. Not as good as an API, honestly labelled.
- **A spreadsheet merchant works with a caveat.** The agent must qualify prices. That is the honest product for Plan B, and it is why Plan B is Plan B.
- **`getOrderStatus` returns null on feed/spreadsheet sources** rather than throwing. "This source cannot answer that" is a normal answer, not an error.
- **Search is literal in W2.** Semantic retrieval lands in W3. Faking it now with ILIKE would produce a retrieval number that lies — and that number is the one thing W3 must measure honestly.
- **Uploaded files are stored as bytes** in `catalog_uploads`, not parsed into columns. The file *is* the merchant's source of truth; storing its prices in a table would put a price in the index by another name.

## The bug this design caught

The contract suite caught a **R$ 1.299,90 sofa being priced at R$ 1.30** before any of it shipped.

The cause was not the price parser — it was passing a *list* of delimiters to `csv-parse`, which treats every entry as a delimiter simultaneously rather than detecting one. On a semicolon-delimited Brazilian feed, that split the price at its decimal comma.

The failure was **silent**: the file parsed, every row was present, every SKU was there. Only the price was wrong, by a factor of a thousand. It is now pinned by [parsers.test.ts](../../apps/api/tests/catalog/parsers.test.ts) and handled by [delimiter.ts](../../apps/api/src/catalog/parsers/delimiter.ts).

This is the argument for the contract suite existing at all: the bug was in code nobody would have thought to test, and it would have reached a customer as a confident wrong answer.
