import type { Db } from '../db';
import { secretEnv } from '../env';
import type { Locale } from '../types';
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

function driver(env: Env): 'resend' | 'log' {
  return (env.EMAIL_DRIVER ?? 'log').trim().toLowerCase() === 'resend' && secretEnv('RESEND_API_KEY', env) && env.EMAIL_FROM ? 'resend' : 'log';
}

/** Outbox rows older than this are deleted by the daily job. */
const RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

const COLUMNS = 'id, to_email, template, subject, body, quote_id, token_version, quote_revision, attempts';

interface OutboxRow {
  id: number;
  to_email: string;
  template: string;
  subject: string;
  body: string;
  quote_id: string | null;
  token_version: number | null;
  quote_revision: number | null;
  /** Attempt number this worker holds the claim for. */
  attempts: number;
}

const LINK_RE = /\/q\/[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}/g;

/** Removes client magic links from a stored email body. The link is a credential; once the email is out it has no reason to stay in the database. */
export function scrubLinks(body: string): string {
  return body.replace(LINK_RE, '/q/[link removed]');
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

/**
 * True when an email about a quote no longer describes it: the quote is gone or
 * archived, its link was replaced, or (for the "your quote is ready" email) it
 * was edited or already signed. Such an email must not go out late.
 */
function superseded(db: Db, row: OutboxRow): boolean {
  if (!row.quote_id) return false;
  const quote = db.prepare('SELECT status, revision, token_version, archived_at FROM quotes WHERE id = ?').get(row.quote_id) as
    | { status: string; revision: number; token_version: number; archived_at: number | null }
    | undefined;
  if (!quote || quote.archived_at !== null || quote.token_version !== row.token_version) return true;
  return row.template === 'quote_sent' && (quote.revision !== row.quote_revision || quote.status === 'accepted' || quote.status === 'draft');
}

type Delivery = 'sent' | 'failed' | 'canceled';

/**
 * One delivery attempt for a row the caller has claimed. The outcome is persisted only
 * while that claim is still current, so a worker that outlived its lease can never
 * overwrite a later attempt's result. Never throws.
 */
async function deliver(db: Db, row: OutboxRow, env: Env, fetchImpl: typeof fetch): Promise<Delivery> {
  const mine = `id = ? AND status = 'queued' AND attempts = ?`;
  try {
    if (superseded(db, row)) {
      db.prepare(`UPDATE email_outbox SET status = 'canceled', error = 'superseded', body = ? WHERE ${mine}`).run(scrubLinks(row.body), row.id, row.attempts);
      return 'canceled';
    }
    const res = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.EMAIL_FROM, to: [row.to_email], subject: row.subject, text: row.body }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Resend responded ${res.status}`);
    db.prepare(`UPDATE email_outbox SET status = 'sent', error = NULL, body = ? WHERE ${mine}`).run(scrubLinks(row.body), row.id, row.attempts);
    return 'sent';
  } catch (e) {
    try {
      db.prepare(`UPDATE email_outbox SET status = 'failed', error = ? WHERE ${mine}`).run(String(e).slice(0, 500), row.id, row.attempts);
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
 * `quote` ties the email to a quote link so a stale copy is never sent late.
 */
export function queueEmail<K extends EmailTemplate>(
  db: Db,
  msg: { workspaceId: string | null; to: string; template: K; locale: Locale; vars: EmailVars[K]; quote?: { id: string; tokenVersion: number; revision: number } },
  env: Env = process.env,
  fetchImpl: typeof fetch = fetch,
): number {
  const { subject, body } = renderEmail(msg.template, msg.locale, msg.vars);
  const mode = driver(env);
  const id = Number(
    db
      .prepare(
        `INSERT INTO email_outbox (workspace_id, to_email, template, locale, subject, body, status, quote_id, token_version, quote_revision, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(msg.workspaceId, msg.to, msg.template, msg.locale, subject, body, mode === 'resend' ? 'queued' : 'logged', msg.quote?.id ?? null, msg.quote?.tokenVersion ?? null, msg.quote?.revision ?? null, Date.now()).lastInsertRowid,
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
    const row = claimRetry(db, id, now + (Date.now() - startedAt));
    if (!row) continue;
    const outcome = await deliver(db, row, env, fetchImpl);
    if (outcome === 'sent') result.sent += 1;
    else if (outcome === 'failed') result.failed += 1;
  }
  return result;
}

/** Deletes outbox rows past the retention period. Returns how many were removed. */
export function pruneOutbox(db: Db, now: number = Date.now()): number {
  return db.prepare('DELETE FROM email_outbox WHERE created_at < ?').run(now - RETENTION_MS).changes;
}
