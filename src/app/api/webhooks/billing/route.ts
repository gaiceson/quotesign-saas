import { getDb } from '@/lib/db';
import { billingProvider } from '@/lib/env';
import { readBodyCapped } from '@/lib/http';
import { creemWebhookSecret, verifyCreemSignature } from '@/lib/billing/creem';
import { cancelSupersededSubscriptions, isCreemEvent, processBillingEvent } from '@/lib/billing/webhook';

export const dynamic = 'force-dynamic';

/**
 * Creem webhook receiver. The raw body is authenticated with the
 * `creem-signature` HMAC before anything is parsed. Verified events always
 * get a 2xx (even when ignored) so Creem does not retry them forever.
 */
export async function POST(req: Request) {
  const secret = creemWebhookSecret();
  if (billingProvider() !== 'creem' || !secret) return Response.json({ error: 'billing_not_configured' }, { status: 503 });

  const body = await readBodyCapped(req, 1024 * 1024);
  if (!body) return Response.json({ error: 'payload_too_large' }, { status: 413 });
  const raw = Buffer.from(body).toString('utf8');
  if (!verifyCreemSignature(raw, req.headers.get('creem-signature'), secret)) {
    return Response.json({ error: 'invalid_signature' }, { status: 401 });
  }

  let event: unknown;
  try {
    event = JSON.parse(raw);
  } catch {
    return Response.json({ error: 'invalid_json' }, { status: 400 });
  }
  if (!isCreemEvent(event)) return Response.json({ error: 'invalid_event' }, { status: 400 });

  const db = getDb();
  const outcome = processBillingEvent(db, event);
  if (outcome.startsWith('ignored')) console.warn(`[quotesign:billing] ${event.eventType} ${event.id}: ${outcome}`);
  // The event may have left a subscription behind that can still charge (a second checkout, a recovered
  // old one): cancel it at Creem. Started here, finished in the background — Creem wants its answer
  // within seconds — and whatever does not get done is picked up by the daily job.
  if (outcome === 'plan_granted' || outcome === 'ignored_other_subscription') {
    void cancelSupersededSubscriptions(db, process.env, fetch, Date.now(), 5).catch((e) => console.error('[quotesign:billing] cancelling replaced subscriptions failed:', e));
  }
  return Response.json({ received: true, outcome });
}
