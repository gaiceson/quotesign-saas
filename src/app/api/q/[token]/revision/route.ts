import { getDb } from '@/lib/db';
import { getAppUrl } from '@/lib/env';
import { attempt, type ErrorCode } from '@/lib/errors';
import { isCrossSiteRequest, parseFormData, readBodyCapped, seeOther } from '@/lib/http';
import { clientIp, hit } from '@/lib/rate-limit';
import { requestRevision } from '@/lib/services/portal';
import { resolveQuote } from '@/lib/services/quotes';

export const dynamic = 'force-dynamic';

/** Request Revision endpoint. Authorised solely by the magic-link token in the path. */
export async function POST(req: Request, ctx: { params: Promise<{ token: string }> }) {
  const { token } = await ctx.params;
  if (isCrossSiteRequest(req, getAppUrl())) return Response.json({ error: 'cross_site' }, { status: 403 });

  const fail = (code: ErrorCode) => seeOther(`/q/${encodeURIComponent(token)}?error=${code}`);
  const db = getDb();
  const ip = clientIp(req.headers);
  if (!hit(db, 'revisionIp', ip).ok) return fail('rate_limited');
  // Only a working link may spend the quote's own allowance.
  const portal = resolveQuote(db, token);
  if (!portal) return Response.json({ error: 'link_invalid' }, { status: 404 });
  if (!hit(db, 'revisionQuote', portal.quote.id).ok) return fail('rate_limited');

  const body = await readBodyCapped(req, 64 * 1024);
  if (!body) return fail('invalid_input');
  const form = await parseFormData(body, req.headers.get('content-type'));
  if (!form) return fail('invalid_input');

  const result = await attempt(() => requestRevision(db, { token, revision: Number(form.get('revision')), comment: form.get('comment'), author: form.get('author'), ip }));
  return result.ok ? seeOther(`/q/${token}?ok=revision`) : fail(result.code);
}
