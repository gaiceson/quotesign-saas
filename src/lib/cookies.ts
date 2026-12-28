import { getAppUrl } from './env';

const secure = () => getAppUrl().startsWith('https://');

/**
 * Name of a short-lived cookie that carries login state. On HTTPS the `__Host-` prefix stops the
 * apps on sibling subdomains from planting one of their own.
 */
export function hostCookie(name: string): string {
  return secure() ? `__Host-${name}` : name;
}

export function readCookie(req: Request, name: string): string | undefined {
  const found = (req.headers.get('cookie') ?? '').split(/;\s*/).find((c) => c.startsWith(`${name}=`));
  return found?.slice(name.length + 1);
}

/** `Set-Cookie` value for an HttpOnly cookie; `maxAge` 0 removes it. Values must be cookie-safe (base64url, dots). */
export function httpOnlyCookie(name: string, value: string, maxAge: number): string {
  return `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure() ? '; Secure' : ''}`;
}
