import { createHash, randomBytes } from 'node:crypto';
import { getAppUrl, secretEnv } from '../env';
import { AppError } from '../errors';
import type { Locale } from '../types';

type Env = Record<string, string | undefined>;

export const OAUTH_PROVIDERS = ['google', 'microsoft', 'github', 'kakao'] as const;
export type OAuthProvider = (typeof OAUTH_PROVIDERS)[number];

export const OAUTH_NAMES: Record<OAuthProvider, string> = { google: 'Google', microsoft: 'Microsoft', github: 'GitHub', kakao: 'Kakao' };

export interface OAuthProfile {
  /** The provider's own, permanent id of the user. The email address may change; this does not. */
  subject: string;
  email: string | null;
  /** The provider itself confirmed that the user owns `email`. */
  emailVerified: boolean;
  name: string;
}

interface Spec {
  authorizeUrl: (env: Env) => string;
  tokenUrl: (env: Env) => string;
  scope: string;
  extra?: Record<string, string>;
  profile: (token: string) => Promise<OAuthProfile>;
}

type Json = Record<string, unknown>;
const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const object = (v: unknown): Json => (v && typeof v === 'object' ? (v as Json) : {});
const isTrue = (v: unknown): boolean => v === true || v === 'true';

async function request(url: string, init: RequestInit = {}): Promise<unknown> {
  const res = await fetch(url, {
    ...init,
    headers: { Accept: 'application/json', 'User-Agent': 'QuoteSign', ...init.headers },
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`${new URL(url).host} responded ${res.status}`);
  return res.json();
}

const get = (url: string, token: string) => request(url, { headers: { Authorization: `Bearer ${token}` } });

function microsoft(path: string): (env: Env) => string {
  return (env) => `https://login.microsoftonline.com/${encodeURIComponent(secretEnv('MICROSOFT_TENANT_ID', env) || 'common')}/oauth2/v2.0/${path}`;
}

const SPECS: Record<OAuthProvider, Spec> = {
  google: {
    authorizeUrl: () => 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: () => 'https://oauth2.googleapis.com/token',
    scope: 'openid email profile',
    extra: { prompt: 'select_account' },
    profile: async (token) => {
      const u = object(await get('https://openidconnect.googleapis.com/v1/userinfo', token));
      return { subject: text(u.sub), email: text(u.email) || null, emailVerified: isTrue(u.email_verified), name: text(u.name) };
    },
  },
  microsoft: {
    authorizeUrl: microsoft('authorize'),
    tokenUrl: microsoft('token'),
    scope: 'openid email profile',
    extra: { prompt: 'select_account' },
    profile: async (token) => {
      const u = object(await get('https://graph.microsoft.com/oidc/userinfo', token));
      // Any organisation's administrator can write any address into this field, so it proves nothing.
      return { subject: text(u.sub), email: text(u.email) || null, emailVerified: false, name: text(u.name) };
    },
  },
  github: {
    authorizeUrl: () => 'https://github.com/login/oauth/authorize',
    tokenUrl: () => 'https://github.com/login/oauth/access_token',
    scope: 'read:user user:email',
    profile: async (token) => {
      const [user, list] = await Promise.all([get('https://api.github.com/user', token), get('https://api.github.com/user/emails', token)]);
      const u = object(user);
      const verified = (Array.isArray(list) ? list.map(object) : []).filter((e) => isTrue(e.verified));
      const email = text((verified.find((e) => isTrue(e.primary)) ?? verified[0])?.email);
      return { subject: u.id ? String(u.id) : '', email: email || null, emailVerified: true, name: text(u.name) || text(u.login) };
    },
  },
  kakao: {
    authorizeUrl: () => 'https://kauth.kakao.com/oauth/authorize',
    tokenUrl: () => 'https://kauth.kakao.com/oauth/token',
    scope: 'account_email,profile_nickname',
    profile: async (token) => {
      const u = object(await get('https://kapi.kakao.com/v2/user/me', token));
      const account = object(u.kakao_account);
      // "Not valid" means that the address now belongs to another Kakao account.
      const email = isTrue(account.is_email_valid) ? text(account.email) : '';
      return { subject: u.id ? String(u.id) : '', email: email || null, emailVerified: isTrue(account.is_email_verified), name: text(object(account.profile).nickname) };
    },
  },
};

export function isOAuthProvider(v: unknown): v is OAuthProvider {
  return (OAUTH_PROVIDERS as readonly unknown[]).includes(v);
}

function credentials(provider: OAuthProvider, env: Env): { id: string; secret: string } | null {
  const prefix = provider.toUpperCase();
  const id = secretEnv(`${prefix}_CLIENT_ID`, env);
  const secret = secretEnv(`${prefix}_CLIENT_SECRET`, env);
  return id && secret ? { id, secret } : null;
}

export function oauthConfigured(provider: OAuthProvider, env: Env = process.env): boolean {
  return credentials(provider, env) !== null;
}

/** Providers to offer, in display order: Kakao leads in Korean and comes last elsewhere. */
export function offeredProviders(locale: Locale, env: Env = process.env): OAuthProvider[] {
  const order: OAuthProvider[] = locale === 'ko' ? ['kakao', 'google', 'microsoft', 'github'] : [...OAUTH_PROVIDERS];
  return order.filter((p) => oauthConfigured(p, env));
}

function redirectUri(provider: OAuthProvider, env: Env): string {
  return `${getAppUrl(env)}/api/auth/oauth/${provider}/callback`;
}

/** Where to send the browser, and the two values that must come back with it (kept in a cookie). */
export function startOAuth(provider: OAuthProvider, env: Env = process.env): { url: string; state: string; verifier: string } {
  const client = credentials(provider, env);
  if (!client) throw new AppError('oauth_unavailable');
  const spec = SPECS[provider];
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const query = new URLSearchParams({
    ...spec.extra,
    client_id: client.id,
    redirect_uri: redirectUri(provider, env),
    response_type: 'code',
    scope: spec.scope,
    state,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  });
  return { url: `${spec.authorizeUrl(env)}?${query}`, state, verifier };
}

/** Exchanges the code and reads the user's profile, server to server. */
export async function fetchOAuthProfile(provider: OAuthProvider, code: string, verifier: string, env: Env = process.env): Promise<OAuthProfile> {
  const client = credentials(provider, env);
  if (!client) throw new AppError('oauth_unavailable');
  const spec = SPECS[provider];
  try {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: client.id,
      client_secret: client.secret,
      redirect_uri: redirectUri(provider, env),
      code,
      code_verifier: verifier,
    });
    const token = object(await request(spec.tokenUrl(env), { method: 'POST', body }));
    // GitHub reports a refused code with status 200 and an `error` field.
    if (!text(token.access_token)) throw new Error(`no access token (${text(token.error) || 'no reason given'})`);
    const profile = await spec.profile(text(token.access_token));
    if (!profile.subject) throw new Error('the profile has no user id');
    return profile;
  } catch (e) {
    console.error(`[quotesign:oauth] ${provider} login failed: ${e instanceof Error ? e.message : 'unknown error'}`);
    throw new AppError('oauth_failed');
  }
}
