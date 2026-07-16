# Deployment

**Live:** https://youshops.cloud

The platform runs on the Hostinger VPS (`srv1832064.hstgr.cloud`, `179.197.76.167`), which is the same host the domain's A record points to. Everything is Docker Compose; there is nothing installed on the host except Docker, Node (for local tooling), and `psql`.

---

## Topology

```
internet ──► :80/:443  Caddy ──► api:3000 ──► postgres:5432
                 │                     └────► redis:6379
                 └── /            static placeholder (public/index.html)
                     /health      → api
                     /api         → 301 /api/
                     /api/*       → api (prefix stripped)
```

## Hostnames

| Hostname | Serves | Status |
|---|---|---|
| `api.youshops.cloud` | The API, no path prefix | **Live.** WhatsApp webhooks point here from W7 — Meta validates a fixed URL, so this address must not move |
| `app.youshops.cloud` | Merchant dashboard | Live, serving the placeholder until the frontend exists (W5) |
| `widget.youshops.cloud` | Embeddable chat widget | Live, placeholder until W3 |
| `youshops.cloud`, `www` | Marketing root + legacy `/api/*` | Live. The `/api` path still works and is kept deliberately |

Every hostname holds its own Let's Encrypt certificate, issued automatically. **A hostname
absent from `caddy/Caddyfile` fails the TLS handshake outright** — Caddy has no
certificate to present. That is the symptom of a DNS record existing before the config
knows about it, and it looks like a broken domain rather than a missing config line.

`widget.youshops.cloud` deliberately omits `X-Frame-Options: DENY`. The widget's entire
purpose is to be embedded in a merchant's page, and DENY would block exactly that. Real
framing rules get decided in W3.

Two Caddy traps this layout already hit, both fixed, both worth knowing before editing
`caddy/Caddyfile`:

- **The config is mounted as a directory** (`./caddy:/etc/caddy`), not as a single file.
  A single-file bind mount pins to the file's inode, so any editor that writes
  atomically leaves the container reading the old content indefinitely — and
  `caddy reload` will happily reload that stale file and report success. Symptom: a
  config change that visibly has no effect.
- **`handle` blocks are mutually exclusive and order-sensitive**, and a bare top-level
  `redir` is ordered *after* `handle`. The exact-match `handle /api` must therefore come
  before the catch-all, or the catch-all serves the landing page for `/api` and the
  redirect never runs.
- **`redir /api/ permanent` is a trap**: a leading-slash first argument parses as a path
  *matcher*, not the destination, and the result is a silent empty `200`. Use
  `redir * /api/ permanent`.

Caddy is the only container with published ports. Postgres, Redis, and the API are reachable **only** on the compose network — verified: connecting to the public IP on 5432, 6379, and 3000 is refused.

`docker-compose.prod.yml` uses `ports: !override []` to strip the dev host bindings from Postgres and Redis. That override is load-bearing: the dev compose binds them to `127.0.0.1` for local work, and production removes them entirely. An internet-reachable database on a multi-tenant product leaks every merchant at once, not one.

## Commands

```bash
# Deploy / redeploy
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build

# Status, logs
docker compose -f docker-compose.yml -f docker-compose.prod.yml ps
docker compose -f docker-compose.yml -f docker-compose.prod.yml logs -f api caddy

# Stop
docker compose -f docker-compose.yml -f docker-compose.prod.yml down
```

Migrations run as a one-shot `migrate` service that must exit successfully before `api` starts (`condition: service_completed_successfully`). The app therefore never serves against an unmigrated schema. Re-running is idempotent — verified against a populated database.

## TLS

Caddy obtains and renews Let's Encrypt certificates automatically. No cron, no certbot, no manual renewal.

- Certificate: `CN=youshops.cloud`, SAN includes `www.youshops.cloud`. TLS 1.3. HTTP/3 advertised.
- Port **80 must stay open** — it carries the ACME HTTP-01 challenge and the 308 redirect to HTTPS. Closing it breaks renewal silently, three months later.
- Certificates live in the `caddy_data` volume. **Do not delete that volume casually**: losing it forces re-issuance and burns Let's Encrypt rate limit (5 duplicate certs per week). Verified that a full `down`/`up` reuses the stored cert rather than requesting a new one.
- `ACME_EMAIL` in `.env` receives expiry warnings. It is currently `admin@youshops.cloud`, which **is not a real mailbox** — see Open items.

## Boot survival

- `docker` and `containerd` are `systemctl enabled`.
- Every long-lived service is `restart: unless-stopped`.
- Verified by a full `down` → `up` cycle: the site returned on its own, data persisted, session cookies stayed valid, cert was reused.

## Environment

Secrets live in `/opt/fabio_marketplace_bot/.env` on the VPS, which is gitignored and never committed. Generated with `openssl rand`. `.env.example` documents the shape.

The API validates its environment at boot and refuses to start if anything is missing or malformed — a missing secret should be discovered by the deploy, not by a customer.

---

## Open items

### Orphaned organizations when a user is deleted ⚠️

Deleting a user cascades their memberships but leaves the organization behind with **no
members at all** — unreachable, unadministrable, and invisible to everyone. Found while
cleaning up verification accounts: removing 3 users left 3 orgs nobody could ever access.

Not urgent (there is no user-deletion flow yet), but it must be decided before W5 ships
account management. Options: block deleting the last owner, transfer ownership, or
cascade the organization when its last owner goes. Silently orphaning is the one option
that is definitely wrong.

### Signup is open to the internet

Anyone who finds the domain can create an account and an organization. That is correct for a subscription SaaS eventually, but this is a pre-pilot system with no billing and no abuse controls. Options: leave it (nobody knows the domain), gate it behind an invite code, or basic-auth the whole site until W8. **Worth a decision before the domain is shared with anyone.**

### Email records

`MX` currently points at `youshops.cloud` itself with no mail server behind it, so mail to `@youshops.cloud` goes nowhere. Transactional email (W5 onboarding: verification, password reset) needs a provider plus SPF/DKIM. Until then, `ACME_EMAIL` is a dead address — if certificate renewal ever breaks, nobody gets the warning.

### Backups

**There are none.** Postgres data lives in the `pgdata` Docker volume. Right now it holds nothing that matters, so this is not yet urgent — but it becomes urgent the moment the pilot merchant's real conversations start flowing in W8, because event data cannot be reconstructed. Decide before then, not after.
