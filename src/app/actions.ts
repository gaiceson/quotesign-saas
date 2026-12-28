'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { cookies } from 'next/headers';
import { getDb } from '@/lib/db';
import { AppError, attempt, type ErrorCode } from '@/lib/errors';
import { getLocale } from '@/lib/i18n/server';
import { getAppUrl } from '@/lib/env';
import { hit } from '@/lib/rate-limit';
import { authPath, homePath, isPaidPlan, paidPlan } from '@/lib/plans';
import { field, toLocale } from '@/lib/validate';
import { actorOf, clearSessionCookie, requestIp, requireAuth, SESSION_COOKIE, setSessionCookie } from '@/lib/auth/current';
import { createSession, destroySession, login, signup } from '@/lib/services/auth';
import { completeLink, OAUTH_LINK_COOKIE } from '@/lib/services/oauth';
import { hostCookie } from '@/lib/cookies';
import { archiveQuote, createQuote, createSampleQuote, deleteDraft, duplicateQuote, regenerateLink, resendQuoteEmail, sendQuote, updateQuote, type QuoteInput } from '@/lib/services/quotes';
import { MAX_LOGO_BYTES, renameWorkspace, updateBranding } from '@/lib/services/branding';
import { startPlanChange } from '@/lib/billing/webhook';
import { emailDeliveryEnabled } from '@/lib/email/send';
import { isStoredLocale } from '@/lib/i18n';

type FlashKey = 'saved' | 'created' | 'sample' | 'sent' | 'deleted' | 'archived' | 'regenerated' | 'emailed' | 'duplicated' | 'upgraded' | 'restored' | 'savedNewLink' | 'emailNotConfigured' | 'languageSaved';

function withParam(path: string, key: 'ok' | 'error', value: string): string {
  return `${path}${path.includes('?') ? '&' : '?'}${key}=${encodeURIComponent(value)}`;
}

/** Redirects back with a translatable error code in the query string. */
function fail(path: string, code: ErrorCode): never {
  redirect(withParam(path, 'error', code));
}

function done(path: string, flash: FlashKey): never {
  revalidatePath('/dashboard', 'layout');
  redirect(withParam(path, 'ok', flash));
}

const quotePage = (id: string) => `/dashboard/quotes/${encodeURIComponent(id)}`;

// ── Auth ─────────────────────────────────────────────────────────────

export async function signupAction(form: FormData): Promise<void> {
  const db = getDb();
  const plan = paidPlan(field(form, 'plan'));
  if (!hit(db, 'signupIp', await requestIp()).ok) fail(authPath('/signup', plan), 'rate_limited');
  const locale = toLocale(await getLocale());
  const res = await attempt(() =>
    signup(db, { email: field(form, 'email'), password: field(form, 'password'), name: field(form, 'name'), workspaceName: field(form, 'workspaceName'), locale }),
  );
  if (!res.ok) fail(authPath('/signup', plan), res.code);
  await setSessionCookie(createSession(db, res.value.userId).token);
  redirect(homePath(plan));
}

export async function loginAction(form: FormData): Promise<void> {
  const db = getDb();
  const plan = paidPlan(field(form, 'plan'));
  const email = field(form, 'email').trim().toLowerCase().slice(0, 254);
  // Both limits are always charged, so neither one IP nor one mailbox can be brute-forced.
  const byIp = hit(db, 'loginIp', await requestIp());
  const byEmail = hit(db, 'loginEmail', email);
  if (!byIp.ok || !byEmail.ok) fail(authPath('/login', plan), 'rate_limited');
  const res = await attempt(() => login(db, email, field(form, 'password')));
  if (!res.ok) fail(authPath('/login', plan), res.code);
  // Whoever came from a social login with this address has now shown that the account is theirs.
  const jar = await cookies();
  completeLink(db, res.value.id, jar.get(hostCookie(OAUTH_LINK_COOKIE))?.value);
  jar.set(hostCookie(OAUTH_LINK_COOKIE), '', { path: '/', maxAge: 0, httpOnly: true, sameSite: 'lax', secure: getAppUrl().startsWith('https://') });
  await setSessionCookie(createSession(db, res.value.id).token);
  redirect(homePath(plan));
}

export async function logoutAction(): Promise<void> {
  destroySession(getDb(), (await cookies()).get(SESSION_COOKIE)?.value);
  await clearSessionCookie();
  redirect('/login');
}

// ── Quotes ───────────────────────────────────────────────────────────

function quoteInput(form: FormData): QuoteInput {
  let items: unknown;
  try {
    items = JSON.parse(field(form, 'items') || '[]');
  } catch {
    throw new AppError('invalid_input');
  }
  return {
    title: field(form, 'title'),
    clientName: field(form, 'clientName'),
    clientCompany: field(form, 'clientCompany'),
    clientEmail: field(form, 'clientEmail'),
    locale: field(form, 'locale'),
    currency: field(form, 'currency'),
    taxRate: field(form, 'taxRate'),
    discountType: field(form, 'discountType'),
    discountValue: field(form, 'discountValue'),
    validUntil: field(form, 'validUntil'),
    terms: field(form, 'terms'),
    items,
  };
}

export interface SaveQuoteState {
  error: ErrorCode | null;
}

/**
 * Creates (no `id`) or updates a quote. `intent=send` also issues the link and emails the client.
 * Validation errors are returned (not redirected) so the builder keeps everything the user typed.
 */
export async function saveQuoteAction(_prev: SaveQuoteState, form: FormData): Promise<SaveQuoteState> {
  const ctx = await requireAuth();
  const actor = await actorOf(ctx);
  const id = field(form, 'id');
  const send = field(form, 'intent') === 'send';
  const res = await attempt(() => {
    const input = quoteInput(form);
    if (!id) return { id: createQuote(getDb(), ctx.workspace, actor, input, { send }), linkReplaced: false };
    return { id, ...updateQuote(getDb(), ctx.workspace, actor, id, input, { send }) };
  });
  if (!res.ok) return { error: res.code };
  done(quotePage(res.value.id), send ? 'sent' : res.value.linkReplaced ? 'savedNewLink' : id ? 'saved' : 'created');
}

export async function createSampleQuoteAction(): Promise<void> {
  const ctx = await requireAuth();
  const actor = await actorOf(ctx);
  const locale = await getLocale();
  const res = await attempt(() => createSampleQuote(getDb(), ctx.workspace, actor, locale));
  if (!res.ok) fail('/dashboard', res.code);
  if (!res.value.created) redirect(quotePage(res.value.id));
  done(quotePage(res.value.id), 'sample');
}

async function quoteAction(form: FormData, flash: FlashKey, run: (quoteId: string) => void): Promise<never> {
  const quoteId = field(form, 'id');
  const res = await attempt(() => run(quoteId));
  if (!res.ok) fail(res.code === 'not_found' ? '/dashboard/quotes' : quotePage(quoteId), res.code);
  done(quotePage(quoteId), flash);
}

export async function sendQuoteAction(form: FormData): Promise<void> {
  const ctx = await requireAuth();
  const actor = await actorOf(ctx);
  await quoteAction(form, 'sent', (id) => sendQuote(getDb(), ctx.workspace, actor, id));
}

export async function resendEmailAction(form: FormData): Promise<void> {
  const ctx = await requireAuth();
  const actor = await actorOf(ctx);
  await quoteAction(form, emailDeliveryEnabled() ? 'emailed' : 'emailNotConfigured', (id) => resendQuoteEmail(getDb(), ctx.workspace, actor, id));
}

export async function regenerateLinkAction(form: FormData): Promise<void> {
  const ctx = await requireAuth();
  const actor = await actorOf(ctx);
  await quoteAction(form, 'regenerated', (id) => void regenerateLink(getDb(), ctx.workspace.id, actor, id));
}

export async function archiveQuoteAction(form: FormData): Promise<void> {
  const ctx = await requireAuth();
  const actor = await actorOf(ctx);
  await quoteAction(form, 'archived', (id) => archiveQuote(getDb(), ctx.workspace.id, actor, id));
}

export async function deleteDraftAction(form: FormData): Promise<void> {
  const ctx = await requireAuth();
  const actor = await actorOf(ctx);
  const id = field(form, 'id');
  const res = await attempt(() => deleteDraft(getDb(), ctx.workspace.id, actor, id));
  if (!res.ok) fail(res.code === 'not_found' ? '/dashboard/quotes' : quotePage(id), res.code);
  done('/dashboard/quotes', 'deleted');
}

export async function duplicateQuoteAction(form: FormData): Promise<void> {
  const ctx = await requireAuth();
  const actor = await actorOf(ctx);
  const id = field(form, 'id');
  const res = await attempt(() => duplicateQuote(getDb(), ctx.workspace, actor, id));
  if (!res.ok) fail(res.code === 'not_found' ? '/dashboard/quotes' : quotePage(id), res.code);
  done(quotePage(res.value), 'duplicated');
}

// ── Billing ──────────────────────────────────────────────────────────

export async function startCheckoutAction(form: FormData): Promise<void> {
  const ctx = await requireAuth();
  const plan = field(form, 'plan');
  const res = await attempt(async () => {
    if (!isPaidPlan(plan)) throw new AppError('invalid_input');
    return startPlanChange(getDb(), ctx.workspace, { ...(await actorOf(ctx)), email: ctx.user.email }, plan);
  });
  if (!res.ok) fail('/dashboard/billing', res.code);
  if (res.value.kind === 'upgraded') done('/dashboard/billing', 'upgraded');
  if (res.value.kind === 'reconciled') done('/dashboard/billing', 'restored');
  if (res.value.kind === 'pending') redirect('/dashboard/billing');
  redirect(res.value.url);
}

// ── Settings ─────────────────────────────────────────────────────────

export async function renameWorkspaceAction(form: FormData): Promise<void> {
  const ctx = await requireAuth();
  const res = await attempt(() => renameWorkspace(getDb(), ctx.workspace.id, field(form, 'name')));
  if (!res.ok) fail('/dashboard/settings', res.code);
  done('/dashboard/settings', 'saved');
}

/** Language of the notification emails sent to the signed-in user. */
export async function updateNotificationLanguageAction(form: FormData): Promise<void> {
  const ctx = await requireAuth();
  const locale = field(form, 'locale');
  if (!isStoredLocale(locale)) fail('/dashboard/settings', 'invalid_input');
  getDb().prepare('UPDATE users SET locale = ? WHERE id = ?').run(locale, ctx.user.id);
  done('/dashboard/settings', 'languageSaved');
}

export async function updateBrandingAction(form: FormData): Promise<void> {
  const ctx = await requireAuth();
  const actor = await actorOf(ctx);
  const logo = form.get('logo');
  const res = await attempt(async () => {
    if (logo instanceof File && logo.size > MAX_LOGO_BYTES) throw new AppError('logo_invalid');
    await updateBranding(getDb(), ctx.workspace, actor, {
      color: field(form, 'color'),
      logo: logo instanceof File && logo.size > 0 ? new Uint8Array(await logo.arrayBuffer()) : null,
      removeLogo: form.get('removeLogo') === 'on',
    });
  });
  if (!res.ok) fail('/dashboard/settings', res.code);
  done('/dashboard/settings', 'saved');
}
