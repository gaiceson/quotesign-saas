import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppError } from '../errors';
import { billingProvider, getAppUrl, secretEnv } from '../env';

type Env = Record<string, string | undefined>;
export type PaidPlan = 'pro' | 'business';

/** `creem-signature` = hex(HMAC-SHA256(webhook secret, raw request body)). */
export function signCreemPayload(rawBody: string, secret: string): string {
  return createHmac('sha256', secret).update(rawBody).digest('hex');
}

export function verifyCreemSignature(rawBody: string, signature: string | null | undefined, secret: string): boolean {
  if (!signature || !secret) return false;
  const expected = Buffer.from(signCreemPayload(rawBody, secret));
  const actual = Buffer.from(signature.trim().toLowerCase());
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** Maps a paid plan to its Creem product id (CREEM_PRODUCT_PRO / CREEM_PRODUCT_BUSINESS). */
export function productForPlan(plan: PaidPlan, env: Env = process.env): string | null {
  return secretEnv(plan === 'pro' ? 'CREEM_PRODUCT_PRO' : 'CREEM_PRODUCT_BUSINESS', env) || null;
}

/** The product id — never client-supplied metadata — decides which plan a payment unlocks. */
export function planForProduct(productId: string | null | undefined, env: Env = process.env): PaidPlan | null {
  if (!productId) return null;
  const [pro, business] = [secretEnv('CREEM_PRODUCT_PRO', env), secretEnv('CREEM_PRODUCT_BUSINESS', env)];
  // Identical ids cannot be told apart; refuse to guess which plan was paid for.
  if (pro === business) return null;
  if (productId === pro) return 'pro';
  if (productId === business) return 'business';
  return null;
}

export function creemApiBase(env: Env = process.env): string {
  const override = env.CREEM_API_BASE?.trim().replace(/\/+$/, '');
  if (override) return override;
  return env.CREEM_API_KEY?.startsWith('creem_test_') ? 'https://test-api.creem.io' : 'https://api.creem.io';
}

/** Webhook signing secret, or '' when missing or still the `.env.example` placeholder. */
export function creemWebhookSecret(env: Env = process.env): string {
  return secretEnv('CREEM_WEBHOOK_SECRET', env);
}

/**
 * Checkout is offered only when a payment can also be turned into a plan: the
 * API key, the webhook secret and two distinct product ids must all be set.
 * Otherwise a customer could pay and stay on Free.
 */
export function billingConfigured(env: Env = process.env): boolean {
  const [pro, business] = [secretEnv('CREEM_PRODUCT_PRO', env), secretEnv('CREEM_PRODUCT_BUSINESS', env)];
  return billingProvider(env) === 'creem' && Boolean(secretEnv('CREEM_API_KEY', env) && creemWebhookSecret(env) && pro && business && pro !== business);
}

export interface CheckoutPayload {
  product_id: string;
  request_id: string;
  success_url: string;
  customer: { email: string };
  metadata: { workspace_id: string; plan_tier: PaidPlan };
}

/**
 * Body for `POST /v1/checkouts`. `metadata[workspace_id]` and
 * `metadata[plan_tier]` are echoed back on every webhook for the resulting
 * subscription, which is how payments are attributed to a workspace.
 */
export function buildCheckoutPayload(input: { plan: PaidPlan; workspaceId: string; email: string }, env: Env = process.env): CheckoutPayload {
  const productId = productForPlan(input.plan, env);
  if (!billingConfigured(env) || !productId) throw new AppError('billing_not_configured');
  return {
    product_id: productId,
    request_id: `${input.workspaceId}:${input.plan}`,
    success_url: `${getAppUrl(env)}/dashboard/billing?ok=checkout`,
    customer: { email: input.email },
    metadata: { workspace_id: input.workspaceId, plan_tier: input.plan },
  };
}

/** Creates a hosted checkout session and returns the URL to redirect the customer to. */
export async function createCheckout(
  input: { plan: PaidPlan; workspaceId: string; email: string },
  env: Env = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const payload = buildCheckoutPayload(input, env);
  let url: unknown;
  try {
    const res = await fetchImpl(`${creemApiBase(env)}/v1/checkouts`, {
      method: 'POST',
      headers: { 'x-api-key': env.CREEM_API_KEY!, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`Creem responded ${res.status}`);
    url = ((await res.json()) as { checkout_url?: unknown }).checkout_url;
  } catch (e) {
    console.error('[quotesign:billing] checkout creation failed:', e);
    throw new AppError('billing_failed');
  }
  if (typeof url !== 'string' || !/^https:\/\//.test(url)) throw new AppError('billing_failed');
  return url;
}

/** Period end reported by Creem on a subscription (or on its last paid transaction), in ms; NaN when absent. */
export function periodEndOf(subscription: Record<string, unknown> | null | undefined): number {
  if (!subscription) return NaN;
  const direct = Date.parse(String(subscription.current_period_end_date ?? ''));
  if (Number.isFinite(direct)) return direct;
  const tx = subscription.last_transaction;
  const fromTx = tx && typeof tx === 'object' ? (tx as { period_end?: unknown }).period_end : undefined;
  return typeof fromTx === 'number' && Number.isFinite(fromTx) ? fromTx : NaN;
}

/** Creem answered the request and refused it (4xx): nothing was changed there. Any other failure leaves that open. */
export class CreemRejected extends AppError {
  constructor() {
    super('billing_failed');
    this.name = 'CreemRejected';
  }
}

function idOf(product: unknown): string | null {
  if (typeof product === 'string' && product) return product;
  const id = product && typeof product === 'object' ? (product as { id?: unknown }).id : undefined;
  return typeof id === 'string' && id ? id : null;
}

/**
 * Moves an existing subscription to another product (`POST /v1/subscriptions/{id}/upgrade`).
 * Used for Pro → Business so the customer never ends up with two subscriptions
 * billing in parallel. Returns the period end Creem reports afterwards (NaN when it does not say).
 * Throws `CreemRejected` when Creem refused, and a plain `billing_failed` when it is not known
 * whether the upgrade went through (no answer, a server error, an answer that does not show the product).
 */
export async function upgradeSubscription(input: { subscriptionId: string; plan: PaidPlan }, env: Env = process.env, fetchImpl: typeof fetch = fetch): Promise<{ periodEnd: number }> {
  const productId = productForPlan(input.plan, env);
  if (!billingConfigured(env) || !productId) throw new AppError('billing_not_configured');
  try {
    const res = await fetchImpl(`${creemApiBase(env)}/v1/subscriptions/${encodeURIComponent(input.subscriptionId)}/upgrade`, {
      method: 'POST',
      headers: { 'x-api-key': env.CREEM_API_KEY!, 'Content-Type': 'application/json' },
      body: JSON.stringify({ product_id: productId, update_behavior: 'proration-charge-immediately' }),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status >= 400 && res.status < 500) {
      console.error(`[quotesign:billing] subscription upgrade refused: Creem responded ${res.status}`);
      throw new CreemRejected();
    }
    if (!res.ok) throw new Error(`Creem responded ${res.status}`);
    const subscription = (await res.json()) as Record<string, unknown>;
    if (idOf(subscription.product) !== productId) throw new Error('Creem did not confirm the new product');
    return { periodEnd: periodEndOf(subscription) };
  } catch (e) {
    if (e instanceof CreemRejected) throw e;
    console.error('[quotesign:billing] subscription upgrade failed:', e);
    throw new AppError('billing_failed');
  }
}

export interface RemoteSubscription {
  status: string;
  productId: string | null;
  /** ms, or NaN when Creem does not report one. */
  periodEnd: number;
  /** `metadata.workspace_id`, which QuoteSign's checkout puts on every subscription it sells. */
  workspaceId: string | null;
  customerId: string | null;
}

/**
 * Current state of a subscription at Creem (`GET /v1/subscriptions?subscription_id=…`).
 * Returns null when Creem does not know it. Throws `billing_failed` when Creem
 * cannot be reached: the caller must not guess.
 */
export async function fetchSubscription(subscriptionId: string, env: Env = process.env, fetchImpl: typeof fetch = fetch): Promise<RemoteSubscription | null> {
  if (!billingConfigured(env)) throw new AppError('billing_not_configured');
  try {
    const res = await fetchImpl(`${creemApiBase(env)}/v1/subscriptions?subscription_id=${encodeURIComponent(subscriptionId)}`, {
      method: 'GET',
      headers: { 'x-api-key': env.CREEM_API_KEY! },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Creem responded ${res.status}`);
    const subscription = (await res.json()) as Record<string, unknown>;
    if (typeof subscription.status !== 'string') throw new Error('Creem returned no subscription status');
    const metadata = subscription.metadata && typeof subscription.metadata === 'object' ? (subscription.metadata as Record<string, unknown>) : {};
    return {
      status: subscription.status,
      productId: idOf(subscription.product),
      periodEnd: periodEndOf(subscription),
      workspaceId: typeof metadata.workspace_id === 'string' && metadata.workspace_id ? metadata.workspace_id : null,
      customerId: idOf(subscription.customer),
    };
  } catch (e) {
    console.error('[quotesign:billing] subscription lookup failed:', e);
    throw new AppError('billing_failed');
  }
}

/** Customer portal link, only when it is a well-formed https URL. */
export function billingPortalUrl(env: Env = process.env): string | null {
  const raw = env.BILLING_PORTAL_URL?.trim();
  if (!raw) return null;
  try {
    return new URL(raw).protocol === 'https:' ? raw : null;
  } catch {
    return null;
  }
}
