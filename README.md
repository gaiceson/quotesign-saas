# QuoteSign

Interactive quotes with optional add-ons and one-click e-signature for agencies, dev shops, consultancies and B2B sales teams.

Send one link. The client opens it without an account, ticks the optional add-ons they want, watches the total recalculate, and accepts with a drawn or typed signature. Every acceptance stores the signature, timestamp, IP address and the SHA-256 of the exact document that was signed.

- Production URL: `https://quotesign.aiautodeck.com` (Cloudflare Tunnel → `localhost:3902`)
- Stack: Next.js 16 (App Router) · React 19 · TypeScript · SQLite (`better-sqlite3`) · Node 22
- Languages: English (default) and Korean, switched with the EN/KO toggle — UI, errors, emails and legal pages

## Features

| Area | What it does |
| --- | --- |
| Quote builder | Line items (name, description, quantity, unit price), tax rate, percent/fixed discount, USD/KRW/EUR, valid-until date, terms. Live total while typing. |
| Optional add-ons | Client-selectable upsells with an optional seller default (Business plan). |
| Magic link | `/q/<quoteId>.<HMAC>` — issued on send, no login for the client. Regenerating revokes the old link; archiving disables it. |
| Client portal | Add-on toggles with real-time totals, Accept & Sign (canvas or typed), Request Revision with a comment. |
| Signed certificate | Print / save-as-PDF page rendered from the snapshot stored at signing time, with an integrity check against the recorded hash. |
| Tracking | Draft → Sent → Viewed → Accepted / Revision Requested / Expired; first-view time and view count. |
| Audit log | Views, signatures, revision requests and edits, with actor and IP. CSV export on Business. |
| Billing | Creem checkout, in-place upgrades and a signed webhook with idempotent event handling. |

### Plans

| | Free | Pro — $49/mo | Business — $99/mo |
| --- | --- | --- | --- |
| Active quotes | 3 | 50 | Unlimited |
| E-signature, tracking, audit log | ✓ | ✓ | ✓ |
| Custom logo & brand colour | — | ✓ | ✓ |
| CSV export of quotes | — | ✓ | ✓ |
| Optional add-ons | — | — | ✓ |
| Audit log export | — | — | ✓ |

An *active* quote is one that is neither archived nor accepted (drafts and expired quotes count).

## Getting started

```bash
npm install
cp .env.example .env        # then edit the values
npm run db:migrate
SEED_EMAIL=you@example.com SEED_PASSWORD='a-strong-password' npm run db:seed   # first owner account
npm run dev                 # http://localhost:3902
```

Add `SEED_DEMO=1` to `db:seed` to also create and send a sample quote. `db:seed` works even when `ALLOW_SIGNUP=false`.

## Configuration

All settings are environment variables; see [.env.example](.env.example).

| Variable | Purpose |
| --- | --- |
| `APP_URL` | Public origin, e.g. `https://quotesign.aiautodeck.com`. Used in links and emails. |
| `APP_SECRET` | 32+ random characters; signs the client magic links. |
| `PORT` | Local port (3902). |
| `DATABASE_URL` | SQLite file, e.g. `file:./.data/quotesign.db`. |
| `UPLOAD_DIR` | Directory for brand logos. |
| `ALLOW_SIGNUP` | `false` closes public registration. |
| `BILLING_PROVIDER` | `creem`. |
| `CREEM_API_KEY`, `CREEM_WEBHOOK_SECRET` | Creem credentials. Upgrades are offered only when the API key, the webhook secret and two different product ids are all set. |
| `CREEM_PRODUCT_PRO`, `CREEM_PRODUCT_BUSINESS` | Creem product ids for the $49 and $99 plans. |
| `BILLING_PORTAL_URL` | Customer portal link shown on the billing page. |
| `EMAIL_DRIVER` | `log` (stored in `email_outbox` only) or `resend` (needs `RESEND_API_KEY`, `EMAIL_FROM`). |
| `CRON_SECRET` | Bearer token for `POST /api/cron/daily`. |

### Creem

1. Create two subscription products (Pro $49/month, Business $99/month) and put their ids in `CREEM_PRODUCT_PRO` / `CREEM_PRODUCT_BUSINESS`.
2. Add a webhook pointing at `https://quotesign.aiautodeck.com/api/webhooks/billing` and copy its signing secret into `CREEM_WEBHOOK_SECRET`.

Checkout sessions carry `metadata[workspace_id]` and `metadata[plan_tier]`. The webhook verifies the `creem-signature` header (HMAC-SHA256 of the raw body) before parsing anything, maps the product id to a plan, and records every event in `billing_events` so retries are processed once.

## Deployment (Hostinger VPS + Cloudflare Tunnel)

```bash
# Ubuntu, Node 22
git clone https://github.com/gaiceson/quotesign-saas.git && cd quotesign-saas
npm ci
cp .env.example .env && nano .env
npm run build
npm run db:migrate
npm start                    # listens on 127.0.0.1:3902 only; run it under systemd or pm2
```

`npm start` binds to the loopback interface on purpose: the app trusts `CF-Connecting-IP`, so it must only be reachable through the tunnel.

Cloudflare Tunnel ingress:

```yaml
ingress:
  - hostname: quotesign.aiautodeck.com
    service: http://localhost:3902
  - service: http_status:404
```

Daily maintenance (email retries, pruning of rate-limit counters, expired sessions and outbox rows older than 90 days). cron does not read the app's `.env`, so the entry loads it first (adjust the path):

```cron
15 3 * * * cd /srv/quotesign && set -a && . ./.env && set +a && curl -fsS -X POST -H "Authorization: Bearer $CRON_SECRET" http://127.0.0.1:3902/api/cron/daily
```

Values still set to their `.env.example` placeholder (`replace-with-…`) are treated as not set: the app logs a warning at startup, signs links with an auto-generated secret, and keeps billing and the cron endpoint disabled until real values are provided.

Back up `.data/` (database and logos).

## Security notes

- Passwords are hashed with scrypt. Session tokens are random; only their SHA-256 is stored. The cookie is `HttpOnly`, `SameSite=Lax`, and `Secure` on HTTPS.
- Every dashboard query is scoped by workspace id; cross-tenant access returns 404.
- Rate limits live in the `rate_limits` table, so they hold across restarts. The client IP is taken from `CF-Connecting-IP` first, then `X-Forwarded-For`. Login, signup, signing and revision requests are limited per IP; signing and revision requests are also limited per quote (charged only for a link that resolves), and emails to a client are limited per quote.
- Signing and revision requests posted from another site are refused (`Sec-Fetch-Site`, with an `Origin` fallback).
- Magic links are HMAC-signed and verified in constant time, and the `quotes` table stores no token. The link does appear in the email sent to the client: its copy in `email_outbox` has the link removed once the email is delivered or cancelled, and rows are deleted after 90 days. With `EMAIL_DRIVER=log` nothing is delivered, so those rows keep the link until they are pruned. Changing the client's name, company or email on a sent quote issues a new link and revokes the old one. Client pages are `noindex`, `no-referrer` and `no-store`.
- Signature images and logos are validated structurally, not by their first bytes: PNG chunk checksums, header fields and the inflated pixel data must be consistent (JPEG: segment chain through the frame header to the end marker), with size and dimension caps. An untouched signature canvas is rejected.
- A paid plan is valid through the period Creem last confirmed plus seven days, so a lost cancellation webhook cannot leave a workspace on a paid plan forever. A subscription is bound to one workspace.
- Money is stored as integer minor units; quantities in thousandths; rates in basis points. Totals are computed by the same pure module on server and client, and the server never trusts client totals.
- A quote can be accepted once. Editing a quote — or renaming the workspace that issued it — bumps its revision, and a signing or revision form from an older revision is rejected.
- The signed certificate stays available to the seller from the dashboard after the quote is archived (archiving disables the client link).

## Tests

```bash
npm run typecheck
npm run lint
npm test                     # unit + integration (Vitest, in-memory SQLite)
npm run build
npx playwright install chromium
npx playwright test          # E2E against the production build on port 3912
```

CI (`.github/workflows/ci.yml`) runs all of the above on every push and pull request.

## Legal

`/terms`, `/privacy` and `/refund` are public and linked from the footer and the billing page.

해인링크 (HAEIN LINK) · 대표자 손동현 (Donghyun Son) · 사업자등록번호 253-46-00451 · 서울특별시 구로구 가마산로 280, 14층 1404호 (08302) · gaiceson@gmail.com
