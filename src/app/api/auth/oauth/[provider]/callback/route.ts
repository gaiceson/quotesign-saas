import type { OAuthState } from '../route';
import { fetchOAuthProfile, isOAuthProvider, oauthConfigured } from '@/lib/auth/oauth';
import { hostCookie, httpOnlyCookie, readCookie } from '@/lib/cookies';
import { getDb } from '@/lib/db';
import { attempt, type ErrorCode } from '@/lib/errors';
import { seeOther } from '@/lib/http';
import { LEGACY_LOCALE_COOKIE, LOCALE_COOKIE } from '@/lib/i18n/config';
import { authPath, homePath, paidPlan } from '@/lib/plans';
import { clientIp, hit } from '@/lib/rate-limit';
import { createSession, SESSION_COOKIE, SESSION_TTL_MS } from '@/lib/services/auth';
import { completeLink, loginWithProvider, OAUTH_COOKIE_SEC, OAUTH_LINK_COOKIE, OAUTH_STATE_COOKIE, sealLink } from '@/lib/services/oauth';
import { getSecret, openSealed } from '@/lib/tokens';
import { toLocale } from '@/lib/validate';

/** The provider sends the visitor back here with a one-time code. */
export async function GET(req: Request, { params }: { params: Promise<{ provider: string }> }) {
  const { provider } = await params;
  if (!isOAuthProvider(provider)) return new Response('Not found', { status: 404 });

  const db = getDb();
  const query = new URL(req.url).searchParams;
  const stateCookie = hostCookie(OAUTH_STATE_COOKIE);
  const linkCookie = hostCookie(OAUTH_LINK_COOKIE);
  const saved = openSealed<OAuthState>(getSecret(db), 'oauth-state', readCookie(req, stateCookie));
  const plan = paidPlan(saved?.plan);

  /** Every answer ends this attempt: the state can be used once. */
  const answer = (path: string, ...cookies: string[]) => {
    const res = seeOther(path);
    for (const c of [httpOnlyCookie(stateCookie, '', 0), ...cookies]) res.headers.append('Set-Cookie', c);
    return res;
  };
  const fail = (code: ErrorCode) => answer(authPath('/login', plan, code));

  if (!oauthConfigured(provider)) return fail('oauth_unavailable');
  if (!saved || saved.provider !== provider || saved.state !== query.get('state')) return fail('oauth_failed');
  if (query.get('error')) return fail(['access_denied', 'user_cancelled_login'].includes(query.get('error')!) ? 'oauth_cancelled' : 'oauth_failed');
  const code = query.get('code');
  if (!code || code.length > 4096) return fail('oauth_failed');
  if (!hit(db, 'oauthIp', clientIp(req.headers)).ok) return fail('rate_limited');

  const res = await attempt(async () => {
    const profile = await fetchOAuthProfile(provider, code, saved.verifier);
    const locale = toLocale(readCookie(req, LOCALE_COOKIE) ?? readCookie(req, LEGACY_LOCALE_COOKIE));
    return loginWithProvider(db, provider, profile, { locale });
  });
  if (!res.ok) return fail(res.code);
  // The login page explains what to do, and connects the two after the next login.
  if (res.value.kind === 'link_required') return answer(authPath('/login', plan), httpOnlyCookie(linkCookie, sealLink(db, res.value.link), OAUTH_COOKIE_SEC));

  completeLink(db, res.value.userId, readCookie(req, linkCookie));
  const { token } = createSession(db, res.value.userId);
  return answer(homePath(plan), httpOnlyCookie(linkCookie, '', 0), httpOnlyCookie(SESSION_COOKIE, token, Math.floor(SESSION_TTL_MS / 1000)));
}
