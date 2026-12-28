import { isOAuthProvider, oauthConfigured, startOAuth } from '@/lib/auth/oauth';
import { hostCookie, httpOnlyCookie } from '@/lib/cookies';
import { getDb } from '@/lib/db';
import { seeOther } from '@/lib/http';
import { authPath, paidPlan } from '@/lib/plans';
import { OAUTH_COOKIE_SEC, OAUTH_STATE_COOKIE } from '@/lib/services/oauth';
import { getSecret, seal } from '@/lib/tokens';

export interface OAuthState {
  provider: string;
  state: string;
  verifier: string;
  plan: string | null;
}

/** Sends the visitor to the provider. The random state stays in a cookie, so only this browser can finish the login. */
export async function GET(req: Request, { params }: { params: Promise<{ provider: string }> }) {
  const { provider } = await params;
  if (!isOAuthProvider(provider)) return new Response('Not found', { status: 404 });
  const plan = paidPlan(new URL(req.url).searchParams.get('plan'));
  if (!oauthConfigured(provider)) return seeOther(authPath('/login', plan, 'oauth_unavailable'));

  const { url, state, verifier } = startOAuth(provider);
  const value: OAuthState = { provider, state, verifier, plan };
  const res = seeOther(url);
  res.headers.append('Set-Cookie', httpOnlyCookie(hostCookie(OAUTH_STATE_COOKIE), seal(getSecret(getDb()), 'oauth-state', value, Date.now() + OAUTH_COOKIE_SEC * 1000), OAUTH_COOKIE_SEC));
  return res;
}
