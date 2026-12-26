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
| Magic link | `/q/<quoteId>.<HMAC>` — issued on send, no login for the client. Regenerating revokes the old link, and so does re-addressing a sent quote to another client (which also resets its view tracking); archiving disables it. |
| Client portal | Add-on toggles with real-time totals, Accept & Sign (canvas or typed), Request Revision with a comment. |
| Signed certificate | Print / save-as-PDF page rendered from the snapshot stored at signing time, with an integrity check against the recorded hash. |
| Tracking | Draft → Sent → Viewed → Accepted / Revision Requested / Expired; first-view time, view count and what happened to the client's email (delivered, pending, failed, cancelled, or email not set up). The list is paged, 50 quotes at a time. |
| Audit log | Views, signatures, revision requests and edits, with actor and IP. CSV export on Business. |
| Billing | Creem checkout, in-place upgrades and a signed webhook with idempotent event handling. |
| Languages | English by default, Korean with the EN/KO toggle (a cookie). The language of notification emails to the account is set separately under Settings. |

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

How subscriptions are kept consistent:

- **Paid-through date.** A plan is valid through the period Creem states plus seven days; a payment that states no period counts as one month. Billing never stores a paid plan without an end date, and an event whose period is already over grants nothing. (Only a plan an operator sets by hand in the database, with no date, does not expire.)
- **Order of events.** Every subscription has its own clock in `billing_subscriptions`. An event older than the newest one seen for that subscription is ignored, also when a cancellation or expiry is delivered before the payment it follows. A cancellation that still has paid time left gives the customer that time even if its payment event never arrives.
- **One owner.** A subscription belongs to the workspace it was first bound to, for good. A subscription first heard of through an event that names no workspace (for example a cancellation delivered before its checkout) is bound when a later event does name one, and paid time it still has is honoured then.
- **No double billing.** Buying a plan while a subscription is running upgrades that subscription in place. Before a new checkout for a workspace whose subscription is not known to have ended, Creem is asked about that subscription (`GET /v1/subscriptions`): one that is still running is restored instead of selling a second one; one that is overdue, paused or expired — and could therefore still charge — is cancelled first; and nothing is sold while Creem cannot be reached.
- **Two paid checkouts for one workspace.** The newer checkout wins and the other subscription is queued for cancellation (`POST /v1/subscriptions/{id}/cancel`), in whichever order their webhooks arrive. A checkout event that is delivered again later (Creem gives a resent webhook a new id and time) never replaces the current subscription. Before cancelling anything, QuoteSign asks Creem for the state of both: the queued subscription is cancelled only while the one the workspace is on is really running; if that one is not, the workspace is put back on the queued one instead. The webhook itself is acknowledged right away; cancellation runs in the background and again from the daily job, with increasing delays (5 minutes up to 12 hours), until Creem confirms. Money already charged for the replaced subscription is refunded by hand in Creem; the audit log says when that applies.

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

Daily maintenance (email retries, cancelling replaced subscriptions, pruning of rate-limit counters, expired sessions and outbox rows older than 90 days). cron does not read the app's `.env`, and that file is not shell syntax, so a small script lets Node read it the way the app does (quoted values included) and calls the endpoint. Adjust the paths; `npm run cron:daily` does the same by hand:

```cron
15 3 * * * cd /srv/quotesign && /usr/bin/node --env-file=.env scripts/cron-daily.mjs
```

Values still set to their `.env.example` placeholder (`replace-with-…`) are treated as not set: the app logs a warning at startup, signs links with an auto-generated secret, and keeps billing and the cron endpoint disabled until real values are provided.

Back up `.data/` (database and logos).

Schema changes are applied automatically at startup. Migrations (`src/lib/db/schema.ts`) are append-only: a released migration is never edited, each new step is added at the end, and `tests/integration/migrations.test.ts` upgrades a database created by the first release (whose schema is pinned there by its SHA-256). Migrations 2 and 3 were revised once, within hours of being pushed and before any tagged release or deployment; migration 4 repeats their repairs so that a database upgraded in between ends up in the same state.

What the upgrade from the first release does to existing data, on purpose:

- **Emails still waiting to be sent to a client are cancelled, not sent late.** They were written for the recipient, the offer and the link of their time. They stay in the outbox marked cancelled (reason `upgrade`); send the quote again from its page. Emails already sent only lose the stored link.
- **A subscription recorded for two workspaces** stays with the one that is running a paid plan on it (if both are, the one billing reported on last). The other returns to Free, and its audit log says which workspace kept the subscription. Check the startup log for `[quotesign:migrate]` after upgrading.
- **Every plan granted by billing gets an end date** (last billing event plus 38 days); the next renewal moves it forward.
- **Revision comments made before a quote was last edited** are no longer shown on the client page, because the recipient may have changed since. The workspace still sees them.

## Security notes

- Passwords are hashed with scrypt. Session tokens are random; only their SHA-256 is stored. The cookie is `HttpOnly`, `SameSite=Lax`, and `Secure` on HTTPS.
- Every dashboard query is scoped by workspace id; cross-tenant access returns 404.
- Rate limits live in the `rate_limits` table, so they hold across restarts. The client IP is taken from `CF-Connecting-IP` first, then `X-Forwarded-For`. Login, signup, signing and revision requests are limited per IP; signing and revision requests are also limited per quote (charged only for a link that resolves), and emails to a client are limited per quote.
- Signing and revision requests are accepted only from QuoteSign's own pages: `Sec-Fetch-Site` must be `same-origin`, or, for browsers that do not send it, `Origin` must equal the origin of `APP_URL`. Other sites, sibling subdomains, sandboxed pages (`Origin: null`) and requests that state no origin at all are refused, so **`APP_URL` must be the address users actually open**.
- Magic links are HMAC-signed and verified in constant time, and the `quotes` table stores no token. The link is not stored in `email_outbox` either, whatever the email driver: the stored body holds a placeholder, and the link valid at that moment is filled in when the email is delivered. An email that is still waiting is re-checked at delivery and dropped if the quote was archived, deleted, signed, expired, re-addressed or already covered by a newer email; it is updated, not dropped, when only the quote's content or the workspace name changed. Outbox rows are deleted after 90 days. Changing the client's name, company or email on a sent quote issues a new link, revokes the old one and starts view tracking over; revision comments of the earlier recipient stay visible to the workspace only. Client pages are `noindex`, `no-store` and use `Referrer-Policy: same-origin`.
- Signature images and logos are validated structurally, not by their first bytes: PNG chunk checksums, header fields and the inflated pixel data must be consistent (JPEG: quantisation and Huffman tables, exactly one supported frame header, at least one scan with data, and the end marker as the last bytes; indexed PNGs need a valid palette), with size and dimension caps and nothing allowed after the end of the image. The test suite cross-checks the validator against a real decoder. A logo must in addition decode completely in a real decoder (libvips via `sharp`, a runtime dependency), which catches picture data that is cut off or overwritten inside an otherwise well-formed file. JPEG has no checksums, so damage that still happens to decode cannot be told from a picture by anyone. A signature must contain visible ink: an untouched canvas, white or transparent strokes and a stray dot are rejected, and so is any PNG whose transparency is not in the pixels themselves (palette or `tRNS`).
- A paid plan always has an end date (the period Creem last confirmed plus seven days), so a lost cancellation webhook cannot leave a workspace on a paid plan forever. A subscription is bound to one workspace. See *Creem* above.
- The EN/KO toggle is a `GET` and only sets a cookie; it never changes account data.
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
