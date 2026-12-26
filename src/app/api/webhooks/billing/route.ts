import { getDb } from '@/lib/db';
import { billingProvider } from '@/lib/env';
import { readBodyCapped } from '@/lib/http';
import { creemWebhookSecret, verifyCreemSignature } from '@/lib/billing/creem';
import { handleBillingEvent, isCreemEvent, type BillingOutcome } from '@/lib/billing/webhook';
import { AppError } from '@/lib/errors';

export const dynamic = 'force-dynamic';

/**
 * Creem webhook receiver. The raw body is authenticated with the
 * `creem-signature` HMAC before anything is parsed. A verified event gets a 2xx
 * (even when ignored) so Creem does not retry it forever — unless nothing could be
 * concluded about the subscription yet (Creem's API could not be reached, does not know
 * it, or its product is not configured): then the answer is 503 and Creem sends it again.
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

  let outcome: BillingOutcome;
  try {
    outcome = await handleBillingEvent(getDb(), event);
  } catch (e) {
    if (!(e instanceof AppError)) throw e;
    console.error(`[quotesign:billing] ${event.eventType} ${event.id}: ${e.code}; kept for retry`);
    return Response.json({ error: e.code }, { status: 503 });
  }
  if (outcome === 'pending') {
    console.error(`[quotesign:billing] ${event.eventType} ${event.id}: nothing could be concluded yet; kept for retry`);
    return Response.json({ error: 'pending' }, { status: 503 });
  }
  // Paid for, and nothing says by which workspace: somebody has to look at it.
  if (outcome === 'ignored_unknown_workspace') console.error(`[quotesign:billing] ${event.eventType} ${event.id}: a subscription to one of the plans names no existing workspace; it is kept and looked up again daily`);
  else if (outcome.startsWith('ignored') || outcome === 'duplicate_subscription') console.warn(`[quotesign:billing] ${event.eventType} ${event.id}: ${outcome}`);
  return Response.json({ received: true, outcome });
}
