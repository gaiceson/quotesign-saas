import type { Db } from '../db';
import { CLIENT_LINK_PLACEHOLDER, CLIENT_LINK_RE } from '../db/schema';
import { isPastDate, todayIso } from '../dates';
import { getAppUrl, secretEnv } from '../env';
import { getSecret, signQuoteToken } from '../tokens';
import type { StoredLocale } from '../types';
import { renderEmail, type EmailTemplate, type EmailVars } from './templates';

type Env = Record<string, string | undefined>;

export const MAX_EMAIL_ATTEMPTS = 5;
/**
 * Claim lease. A "queued" row whose last attempt started longer ago than this was
 * stranded by a restart mid-delivery and may be claimed again by the retry job.
 * Must stay well above the delivery timeout.
 */
const STRANDED_AFTER_MS = 2 * 60 * 1000;
const RETRY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Stands in for the client's magic link in a stored email. The link is a
 * credential, so it is never written to the outbox: it is computed from the
 * quote at the moment of delivery, which also means a regenerated link is
 * picked up by emails that were still waiting.
 */
export const CLIENT_LINK = CLIENT_LINK_PLACEHOLDER;

/** True when emails are really delivered (Resend); otherwise they are only recorded in the outbox. */
export function emailDeliveryEnabled(env: Env = process.env): boolean {
  return driver(env) === 'resend';
}

function driver(env: Env): 'resend' | 'log' {
  return (env.EMAIL_DRIVER ?? 'log').trim().toLowerCase() === 'resend' && secretEnv('RESEND_API_KEY', env) && env.EMAIL_FROM ? 'resend' : 'log';
}

/** Outbox rows older than this are deleted by the daily job. */
const RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

const COLUMNS = 'id, to_email, template, subject, body, quote_id, recipient_gen, attempts';

interface OutboxRow {
  id: number;
  to_email: string;
  template: string;
  subject: string;
  body: string;
  quote_id: string | null;
  recipient_gen: number | null;
  /** Attempt number this worker holds the claim for. */
  attempts: number;
}

/** Removes client magic links from text (bodies written before links were kept out of the outbox). */
export function scrubLinks(body: string): string {
  return body.replace(CLIENT_LINK_RE, '/q/[link removed]');
}

/**
 * Takes the first attempt of a freshly queued row. Fails when the row does not
 * exist (its transaction rolled back) or was already picked up.
 */
function claimNew(db: Db, id: number, now: number): OutboxRow | null {
  return (db.prepare(`UPDATE email_outbox SET attempts = 1, attempted_at = ? WHERE id = ? AND status = 'queued' AND attempts = 0 RETURNING ${COLUMNS}`).get(now, id) as OutboxRow | undefined) ?? null;
}

/**
 * Atomically takes a retryable row for one attempt. Returns null when another
 * worker holds it, it was already sent, or it is exhausted.
 */
function claimRetry(db: Db, id: number, now: number): OutboxRow | null {
  return (
    (db
      .prepare(
        `UPDATE email_outbox SET status = 'queued', attempts = attempts + 1, attempted_at = ?
         WHERE id = ? AND attempts < ? AND (status = 'failed' OR (status = 'queued' AND COALESCE(attempted_at, created_at) < ?))
         RETURNING ${COLUMNS}`,
      )
      .get(now, id, MAX_EMAIL_ATTEMPTS, now - STRANDED_AFTER_MS) as OutboxRow | undefined) ?? null
  );
}

/** Emails addressed to the client of a quote; the others go to the workspace's own members. */
/** Why an email was not sent after all. Stored in `email_outbox.error`; shown translated on the quote page. */
export type EmailCancelReason = 'quote_deleted' | 'quote_archived' | 'recipient_changed' | 'not_awaiting_signature' | 'quote_expired' | 'replaced' | 'not_signed' | 'upgrade';

const CLIENT_TEMPLATES: ReadonlySet<string> = new Set<EmailTemplate>(['quote_sent', 'quote_signed_copy']);

/**
 * Decides, at the moment of delivery, whether an email about a quote should
 * still go out, and with which link. An email is dropped when it no longer
 * matches the quote: the quote is gone or archived, it was re-addressed to
 * somebody else, the invitation can no longer be acted on (signed, expired,
 * awaiting the seller after a revision request) or a newer invitation exists.
 */
function prepare(db: Db, row: OutboxRow, env: Env, now: number): { text: string } | { cancel: EmailCancelReason } {
  if (!row.quote_id) return { text: row.body };
  const quote = db.prepare('SELECT id, status, token_version, recipient_gen, client_email, valid_until, archived_at FROM quotes WHERE id = ?').get(row.quote_id) as
    | { id: string; status: string; token_version: number; recipient_gen: number; client_email: string; valid_until: string | null; archived_at: number | null }
    | undefined;
  if (!quote) return { cancel: 'quote_deleted' };
  if (quote.archived_at !== null) return { cancel: 'quote_archived' };
  if (CLIENT_TEMPLATES.has(row.template) && (quote.recipient_gen !== row.recipient_gen || quote.client_email.toLowerCase() !== row.to_email.toLowerCase())) {
    return { cancel: 'recipient_changed' };
  }
  if (row.template === 'quote_sent') {
    if (quote.status !== 'sent' && quote.status !== 'viewed') return { cancel: 'not_awaiting_signature' };
    if (isPastDate(quote.valid_until, todayIso(now))) return { cancel: 'quote_expired' };
    const newer = db.prepare(`SELECT 1 FROM email_outbox WHERE quote_id = ? AND template = 'quote_sent' AND id > ? AND status <> 'canceled' LIMIT 1`).get(quote.id, row.id);
    if (newer) return { cancel: 'replaced' };
  }
  if (row.template === 'quote_signed_copy' && quote.status !== 'accepted') return { cancel: 'not_signed' };
  const link = `${getAppUrl(env)}/q/${signQuoteToken(getSecret(db, env), quote.id, quote.token_version)}`;
  return { text: row.body.split(CLIENT_LINK).join(link) };
}

type Delivery = 'sent' | 'failed' | 'canceled';

/**
 * One delivery attempt for a row the caller has claimed. The outcome is persisted only
 * while that claim is still current, so a worker that outlived its lease can never
 * overwrite a later attempt's result. Never throws.
 */
async function deliver(db: Db, row: OutboxRow, env: Env, fetchImpl: typeof fetch, now: number = Date.now()): Promise<Delivery> {
  const mine = `id = ? AND status = 'queued' AND attempts = ?`;
  try {
    const ready = prepare(db, row, env, now);
    if ('cancel' in ready) {
      db.prepare(`UPDATE email_outbox SET status = 'canceled', error = ?, body = ? WHERE ${mine}`).run(ready.cancel, scrubLinks(row.body), row.id, row.attempts);
      return 'canceled';
    }
    const res = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.EMAIL_FROM, to: [row.to_email], subject: row.subject, text: ready.text }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Resend responded ${res.status}`);
    db.prepare(`UPDATE email_outbox SET status = 'sent', error = NULL, body = ? WHERE ${mine}`).run(scrubLinks(row.body), row.id, row.attempts);
    return 'sent';
  } catch (e) {
    try {
      db.prepare(`UPDATE email_outbox SET status = 'failed', error = ? WHERE ${mine}`).run(scrubLinks(String(e)).slice(0, 500), row.id, row.attempts);
    } catch {
      /* the database itself is unavailable; the row stays queued and is retried */
    }
    console.error(`[quotesign:email] delivery failed for outbox #${row.id}:`, e);
    return 'failed';
  }
}

/**
 * Renders an email in the recipient's language and records it in
 * `email_outbox`. With EMAIL_DRIVER=resend it is then delivered in the
 * background; a failed delivery never fails the user's request and is retried
 * later by `retryPendingEmails` (the outbox is the source of truth).
 *
 * Callers queue from inside database transactions, so delivery never starts
 * here: it is deferred until the current synchronous work — and with it the
 * transaction — has finished, and it only proceeds if the row was committed.
 *
 * `quote` ties the email to a quote and to the recipient it was written for.
 * Emails to the client must pass CLIENT_LINK wherever the magic link belongs.
 */
export function queueEmail<K extends EmailTemplate>(
  db: Db,
  msg: { workspaceId: string | null; to: string; template: K; locale: StoredLocale; vars: EmailVars[K]; quote?: { id: string; recipientGen: number } },
  env: Env = process.env,
  fetchImpl: typeof fetch = fetch,
): number {
  const { subject, body } = renderEmail(msg.template, msg.locale, msg.vars);
  const mode = driver(env);
  const id = Number(
    db
      .prepare(
        `INSERT INTO email_outbox (workspace_id, to_email, template, locale, subject, body, status, quote_id, recipient_gen, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(msg.workspaceId, msg.to, msg.template, msg.locale, subject, body, mode === 'resend' ? 'queued' : 'logged', msg.quote?.id ?? null, msg.quote?.recipientGen ?? null, Date.now()).lastInsertRowid,
  );
  if (mode === 'resend') {
    queueMicrotask(() => {
      try {
        const row = claimNew(db, id, Date.now());
        if (row) void deliver(db, row, env, fetchImpl);
      } catch (e) {
        console.error(`[quotesign:email] could not start delivery of outbox #${id}:`, e);
      }
    });
  } else if (env.NODE_ENV !== 'test') console.info(`[quotesign:email] (log driver) to=${msg.to} subject="${subject}"`);
  return id;
}

/**
 * Rewrites the invitation of a quote that is still waiting to be delivered, so a
 * retry never sends an outdated title or total. Returns whether there was one.
 */
export function refreshPendingEmail<K extends EmailTemplate>(db: Db, quoteId: string, template: K, locale: StoredLocale, vars: EmailVars[K]): boolean {
  const { subject, body } = renderEmail(template, locale, vars);
  return (
    db
      .prepare(`UPDATE email_outbox SET subject = ?, body = ?, locale = ? WHERE quote_id = ? AND template = ? AND status IN ('queued','failed') AND attempts < ?`)
      .run(subject, body, locale, quoteId, template, MAX_EMAIL_ATTEMPTS).changes > 0
  );
}

/** `unsent`: the quote was re-addressed and nothing has been emailed to the current client yet. */
export type ClientEmailState = 'delivered' | 'pending' | 'failed' | 'canceled' | 'not_configured' | 'unsent';

/** What became of the latest email sent to the client of a quote, for the seller's quote page. */
export function clientEmailState(
  db: Db,
  quote: { id: string; recipient_gen: number },
  now: number = Date.now(),
): { state: ClientEmailState; template: string; at: number | null; reason: string | null } | null {
  const row = db
    .prepare(
      `SELECT template, status, attempts, error, recipient_gen, created_at FROM email_outbox
       WHERE quote_id = ? AND template IN ('quote_sent','quote_signed_copy') ORDER BY (recipient_gen = ?) DESC, id DESC LIMIT 1`,
    )
    .get(quote.id, quote.recipient_gen) as { template: string; status: string; attempts: number; error: string | null; recipient_gen: number | null; created_at: number } | undefined;
  if (!row) return null;
  // Whatever was sent to an earlier recipient says nothing about the current one.
  if (row.recipient_gen !== quote.recipient_gen) return { state: 'unsent', template: 'quote_sent', at: null, reason: null };
  const givenUp = row.attempts >= MAX_EMAIL_ATTEMPTS || row.created_at <= now - RETRY_WINDOW_MS;
  const state: ClientEmailState =
    row.status === 'sent' ? 'delivered' : row.status === 'logged' ? 'not_configured' : row.status === 'canceled' ? 'canceled' : givenUp ? 'failed' : 'pending';
  return { state, template: row.template, at: row.created_at, reason: row.error };
}

/**
 * Re-attempts emails that failed (provider outage) or were stranded in
 * "queued" (process restarted mid-send). Called by the daily cron job, so a
 * transient failure can never silently swallow a quote, a signed copy or a
 * reminder. Gives up after MAX_EMAIL_ATTEMPTS or seven days.
 */
export async function retryPendingEmails(db: Db, env: Env = process.env, fetchImpl: typeof fetch = fetch, now: number = Date.now()): Promise<{ sent: number; failed: number }> {
  const result = { sent: 0, failed: 0 };
  if (driver(env) !== 'resend') return result;
  const startedAt = Date.now();
  const ids = db
    .prepare(
      `SELECT id FROM email_outbox
       WHERE attempts < ? AND created_at > ? AND (status = 'failed' OR (status = 'queued' AND COALESCE(attempted_at, created_at) < ?))
       ORDER BY id LIMIT 500`,
    )
    .all(MAX_EMAIL_ATTEMPTS, now - RETRY_WINDOW_MS, now - STRANDED_AFTER_MS) as { id: number }[];
  for (const { id } of ids) {
    // Each lease starts when it is actually taken, however long the earlier deliveries of this run took.
    // Overlapping runs select the same candidates; only the one that wins the claim sends.
    const at = now + (Date.now() - startedAt);
    const row = claimRetry(db, id, at);
    if (!row) continue;
    const outcome = await deliver(db, row, env, fetchImpl, at);
    if (outcome === 'sent') result.sent += 1;
    else if (outcome === 'failed') result.failed += 1;
  }
  return result;
}

/** Deletes outbox rows past the retention period. Returns how many were removed. */
export function pruneOutbox(db: Db, now: number = Date.now()): number {
  return db.prepare('DELETE FROM email_outbox WHERE created_at < ?').run(now - RETENTION_MS).changes;
}
