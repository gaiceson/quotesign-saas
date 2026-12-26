import { getDb } from '@/lib/db';
import { attempt, type ErrorCode } from '@/lib/errors';
import { parseFormData, readBodyCapped, seeOther } from '@/lib/http';
import { clientIp, hit } from '@/lib/rate-limit';
import { parseQuoteToken } from '@/lib/tokens';
import { requestRevision } from '@/lib/services/portal';

export const dynamic = 'force-dynamic';

/** Request Revision endpoint. Authorised solely by the magic-link token in the path. */
export async function POST(req: Request, ctx: { params: Promise<{ token: string }> }) {
  const { token } = await ctx.params;
  const parsed = parseQuoteToken(token);
  if (!parsed) return Response.json({ error: 'link_invalid' }, { status: 404 });

  const fail = (code: ErrorCode) => seeOther(`/q/${token}?error=${code}`);
  const db = getDb();
  const ip = clientIp(req.headers);
  const byIp = hit(db, 'revisionIp', ip);
  const byQuote = hit(db, 'revisionQuote', parsed.quoteId);
  if (!byIp.ok || !byQuote.ok) return fail('rate_limited');

  const body = await readBodyCapped(req, 64 * 1024);
  if (!body) return fail('invalid_input');
  const form = await parseFormData(body, req.headers.get('content-type'));
  if (!form) return fail('invalid_input');

  const result = await attempt(() => requestRevision(db, { token, comment: form.get('comment'), author: form.get('author'), ip }));
  return result.ok ? seeOther(`/q/${token}?ok=revision`) : fail(result.code);
}
