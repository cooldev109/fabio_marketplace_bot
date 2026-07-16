# ADR 001 — Tenant isolation via PostgreSQL Row-Level Security

**Status:** Accepted (W1)
**Invariant:** [CLAUDE.md](../../CLAUDE.md) #4 — tenant isolation enforced in every query, from the first migration.

## Context

Multi-tenant SaaS. One isolation failure exposes **every** merchant's catalog, customers, and conversations — not one merchant's. The blast radius is the whole business, which makes this the highest-consequence decision in the codebase.

Two mechanisms were considered.

### Option A — Enforced query layer (application-level scoping)

Every query goes through a repository that appends `WHERE tenant_id = ?`.

- **For:** simple, no database role management, works with any pooling strategy, easy to reason about.
- **Against:** a single forgotten `.where()` leaks data silently and returns a *plausible* result — no error, no alarm. Correctness depends on every developer remembering, forever, on every query, including a rushed fix at week 7. Code review is the only backstop, and reviewers miss things.

### Option B — PostgreSQL Row-Level Security

Policies live in the database. The application connects as a role that **cannot** bypass them.

- **For:** a forgotten `WHERE` returns **zero rows instead of another tenant's rows**. The failure mode inverts from silent leak to visible bug. Enforcement is in one place, not in every query, and it holds for raw SQL, migrations, ad-hoc scripts, and any future ORM.
- **Against:** requires a non-superuser role, a per-transaction context set, and discipline about connection pooling (a pooled connection carrying a stale tenant context would be a leak of exactly the kind we're preventing).

## Decision

**Row-Level Security, with a transaction-scoped tenant context.**

The deciding argument is the failure mode. Option A fails silently and plausibly; Option B fails loudly and safely. For a defect class whose blast radius is every customer, choose the mechanism that fails safe when a human forgets — because a human will forget.

The application query layer *also* scopes by tenant. That is belt and braces, not redundancy: the query layer makes results correct, RLS makes leaks impossible.

## Two planes

RLS is applied to the **data plane** only. This is a deliberate boundary, not an oversight.

| Plane | Tables | Isolation |
|---|---|---|
| **Control** | `users`, `sessions`, `organizations`, `memberships`, `plans` | Application-layer membership check |
| **Data** | `conversations`, `messages`, `agent_actions`, `recommendations`, `outcomes`, and every catalog/knowledge table from W2 onward | **RLS, always** |

Why the control plane is excluded: its queries are inherently cross-organization. *"Which organizations do I belong to?"* cannot be answered from inside a single organization's context — the question spans them by definition. Forcing RLS there would mean either a privileged bypass path (which becomes the leak) or a policy that reads membership per row (recursive, and slow).

Why that's an acceptable line: the blast radii differ by orders of magnitude. A data-plane leak exposes a merchant's catalog, customers, and conversations. A control-plane bug exposes an organization's *name*. The control plane is also small, stable, and touched by few queries — all of which go through one `requireMembership` check that is directly tested.

The organization is the tenant. A separate `tenants` table above `organizations` would add a layer nothing currently needs.

## Implementation

1. Every data-plane table has `organization_id uuid not null references organizations(id)`.
2. Each has `ENABLE ROW LEVEL SECURITY` **and** `FORCE ROW LEVEL SECURITY` (FORCE matters — without it a table owner silently bypasses policies, and ownership changes are easy to make by accident).
3. Policy carries both `USING` (read) and `WITH CHECK` (write). Omitting `WITH CHECK` would let a tenant insert rows tagged with another tenant's id — a write leak instead of a read leak.
4. The app connects as role `app` — **not** the owner, **not** superuser, **no** BYPASSRLS. This is the load-bearing part: policies are advisory against a superuser.
5. Context is set with `SET LOCAL app.organization_id` **inside a transaction**. `SET LOCAL` reverts at `COMMIT`, so it cannot leak onto a pooled connection and serve the next request another tenant's context. `SET` (without LOCAL) would do exactly that. This is the subtle failure mode RLS-with-pooling is known for, and it is why the helper owns the transaction rather than trusting callers.
6. All data-plane access goes through `withTenant(orgId, fn)` ([apps/api/src/db/tenant.ts](../../apps/api/src/db/tenant.ts)), which owns both the transaction and the context set. There is no other supported path.
7. `current_setting('app.organization_id', true)` returns NULL when unset, so a data-plane query outside `withTenant` matches **no rows** — fails closed, not open.

## Consequences

- Migrations and admin tasks run as the owner/superuser role, which bypasses RLS by design. That access is deliberately not available to request-handling code.
- Cross-tenant platform operations (admin dashboards, aggregate billing) need an explicit, separately-audited path. There isn't one yet, and adding one should be a conscious decision with its own review — not something that quietly appears.
- Every new tenant-scoped table **must** ship with its policy in the same migration. The test in `tests/isolation.test.ts` enumerates tables and fails if any tenant-scoped table lacks RLS, so this is enforced mechanically rather than remembered.
