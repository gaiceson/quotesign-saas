import { timingSafeEqual } from 'node:crypto';
import { getDb } from '@/lib/db';
import { secretEnv } from '@/lib/env';
import { runBillingMaintenance } from '@/lib/billing/webhook';
import { pruneOutbox, retryPendingEmails } from '@/lib/email/send';
import { pruneRateLimits } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';

function authorized(header: string | null, secret: string): boolean {
  const expected = Buffer.from(`Bearer ${secret}`);
  const actual = Buffer.from(header ?? '');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/**
 * Daily maintenance, called by the VPS crontab:
 *   cd /srv/quotesign && node --env-file=.env scripts/cron-daily.mjs
 * Retries emails that failed or were stranded, asks Creem again about subscriptions that need it
 * (events still waiting, paid time running out, upgrades not confirmed, owner unknown; read-only), and prunes stale rate-limit
 * counters, expired sessions and old outbox rows.
 */
export async function POST(req: Request) {
  const secret = secretEnv('CRON_SECRET');
  if (!secret) return Response.json({ error: 'cron_not_configured' }, { status: 503 });
  if (!authorized(req.headers.get('authorization'), secret)) return Response.json({ error: 'unauthorized' }, { status: 401 });
  const db = getDb();
  const retried = await retryPendingEmails(db);
  const billing = await runBillingMaintenance(db).catch((e) => {
    console.error('[quotesign:billing] daily maintenance failed:', e);
    return { events: 0, subscriptions: 0 };
  });
  const prunedSessions = db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now()).changes;
  return Response.json({ ok: true, retried, prunedRateLimits: pruneRateLimits(db), prunedSessions, prunedEmails: pruneOutbox(db), billing });
}
