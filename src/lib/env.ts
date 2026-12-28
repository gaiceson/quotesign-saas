const DEV_URL = 'http://localhost:3902';

type Env = Record<string, string | undefined>;

/**
 * Reduces any URL-ish value to a bare origin (`https://host[:port]`).
 * Tolerates missing scheme, trailing slashes and stray paths so a sloppy
 * APP_URL can never produce broken magic links or checkout redirects.
 */
export function normalizeOrigin(raw: string | undefined | null): string | null {
  let v = (raw ?? '').trim();
  if (!v) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) v = `https://${v}`;
  try {
    const u = new URL(v);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.origin;
  } catch {
    return null;
  }
}

/** `.env.example` ships `replace-with-…` placeholders. A value left that way is public knowledge, not a secret. */
export function isPlaceholder(value: string | undefined | null): boolean {
  return /^\s*replace-with-/i.test(value ?? '');
}

/** A configured secret or id, or '' when it is missing or still the `.env.example` placeholder. */
export function secretEnv(name: string, env: Env = process.env): string {
  const value = env[name]?.trim() ?? '';
  return isPlaceholder(value) ? '' : value;
}

const PLACEHOLDER_CHECKED = ['APP_SECRET', 'CREEM_API_KEY', 'CREEM_WEBHOOK_SECRET', 'CREEM_PRODUCT_PRO', 'CREEM_PRODUCT_BUSINESS', 'CRON_SECRET', 'RESEND_API_KEY'] as const;
const OAUTH_PREFIXES = ['GOOGLE', 'MICROSOFT', 'GITHUB', 'KAKAO'] as const;

export function getAppUrl(env: Env = process.env): string {
  return normalizeOrigin(env.APP_URL) ?? DEV_URL;
}

export function isProduction(env: Env = process.env): boolean {
  return env.NODE_ENV === 'production';
}

/** Signup is open unless ALLOW_SIGNUP is explicitly falsy. */
export function allowSignup(env: Env = process.env): boolean {
  const v = (env.ALLOW_SIGNUP ?? 'true').trim().toLowerCase();
  return !['false', '0', 'no', 'off'].includes(v);
}

export function billingProvider(env: Env = process.env): 'creem' | null {
  return (env.BILLING_PROVIDER ?? '').trim().toLowerCase() === 'creem' ? 'creem' : null;
}

/** Returns human-readable warnings for missing/unsafe configuration. Never throws. */
export function validateEnv(rawEnv: Env = process.env): string[] {
  const w: string[] = [];
  const prod = isProduction(rawEnv);
  // Placeholders copied from .env.example are never used: the rest of the checks see them as unset.
  const env: Env = { ...rawEnv };
  for (const name of PLACEHOLDER_CHECKED) {
    if (!isPlaceholder(env[name])) continue;
    w.push(`${name} still has its .env.example placeholder value; it is ignored and treated as not set.`);
    delete env[name];
  }

  const origin = normalizeOrigin(env.APP_URL);
  if (!env.APP_URL?.trim()) w.push(`APP_URL is not set; falling back to ${DEV_URL}. Client quote links and checkout redirects will be wrong in production.`);
  else if (!origin) w.push(`APP_URL "${env.APP_URL}" is not a valid http(s) URL; falling back to ${DEV_URL}.`);
  else {
    if (origin !== env.APP_URL.trim()) w.push(`APP_URL normalized to origin "${origin}".`);
    if (prod && !origin.startsWith('https://')) w.push('APP_URL is not https in production; session cookies will not be marked Secure.');
  }

  const secret = env.APP_SECRET ?? '';
  if (!secret) w.push('APP_SECRET is not set; using a secret auto-generated in the database. Set APP_SECRET (32+ chars) so links survive a database reset.');
  else if (secret.length < 32) w.push('APP_SECRET is shorter than 32 characters; ignoring it in favour of an auto-generated secret.');

  const db = env.DATABASE_URL ?? '';
  if (!db) w.push('DATABASE_URL is not set; defaulting to file:./.data/quotesign.db.');
  else if (!db.startsWith('file:')) w.push('DATABASE_URL should use the file: scheme (SQLite), e.g. file:./.data/quotesign.db.');

  // Social login is optional, so only a half-finished setup is worth a warning.
  for (const p of OAUTH_PREFIXES) {
    const missing = [`${p}_CLIENT_ID`, `${p}_CLIENT_SECRET`].filter((name) => !secretEnv(name, env));
    if (missing.length === 1) w.push(`${missing[0]} is not set; the ${p.toLowerCase()} login button is hidden.`);
  }

  const storage = (env.STORAGE_DRIVER ?? 'local').trim();
  if (storage !== 'local') w.push(`STORAGE_DRIVER "${storage}" is not supported; using local disk storage.`);
  if (!env.UPLOAD_DIR) w.push('UPLOAD_DIR is not set; defaulting to ./.data/uploads.');

  if (env.ALLOW_SIGNUP && !['true', 'false', '1', '0', 'yes', 'no', 'on', 'off'].includes(env.ALLOW_SIGNUP.trim().toLowerCase())) {
    w.push(`ALLOW_SIGNUP "${env.ALLOW_SIGNUP}" is not a recognised boolean; signup stays enabled.`);
  }

  const provider = (env.BILLING_PROVIDER ?? '').trim().toLowerCase();
  if (!provider) w.push('BILLING_PROVIDER is not set; upgrades are disabled and every workspace stays on Free.');
  else if (provider !== 'creem') w.push(`BILLING_PROVIDER "${provider}" is not supported (expected "creem"); upgrades are disabled.`);
  else {
    if (!env.CREEM_API_KEY) w.push('CREEM_API_KEY is not set; upgrades are disabled.');
    else if (prod && env.CREEM_API_KEY.startsWith('creem_test_')) w.push('CREEM_API_KEY is a test-mode key in production; no real payments will be collected.');
    if (!env.CREEM_WEBHOOK_SECRET) w.push('CREEM_WEBHOOK_SECRET is not set; /api/webhooks/billing rejects every webhook, so upgrades are disabled.');
    if (!env.CREEM_PRODUCT_PRO) w.push('CREEM_PRODUCT_PRO is not set; upgrades are disabled.');
    if (!env.CREEM_PRODUCT_BUSINESS) w.push('CREEM_PRODUCT_BUSINESS is not set; upgrades are disabled.');
    if (env.CREEM_PRODUCT_PRO && env.CREEM_PRODUCT_PRO === env.CREEM_PRODUCT_BUSINESS) w.push('CREEM_PRODUCT_PRO and CREEM_PRODUCT_BUSINESS are identical; plans cannot be told apart, so upgrades are disabled.');
    if (!env.BILLING_PORTAL_URL) w.push('BILLING_PORTAL_URL is not set; customers will not see a "Manage subscription" link.');
    else if (!normalizeOrigin(env.BILLING_PORTAL_URL)) w.push('BILLING_PORTAL_URL is not a valid URL.');
  }

  const email = (env.EMAIL_DRIVER ?? 'log').trim().toLowerCase();
  if (email === 'resend') {
    if (!env.RESEND_API_KEY) w.push('EMAIL_DRIVER=resend but RESEND_API_KEY is not set; emails are only logged.');
    if (!env.EMAIL_FROM) w.push('EMAIL_DRIVER=resend but EMAIL_FROM is not set.');
  } else if (email !== 'log') w.push(`EMAIL_DRIVER "${email}" is not supported; emails are only logged.`);
  else if (prod) w.push('EMAIL_DRIVER=log in production; quote and signature notification emails are stored but not delivered.');

  if (prod && !env.CRON_SECRET) w.push('CRON_SECRET is not set; /api/cron/daily is disabled and failed emails will not be retried.');

  return w;
}
