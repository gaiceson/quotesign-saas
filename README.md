# QuoteSign

Interactive quotes with optional add-ons and one-click e-signature for agencies, dev shops, consultancies and B2B sales teams.

Send one link. The client opens it without an account, ticks the optional add-ons they want, watches the total recalculate, and accepts with a drawn or typed signature. Every acceptance stores the signature, timestamp, IP address and the SHA-256 of the exact document that was signed.

- Production URL: `https://quotesign.aiautodeck.com` (Cloudflare Tunnel → `localhost:3902`)
- Stack: Next.js 16 (App Router) · React 19 · TypeScript · SQLite (`better-sqlite3`) · Node 22
- Languages: English (default), Korean, Japanese and Spanish, switched with the dropdown in every header. Emails are sent in English or Korean

## Features

| Area | What it does |
| --- | --- |
| Quote builder | Line items (name, description, quantity, unit price), tax rate, percent/fixed discount, USD/KRW/EUR, valid-until date, terms. Live total while typing. |
| Optional add-ons | Client-selectable upsells with an optional seller default (Business plan). |
| Magic link | `/q/<quoteId>.<HMAC>` — issued on send, no login for the client. Regenerating revokes the old link, and so does re-addressing a sent quote to another client (which also resets its view tracking); archiving disables it. |
| Client portal | Add-on toggles with real-time totals, Accept & Sign (canvas or typed), Request Revision with a comment. |
| Signed certificate | Print / save-as-PDF page rendered from the snapshot stored at signing time, with an integrity check against the recorded hash. |
| Tracking | Draft → Sent → Viewed → Accepted / Revision Requested / Expired; first-view time, view count and what happened to the client's email (delivered, pending, failed, cancelled, or email not set up). The list is paged, 50 quotes at a time. |
| Activity (audit log) | Views, signatures, revision requests and edits, with actor and IP. CSV export on Business. |
| Guide & support | `/dashboard/guide`, tips for each page behind the “?” button, and a contact dialog. The address is `SUPPORT_EMAIL` in `src/lib/help.ts`. |
| Billing | Creem checkout, in-place upgrades and a signed webhook with idempotent event handling; the plan is always read back from Creem. |
| Languages | English by default; Korean, Japanese or Spanish with the header dropdown (cookie `lang`, backed up in localStorage; URLs do not change). Dictionaries are `locales/{en,ko,ja,es}.json`. A quote’s client language and the notification emails are English or Korean, as stored in the database. |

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
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` (and the same for `MICROSOFT_`, `GITHUB_`, `KAKAO_`) | Social login, see below. Optional; a provider without both values is not offered. |
| `MICROSOFT_TENANT_ID` | `common` (default) or a single tenant. |
| `BILLING_PROVIDER` | `creem`. |
| `CREEM_API_KEY`, `CREEM_WEBHOOK_SECRET` | Creem credentials. Upgrades are offered only when the API key, the webhook secret and two different product ids are all set. |
| `CREEM_PRODUCT_PRO`, `CREEM_PRODUCT_BUSINESS` | Creem product ids for the $49 and $99 plans. |
| `BILLING_PORTAL_URL` | Customer portal link shown on the billing page. |
| `EMAIL_DRIVER` | `log` (stored in `email_outbox` only) or `resend` (needs `RESEND_API_KEY`, `EMAIL_FROM`). |
| `CRON_SECRET` | Bearer token for `POST /api/cron/daily`. |

### Social login

Register an app with each provider you want to offer, with the redirect URI `<APP_URL>/api/auth/oauth/<provider>/callback` (`google`, `microsoft`, `github`, `kakao`), and put its client id and secret in the environment. Kakao: use the REST API key as the id, switch on Kakao Login and its client secret, and enable the consent items *email* and *nickname* (Kakao grants the email item only to approved business apps).

- The first login creates the user and a workspace named after them (rename it under Settings). `ALLOW_SIGNUP=false` applies here too.
- If an account with the same address already exists, the visitor logs in once the usual way and the provider is then connected. Only when both providers have confirmed the address does this happen by itself. Microsoft does not count as confirming: an organisation's administrator can enter any address.
- A provider that shares no email address cannot create an account.

### Creem

1. Create two subscription products (Pro $49/month, Business $99/month) and put their ids in `CREEM_PRODUCT_PRO` / `CREEM_PRODUCT_BUSINESS`.
2. Add a webhook pointing at `https://quotesign.aiautodeck.com/api/webhooks/billing` and copy its signing secret into `CREEM_WEBHOOK_SECRET`.

Checkout sessions carry `metadata[workspace_id]` and `metadata[plan_tier]`. The webhook verifies the `creem-signature` header (HMAC-SHA256 of the raw body) before parsing anything and records every event in `billing_events`, so a delivery that is repeated is processed once.

How a workspace gets its plan:

- **An event is a notice, not the truth.** A webhook only tells QuoteSign that something happened to a subscription. What the subscription is — status, product, paid period, the workspace its checkout named — is then read from Creem (`GET /v1/subscriptions`) and recorded in `billing_subscriptions`. The outcome therefore does not depend on the order events arrive in, on events that are lost, or on old events that are sent again. The API key must be allowed to read subscriptions.
- **One question at a time.** Creem is asked about a subscription, and its answer recorded, before it is asked about the same subscription again — whoever asks (webhook, daily job, purchase, billing page). Answers are numbered in the order of the questions, not by the clock. This relies on QuoteSign running as **one server process** (`npm start`, as described below); the numbering only keeps a second process from recording an older answer over a newer one.
- **The plan is derived, never set by one event.** A workspace runs on whichever of its recorded subscriptions gives the most right now: the higher plan first, then one that keeps renewing, then the one paid for longest. Time that was paid for is not dropped when another subscription is cancelled or a lesser one is bought. When the subscription in use runs out and another is still paid, that one takes over the next time the workspace is used.
- **Paid-through date.** A renewing subscription (also one whose failed payment Creem is retrying) gives its plan through the period Creem states plus seven days; one that is cancelled or ending gives it through exactly that period; one that is paused, expired or states no period gives nothing. A plan granted by billing therefore always has an end date. (Only a plan an operator sets by hand in the database, with no date and no subscription, does not expire.)
- **Whose subscription it is** is decided only by the workspace its checkout wrote on it (`metadata.workspace_id`, on Creem's record or in the signed events about it) — never by who the customer is, since one customer may pay for several workspaces. It stays with the workspace it was first recorded for; only an operator moves it (see below). A subscription to one of the plans that names no existing workspace is kept without an owner, reported in the server log (`[quotesign:billing]`, as an error) and looked up again every day — a cancelled one for as long as it has paid time left. Subscriptions to other products of the same Creem account are ignored.
- **When the records disagree about the owner** — Creem's record names one workspace and a signed event another, or two events name different ones — nothing is guessed. The subscription stays where it is (or without an owner) and is marked as disputed: the server log says so as an error, the audit log of the workspace that has it says that plan changes are on hold, and **nothing more is sold to any workspace involved**. The workspace that has it keeps what the subscription gave it before, and no more — neither a higher plan nor more time — so an unresolved dispute ends with the paid period. A dispute lasts until an operator has decided or Creem's record positively names the owner again (an answer that merely leaves the workspace out settles nothing), and it holds purchases back for as long as Creem says the subscription is paid for, also after it was cancelled. One case is decided by rule rather than held: a subscription that is heard of for the first time goes to the workspace Creem's own record names, even if a notice names another — it is marked as disputed all the same.
- **QuoteSign never cancels, pauses or refunds anything at Creem.** The only change it ever asks for is the upgrade a signed-in owner clicks (`POST /v1/subscriptions/{id}/upgrade`). Cancelling, downgrading and payment details go through the customer portal.
- **Upgrades.** Buying a higher plan while a subscription is running upgrades that subscription in place. That it was asked for is recorded before Creem is called; the new plan is read back from Creem and shown once Creem's record shows it. It counts as confirmed only when Creem shows that plan with paid time on it. Until then the billing page says the upgrade is being confirmed, asks Creem again when it is opened (at most every 30 seconds, however often it is opened), and nothing else is sold to the workspace — whichever of its subscriptions the upgrade was asked for; the daily job asks as well. If Creem still does not show it after an hour, that is written to the audit log and the owner can ask again. Purchases for one workspace are decided one at a time, so two clicks at the same moment are one request to Creem.
- **Nothing is sold on a guess.** Before any purchase — a new checkout or an upgrade, also for a workspace on a running plan — Creem is asked about every subscription of the workspace that is not known to be over, and about every payment notice that names the workspace and is still waiting, however old, including one that is being handled at that very moment. A notice that arrives while that is going on is looked at as well before anything is decided. (More than 25 open subscriptions for one workspace are not checked in one go: the purchase is refused and it is a case for the operator.) A subscription that is running after all is restored instead of selling a second one. A checkout that was opened is handed out again for ten minutes instead of opening another one for the same workspace, plan and product, so two clicks, or two tabs, lead to the same checkout; and when a payment arrives while Creem is opening a checkout, the customer is not sent there. (Checkout links are kept in `billing_checkouts` and removed by the daily job once they are no longer handed out. Use separate databases for Creem test mode and live mode.) One that is overdue, paused or expired but not cancelled — and could start charging again — blocks the purchase with a pointer to the customer portal, also when it is not the one an upgrade would change. One that cannot be settled (Creem does not know it, or it is on a product that is not configured) blocks it too, with a pointer to support: "not known to Creem" is never taken to mean "over". Nothing is sold while Creem cannot be reached.
- **Two subscriptions after all** (two checkouts completed side by side): both are recorded, the workspace runs on the better one, and the owner is told — a notice on the billing page, an audit log entry and a `[quotesign:billing]` line in the server log name every renewing subscription beyond the one the workspace needs. The owner cancels what they do not want in the portal; a refund is made by hand in Creem.
- **Events that cannot be acted on yet** — Creem unreachable, the subscription not (yet) known to its API, a purchase on a product id that is not configured — are written down before Creem is asked, kept as `pending`, and answered with 503 so that Creem sends them again. The daily job asks again for 30 days, least recently tried first (after that the notice still blocks purchases until an operator closes it), as it does for subscriptions whose paid time is about to run out (a renewal whose webhook was lost still extends the plan), for upgrades not yet confirmed and for subscriptions without an owner.

#### When a payment stays unsettled

A customer whose purchase is refused with "contact support" (the billing page always shows the address) has something on record that QuoteSign will not decide by itself. `npm run billing:resolve` lists all of it: subscriptions Creem does not know or that are on a product that is not configured (`unresolved=missing` / `product`), subscriptions attributed to two workspaces (`unresolved=owner`), subscriptions without an owner, and payment notices still waiting (rows in `billing_events` with outcome `pending`, with or without a row in `billing_subscriptions`). Look the subscription up in the Creem dashboard, then record what you found:

```bash
npm run billing:resolve -- sub_123 over "deleted test subscription"        # it is over, or none of QuoteSign's
npm run billing:resolve -- sub_123 owner <workspace id> "confirmed by customer, ticket 12"
```

`over` marks the subscription as cancelled (time already recorded as paid stays), closes the notices waiting for it and ends every hold it caused, also for other workspaces that old notices name; the daily job then leaves it alone. `owner` gives it to that workspace for good — also when nothing but a waiting notice is on record yet — and a workspace that loses its only subscription this way returns to Free. From then on only that workspace is held back by notices about the subscription, whatever workspace they name. After `owner`, the daily job (and any purchase) asks Creem what the subscription is now, because less than Creem says may have been recorded while it was disputed; until that has worked the subscription stays on the list and nothing is sold to its workspace. (If the subscription is cancelled and on a product id that is not configured, that cannot work: correct the configuration, or close it with `over`.)

Both change nothing at Creem and can be run while the server is up: a decision takes its place in the order of Creem's answers, so an answer that was asked for before it does not undo it. What Creem says when it is asked afterwards is recorded as usual, with one limit: a subscription closed as over stays with whoever had it and gives no more than it did — no higher plan, no more time, and nothing at all if it was never on record — for as long as Creem shows it cancelled. It is open again only if a later notice shows it running. `over` can also follow `owner`: it ends everything that was still waiting for the subscription. The reason you give is kept in the table `billing_resolutions` and shown by `npm run billing:resolve -- sub_123`; it is never shown to customers, so it may name people. The audit log of every workspace involved only says what support decided.

The list also names any workspace with more than 25 open subscriptions (its purchases are refused because that is more than is checked in one go), with the subscriptions concerned: close the ones that are over in Creem until the rest fits. A wrong product id is not a case for this tool: correct `CREEM_PRODUCT_PRO` / `CREEM_PRODUCT_BUSINESS` and the daily job settles it. Watch the server log for `[quotesign:billing]` errors and the daily job's `billing` result.

**Before taking payments**, run through this once with Creem test-mode keys; none of it could be verified here: a checkout (the subscription must carry `metadata.workspace_id`, and `GET /v1/subscriptions?subscription_id=…` must return it right after `checkout.completed`), an in-place upgrade (the product on the subscription changes at once), a cancellation at period end and an immediate one (status values `scheduled_cancel` / `canceled`), a failed renewal (`past_due`), a webhook that is answered with 503 (it must be delivered again), two upgrade requests in a row (the second must not charge again), two checkouts with the same `request_id` (`<workspace>:<plan>`; whether Creem reuses the session), whether a subscription lookup ever leaves out `metadata` or the period end, and what the customer portal lets a customer do. Payloads and status values were taken from Creem's published documentation.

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

Daily maintenance (email retries, billing follow-up — see *Creem* above —, pruning of rate-limit counters, expired sessions and outbox rows older than 90 days). cron does not read the app's `.env`, and that file is not shell syntax, so a small script lets Node read it the way the app does (quoted values included) and calls the endpoint. Adjust the paths; `npm run cron:daily` does the same by hand:

```cron
15 3 * * * cd /srv/quotesign && /usr/bin/node --env-file=.env scripts/cron-daily.mjs
```

Values still set to their `.env.example` placeholder (`replace-with-…`) are treated as not set: the app logs a warning at startup, signs links with an auto-generated secret, and keeps billing and the cron endpoint disabled until real values are provided.

Back up `.data/` (database and logos).

Schema changes are applied automatically at startup. Migrations (`src/lib/db/schema.ts`) are append-only since migration 5: a released migration is not edited, each new step is added at the end (migrations 6 to 10 were), and `tests/integration/migrations.test.ts` upgrades a database created by the first release (whose schema is pinned there by its SHA-256).

That rule was broken before any deployment existed: migrations 2 and 3 were revised in place during review, migration 2 three times. The supported upgrade paths are a new database and a database of the first release. **A database that ran one of the intermediate commits** (between the first release and this version) is brought to the current schema, but workspace-to-subscription assignments that an intermediate form of migration 2 removed are not restored; restore such a database from a backup taken before that upgrade, or check `billing_subscriptions` against Creem by hand.

What the upgrade from the first release does to existing data, on purpose:

- **Emails still waiting to be sent to a client are cancelled, not sent late.** They were written for the recipient, the offer and the link of their time. They stay in the outbox marked cancelled (reason `upgrade`). For a quote that is still open, send it again from its page. A signed-copy email that was cancelled this way cannot be sent again from the app: open the certificate from the quote's page and share it yourself.
- **A quote that was edited after it was sent gets a new link**, and the old one stops working. The first release kept the link when the recipient was changed, so the old link may be in the wrong hands; a quote whose content alone was edited cannot be told apart and gets a new link too. View tracking starts over, the quote is back at *Sent*, and its audit log says so. **Send these quotes again** — the startup log (`[quotesign:migrate]`) says how many there are.
- **A signed quote that was edited after it was sent gets a new link as well**, for the same reason: whoever held the link before the client was changed could open the signed copy. The signature, the signed document and its hash are untouched; share the certificate again from the quote's page.
- **A subscription recorded for two workspaces** stays with the one that is running a paid plan on it that has not run out (if both are, the one billing reported on last). The other returns to Free, and its audit log says which workspace kept the subscription. If Creem's record names the workspace that lost it, the subscription shows up as disputed at its next renewal; confirm the owner with `npm run billing:resolve`.
- **Every plan granted by billing gets an end date** (last billing event plus 38 days); the next billing event, or the daily job shortly before that date, replaces it with what Creem states.
- Known limits of that ranking and of the link replacement, accepted because no database of the first release holds customer data: a workspace whose paid plan has no end date on record outranks one that is cancelled with paid time left, even when its last billing event is long ago; and a request for changes that a client made after the seller's last edit is closed together with the earlier ones when the link is replaced (the seller still sees the comment). Check both by hand if you ever upgrade such a database.
- **Revision comments made before a quote was last edited** are no longer shown on the client page, because the recipient may have changed since, and such a quote no longer counts as waiting for a revision. The workspace still sees the comments.

## Security notes

- Passwords are hashed with scrypt. Session tokens are random; only their SHA-256 is stored. The cookie is `HttpOnly`, `SameSite=Lax`, and `Secure` on HTTPS.
- Social login uses the authorization-code flow with PKCE and a random state bound to the browser by an `HttpOnly` cookie (`__Host-` on HTTPS). Provider tokens are used once to read the profile and are not stored. Users are recognised by the provider's user id, never by address alone.
- Every dashboard query is scoped by workspace id; cross-tenant access returns 404.
- Rate limits live in the `rate_limits` table, so they hold across restarts. The client IP is taken from `CF-Connecting-IP` first, then `X-Forwarded-For`. Login, signup, social login, signing and revision requests are limited per IP; signing and revision requests are also limited per quote (charged only for a link that resolves), and emails to a client are limited per quote.
- Signing and revision requests are accepted only from QuoteSign's own pages: `Sec-Fetch-Site` must be `same-origin`, or, for browsers that do not send it, `Origin` must equal the origin of `APP_URL`. Other sites, sibling subdomains, sandboxed pages (`Origin: null`) and requests that state no origin at all are refused, so **`APP_URL` must be the address users actually open**.
- Magic links are HMAC-signed and verified in constant time, and the `quotes` table stores no token. The link is not stored in `email_outbox` either, whatever the email driver: the stored body holds a placeholder, and the link valid at that moment is filled in when the email is delivered. An email that is still waiting is re-checked at delivery and dropped if the quote was archived, deleted, signed, expired, re-addressed or already covered by a newer email; it is updated, not dropped, when only the quote's content or the workspace name changed. Outbox rows are deleted after 90 days. Changing the client's name, company or email on a sent quote issues a new link, revokes the old one and starts view tracking over; revision comments of the earlier recipient stay visible to the workspace only. Client pages are `noindex`, `no-store` and use `Referrer-Policy: same-origin`.
- Signature images and logos are validated structurally, not by their first bytes: PNG chunk checksums, header fields and the inflated pixel data must be consistent (JPEG: quantisation and Huffman tables, exactly one supported frame header, at least one scan with data, and the end marker as the last bytes; indexed PNGs need a valid palette), with size and dimension caps and nothing allowed after the end of the image. The test suite cross-checks the validator against a real decoder. A logo must in addition decode completely in a real decoder (libvips via `sharp`, a runtime dependency), which catches picture data that is cut off or overwritten inside an otherwise well-formed file. JPEG has no checksums, so damage that still happens to decode cannot be told from a picture by anyone. A signature must contain visible ink: an untouched canvas, white or transparent strokes and a stray dot are rejected, and so is any PNG whose transparency is not in the pixels themselves (palette or `tRNS`).
- A plan granted by billing always has an end date taken from Creem, so a lost cancellation webhook cannot leave a workspace on a paid plan forever. A webhook, even a correctly signed one that is replayed, cannot grant more than Creem itself reports for that subscription. A subscription is bound to one workspace, the one its checkout named; the customer's identity is never used to pick one. See *Creem* above.
- The language dropdown (and `GET /api/lang`) only sets a cookie; it never changes account data.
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
