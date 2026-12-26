import { getAuth } from '@/lib/auth/current';
import { getDb } from '@/lib/db';
import { isLocale, LOCALE_COOKIE, safeNextPath } from '@/lib/i18n';
import { getAppUrl } from '@/lib/env';

/**
 * EN/KO toggle: stores the choice in a cookie and returns to the page the
 * visitor was on. For a signed-in user it also becomes the language of the
 * notification emails they receive.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const lang = url.searchParams.get('l');
  const headers = new Headers({ Location: safeNextPath(url.searchParams.get('next')), 'Cache-Control': 'no-store' });
  if (isLocale(lang)) {
    const secure = getAppUrl().startsWith('https://') ? '; Secure' : '';
    headers.append('Set-Cookie', `${LOCALE_COOKIE}=${lang}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`);
    const auth = await getAuth();
    if (auth && auth.user.locale !== lang) getDb().prepare('UPDATE users SET locale = ? WHERE id = ?').run(lang, auth.user.id);
  }
  return new Response(null, { status: 303, headers });
}
