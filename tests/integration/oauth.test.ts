import { createHash } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as callback } from '@/app/api/auth/oauth/[provider]/callback/route';
import { GET as start } from '@/app/api/auth/oauth/[provider]/route';
import { SocialLogin } from '@/components/SocialLogin';
import { OAUTH_PROVIDERS, offeredProviders, type OAuthProvider } from '@/lib/auth/oauth';
import { setDbForTests, type Db } from '@/lib/db';
import { validateEnv } from '@/lib/env';
import { getDict } from '@/lib/i18n';
import { LIMITS } from '@/lib/rate-limit';
import { getSessionContext, login, NO_PASSWORD } from '@/lib/services/auth';
import { completeLink, readLink } from '@/lib/services/oauth';
import { getSecret, openSealed, seal } from '@/lib/tokens';
import { count, expectCode, makeTenant, testDb } from '../helpers';

const APP = 'https://quotesign.test';
let db: Db;
beforeEach(() => {
  db = testDb();
  setDbForTests(db);
  for (const p of OAUTH_PROVIDERS) {
    vi.stubEnv(`${p.toUpperCase()}_CLIENT_ID`, `${p}-id`);
    vi.stubEnv(`${p.toUpperCase()}_CLIENT_SECRET`, `${p}-secret`);
  }
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  setDbForTests(undefined);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

interface Person {
  id: string;
  email?: string;
  verified?: boolean;
  name?: string;
}

/** Answers like the four providers do. Records the token request. */
function providers(person: Person, token: object = { access_token: 'tok' }) {
  const calls: { url: string; body: URLSearchParams | null; auth: string | null }[] = [];
  const { id, email, verified = true, name = 'Dana Kim' } = person;
  const answers: Record<string, unknown> = {
    'https://openidconnect.googleapis.com/v1/userinfo': { sub: id, email, email_verified: verified, name },
    'https://graph.microsoft.com/oidc/userinfo': { sub: id, email, name },
    'https://api.github.com/user': { id: Number(id) || id, login: 'dana', name },
    'https://api.github.com/user/emails': email ? [{ email: 'other@example.com', primary: false, verified: true }, { email, primary: true, verified }] : [],
    'https://kapi.kakao.com/v2/user/me': { id: Number(id) || id, kakao_account: { email, is_email_valid: true, is_email_verified: verified, profile: { nickname: name } } },
  };
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, body: (init.body as URLSearchParams) ?? null, auth: new Headers(init.headers).get('authorization') });
    return Response.json(init.method === 'POST' ? token : answers[url]);
  });
  return calls;
}

/** Cookies as a browser would keep them. */
class Browser {
  jar = new Map<string, string>();
  constructor(private ip = '203.0.113.5') {}
  async go(handler: typeof start, provider: string, query = '') {
    const req = new Request(`${APP}/api/auth/oauth/${provider}${query}`, { headers: { cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '), 'cf-connecting-ip': this.ip } });
    const res = await handler(req, { params: Promise.resolve({ provider }) });
    for (const c of res.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(c)!;
      if (/Max-Age=0/.test(c)) this.jar.delete(name!);
      else this.jar.set(name!, value!);
    }
    return res;
  }
  async signIn(provider: OAuthProvider, query = '') {
    const to = new URL((await this.go(start, provider, query)).headers.get('location')!);
    return (await this.go(callback, provider, `/callback?code=abc&state=${to.searchParams.get('state')}`)).headers.get('location');
  }
  get user() {
    return getSessionContext(db, this.jar.get('qs_session'))?.user;
  }
}

describe('starting a login', () => {
  it.each([
    ['google', 'https://accounts.google.com/o/oauth2/v2/auth', 'openid email profile'],
    ['microsoft', 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize', 'openid email profile'],
    ['github', 'https://github.com/login/oauth/authorize', 'read:user user:email'],
    ['kakao', 'https://kauth.kakao.com/oauth/authorize', 'account_email,profile_nickname'],
  ])('%s: sends the browser to the provider with state and PKCE', async (provider, endpoint, scope) => {
    const res = await new Browser().go(start, provider);
    const to = new URL(res.headers.get('location')!);
    expect(res.status).toBe(303);
    expect(to.origin + to.pathname).toBe(endpoint);
    expect(Object.fromEntries(to.searchParams)).toMatchObject({ client_id: `${provider}-id`, redirect_uri: `${APP}/api/auth/oauth/${provider}/callback`, response_type: 'code', scope, code_challenge_method: 'S256' });
    expect(to.searchParams.get('state')!.length).toBeGreaterThanOrEqual(43);
    expect(to.href).not.toContain('secret');
    expect(res.headers.get('set-cookie')).toMatch(/^__Host-qs_oauth=[\w.-]+; Path=\/; Max-Age=600; HttpOnly; SameSite=Lax; Secure$/);
  });

  it('uses a single Microsoft tenant when one is set', async () => {
    vi.stubEnv('MICROSOFT_TENANT_ID', 'contoso-id');
    expect((await new Browser().go(start, 'microsoft')).headers.get('location')).toContain('login.microsoftonline.com/contoso-id/oauth2/v2.0/authorize');
  });

  it('answers without an error when a provider is not configured or unknown', async () => {
    for (const value of ['', '  ', 'replace-with-your-kakao-client-secret']) {
      vi.stubEnv('KAKAO_CLIENT_SECRET', value);
      for (const handler of [start, callback]) expect((await new Browser().go(handler, 'kakao', '?plan=pro')).headers.get('location')).toMatch(/^\/login\?.*error=oauth_unavailable$/);
    }
    for (const handler of [start, callback]) expect((await new Browser().go(handler, 'facebook')).status).toBe(404);
  });
});

describe('coming back', () => {
  it.each(OAUTH_PROVIDERS)('%s: the first login creates a user and workspace, the second finds them', async (provider) => {
    const calls = providers({ id: '42', email: 'Dana@Example.com' });
    const b = new Browser();
    b.jar.set('lang', 'ko');
    expect(await b.signIn(provider)).toBe('/dashboard');
    expect(b.user).toMatchObject({ email: 'dana@example.com', name: 'Dana Kim', locale: 'ko', role: 'owner', password_hash: NO_PASSWORD });
    expect(db.prepare('SELECT name, plan FROM workspaces').all()).toEqual([{ name: 'Dana Kim', plan: 'free' }]);
    expect([...b.jar.keys()].sort()).toEqual(['lang', 'qs_session']);

    const body = Object.fromEntries(calls[0]!.body!);
    expect(body).toMatchObject({ grant_type: 'authorization_code', code: 'abc', client_id: `${provider}-id`, client_secret: `${provider}-secret`, redirect_uri: `${APP}/api/auth/oauth/${provider}/callback` });
    expect(calls.slice(1).every((c) => c.auth === 'Bearer tok')).toBe(true);

    // The address changed at the provider: still the same person.
    providers({ id: '42', email: 'new@example.com' });
    const again = new Browser();
    await again.signIn(provider);
    expect(again.user!.id).toBe(b.user!.id);
    expect(count(db, 'users')).toBe(1);
  });

  it('proves possession of the verifier behind the challenge', async () => {
    const calls = providers({ id: '1', email: 'a@example.com' });
    const b = new Browser();
    const to = new URL((await b.go(start, 'google')).headers.get('location')!);
    await b.go(callback, 'google', `/callback?code=abc&state=${to.searchParams.get('state')}`);
    expect(createHash('sha256').update(calls[0]!.body!.get('code_verifier')!).digest('base64url')).toBe(to.searchParams.get('code_challenge'));
  });

  it('leads to the billing page when a paid plan was chosen, and ignores anything else', async () => {
    providers({ id: '1', email: 'a@example.com' });
    expect(await new Browser().signIn('google', '?plan=business')).toBe('/dashboard/billing?plan=business');
    expect(await new Browser().signIn('google', '?plan=//evil.example')).toBe('/dashboard');
  });

  it('refuses a wrong, missing, foreign or reused state without asking the provider', async () => {
    const calls = providers({ id: '1', email: 'a@example.com' });
    const b = new Browser();
    const state = async (provider: string) => new URL((await b.go(start, provider)).headers.get('location')!).searchParams.get('state');
    const back = async (who: Browser, provider: string, query: string) => (await who.go(callback, provider, `/callback?${query}`)).headers.get('location');
    const failed = '/login?error=oauth_failed';

    await state('google');
    expect(await back(b, 'google', 'code=abc&state=wrong')).toBe(failed);
    await state('google');
    expect(await back(b, 'google', 'code=abc')).toBe(failed);
    // Another browser (login CSRF), and a state issued for another provider.
    expect(await back(new Browser(), 'google', `code=abc&state=${await state('google')}`)).toBe(failed);
    expect(await back(b, 'github', `code=abc&state=${await state('google')}`)).toBe(failed);
    // A cookie that was not issued by this server.
    b.jar.set('__Host-qs_oauth', seal('x'.repeat(40), 'oauth-state', { provider: 'google', state: 's', verifier: 'v', plan: null }, Date.now() + 1e6));
    expect(await back(b, 'google', 'code=abc&state=s')).toBe(failed);
    expect(calls).toEqual([]);

    const good = await state('google');
    expect(await back(b, 'google', `code=abc&state=${good}`)).toBe('/dashboard');
    expect(await back(b, 'google', `code=abc&state=${good}`)).toBe(failed);
  });

  it('reports a cancelled login, a refused code and a provider that is down', async () => {
    providers({ id: '1', email: 'a@example.com' }, { error: 'bad_verification_code' });
    const b = new Browser();
    const to = new URL((await b.go(start, 'kakao')).headers.get('location')!);
    expect((await b.go(callback, 'kakao', `/callback?error=access_denied&state=${to.searchParams.get('state')}`)).headers.get('location')).toBe('/login?error=oauth_cancelled');
    expect(await b.signIn('github')).toBe('/login?error=oauth_failed');
    vi.stubGlobal('fetch', async () => new Response('', { status: 503 }));
    expect(await b.signIn('google')).toBe('/login?error=oauth_failed');
    expect(count(db, 'users')).toBe(0);
  });

  it('needs an address to create an account, and respects closed registration', async () => {
    providers({ id: '1' });
    for (const p of OAUTH_PROVIDERS) expect(await new Browser().signIn(p)).toBe('/login?error=oauth_email_missing');
    // GitHub: an address the user has not confirmed is not used.
    providers({ id: '1', email: 'a@example.com', verified: false });
    await new Browser().signIn('github');
    expect(count(db, 'users', 'email = ?', 'a@example.com')).toBe(0);

    vi.stubEnv('ALLOW_SIGNUP', 'false');
    providers({ id: '7', email: 'b@example.com' });
    expect(await new Browser().signIn('google')).toBe('/login?error=signup_disabled');
  });

  it('is limited per IP', async () => {
    providers({ id: '1', email: 'a@example.com' });
    for (let i = 0; i < LIMITS.oauthIp[0]; i++) await new Browser().signIn('google');
    expect(await new Browser().signIn('google')).toBe('/login?error=rate_limited');
    expect(await new Browser('203.0.113.6').signIn('google')).toBe('/dashboard');
  });
});

describe('an account with the same address', () => {
  const LINK = '__Host-qs_oauth_link';

  it.each(OAUTH_PROVIDERS)('%s: is not opened by a matching address; one normal login connects the two', async (provider) => {
    const t = await makeTenant(db);
    providers({ id: '42', email: t.user.email });
    const b = new Browser();
    expect(await b.signIn(provider)).toBe('/login');
    expect(b.user).toBeUndefined();
    expect(readLink(db, b.jar.get(LINK))).toMatchObject({ provider, email: t.user.email });
    expect(count(db, 'oauth_accounts')).toBe(0);

    // What the login form does once the password was right.
    const user = await login(db, t.user.email, 'correct horse battery');
    expect(completeLink(db, user.id, b.jar.get(LINK))).toBe(true);
    expect(count(db, 'audit_logs', `action = 'account.login_connected' AND workspace_id = ?`, t.workspace.id)).toBe(1);

    const later = new Browser();
    expect(await later.signIn(provider)).toBe('/dashboard');
    expect(later.user!.id).toBe(t.user.id);
    // The password still works.
    expect((await login(db, t.user.email, 'correct horse battery')).id).toBe(t.user.id);
  });

  it('connects nothing to another user, after ten minutes, or from a forged cookie', async () => {
    const [victim, other] = [await makeTenant(db), await makeTenant(db)];
    providers({ id: '42', email: victim.user.email });
    const b = new Browser();
    await b.signIn('microsoft');
    const sealed = b.jar.get(LINK)!;
    expect(completeLink(db, other.user.id, sealed)).toBe(false);
    expect(completeLink(db, victim.user.id, sealed, Date.now() + 601_000)).toBe(false);
    expect(completeLink(db, victim.user.id, `${sealed.slice(0, -2)}xx`)).toBe(false);
    for (const junk of [undefined, '', 'a', 'a.b', 'a.b.c']) expect(completeLink(db, victim.user.id, junk)).toBe(false);
    expect(count(db, 'oauth_accounts')).toBe(0);
  });

  it('joins two providers at once only when both confirmed the address', async () => {
    providers({ id: '1', email: 'dana@example.com' });
    const b = new Browser();
    await b.signIn('google');
    const github = new Browser();
    expect(await github.signIn('github')).toBe('/dashboard');
    expect(github.user!.id).toBe(b.user!.id);

    // Microsoft does not confirm addresses. Logging in with Google in the same browser connects it.
    const ms = new Browser();
    expect(await ms.signIn('microsoft')).toBe('/login');
    expect(await ms.signIn('google')).toBe('/dashboard');
    expect(ms.jar.has(LINK)).toBe(false);
    const again = new Browser();
    expect(await again.signIn('microsoft')).toBe('/dashboard');
    expect(again.user!.id).toBe(b.user!.id);
    expect(count(db, 'users')).toBe(1);
  });

  it('is not taken over through an account that was opened with an unconfirmed address', async () => {
    providers({ id: '66', email: 'victim@example.com' });
    await new Browser().signIn('microsoft');
    providers({ id: '1', email: 'victim@example.com' });
    const owner = new Browser();
    expect(await owner.signIn('google')).toBe('/login');
    expect(owner.user).toBeUndefined();
  });

  it('has no password when it was created by a provider', async () => {
    providers({ id: '1', email: 'dana@example.com' });
    await new Browser().signIn('google');
    for (const p of ['', NO_PASSWORD, 'correct horse battery']) await expectCode(() => login(db, 'dana@example.com', p), 'invalid_credentials');
  });
});

describe('buttons', () => {
  const html = (locale: 'en' | 'ko' | 'ja' | 'es', plan: string | null = null) => renderToStaticMarkup(createElement(SocialLogin, { d: getDict(locale), locale, plan }));

  it('puts Kakao first in Korean and last elsewhere', () => {
    expect(offeredProviders('ko')).toEqual(['kakao', 'google', 'microsoft', 'github']);
    for (const l of ['en', 'ja', 'es'] as const) expect(offeredProviders(l)).toEqual(['google', 'microsoft', 'github', 'kakao']);
    expect(html('ko')).toContain('카카오 로그인');
    expect(html('en', 'pro')).toContain('href="/api/auth/oauth/google?plan=pro"');
  });

  it('shows only configured providers, and nothing at all without any', () => {
    vi.stubEnv('GOOGLE_CLIENT_ID', '');
    vi.stubEnv('KAKAO_CLIENT_SECRET', '');
    expect(offeredProviders('ko')).toEqual(['microsoft', 'github']);
    vi.stubEnv('MICROSOFT_CLIENT_ID', '');
    vi.stubEnv('GITHUB_CLIENT_ID', '');
    expect(html('ko')).toBe('');
  });

  it('warns about a half-finished setup only', () => {
    const about = (env: Record<string, string>) => validateEnv(env).filter((w) => w.includes('login button'));
    expect(about({})).toEqual([]);
    expect(about({ GOOGLE_CLIENT_ID: 'a', GOOGLE_CLIENT_SECRET: 'b' })).toEqual([]);
    expect(about({ GOOGLE_CLIENT_ID: 'a' })).toEqual(['GOOGLE_CLIENT_SECRET is not set; the google login button is hidden.']);
  });
});

describe('sealed values', () => {
  it('open only with the same secret and purpose, unchanged and in time', () => {
    const secret = getSecret(db);
    const s = seal(secret, 'a', { x: 1 }, 1000);
    expect(openSealed(secret, 'a', s, 999)).toEqual({ x: 1 });
    expect(openSealed(secret, 'a', s, 1000)).toBeNull();
    expect(openSealed(secret, 'b', s, 999)).toBeNull();
    expect(openSealed(`${secret}x`, 'a', s, 999)).toBeNull();
    expect(openSealed(secret, 'a', `x${s}`, 999)).toBeNull();
  });
});
