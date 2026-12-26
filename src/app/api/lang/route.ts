import { isLocale, LOCALE_COOKIE, safeNextPath } from '@/lib/i18n';
import { getAppUrl } from '@/lib/env';

/**
 * EN/KO toggle: stores the choice in a cookie and returns to the page the
 * visitor was on. A GET never changes account data; the language of
 * notification emails is set on the settings page.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const lang = url.searchParams.get('l');
  const headers = new Headers({ Location: safeNextPath(url.searchParams.get('next')), 'Cache-Control': 'no-store' });
  if (isLocale(lang)) {
    const secure = getAppUrl().startsWith('https://') ? '; Secure' : '';
    headers.append('Set-Cookie', `${LOCALE_COOKIE}=${lang}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`);
  }
  return new Response(null, { status: 303, headers });
}
