import { getDb } from '@/lib/db';
import { attempt, type ErrorCode } from '@/lib/errors';
import { parseFormData, readBodyCapped, seeOther } from '@/lib/http';
import { clientIp, hit } from '@/lib/rate-limit';
import { parseQuoteToken } from '@/lib/tokens';
import { acceptQuote } from '@/lib/services/portal';

export const dynamic = 'force-dynamic';

/** Signature PNG (≤256 KB, base64-inflated) plus form fields. */
const BODY_CAP = 512 * 1024;

/** Accept & Sign endpoint. Authorised solely by the magic-link token in the path. */
export async function POST(req: Request, ctx: { params: Promise<{ token: string }> }) {
  const { token } = await ctx.params;
  const parsed = parseQuoteToken(token);
  if (!parsed) return Response.json({ error: 'link_invalid' }, { status: 404 });

  const fail = (code: ErrorCode) => seeOther(`/q/${token}?error=${code}${code === 'already_accepted' ? '' : '#sign'}`);
  const db = getDb();
  const ip = clientIp(req.headers);
  // Both limits are always charged: one IP cannot hammer many quotes, and one quote cannot be hammered from many IPs.
  const byIp = hit(db, 'signIp', ip);
  const byQuote = hit(db, 'signQuote', parsed.quoteId);
  if (!byIp.ok || !byQuote.ok) return fail('rate_limited');

  const body = await readBodyCapped(req, BODY_CAP);
  if (!body) return fail('signature_invalid');
  const form = await parseFormData(body, req.headers.get('content-type'));
  if (!form) return fail('invalid_input');

  const result = await attempt(() =>
    acceptQuote(db, {
      token,
      revision: Number(form.get('revision')),
      addonIds: form.getAll('addon').filter((v): v is string => typeof v === 'string'),
      signerName: form.get('signerName'),
      signerTitle: form.get('signerTitle'),
      kind: form.get('signatureKind'),
      signatureData: form.get('signatureData'),
      typedSignature: form.get('typedSignature'),
      consent: form.get('consent') === 'on',
      ip,
      userAgent: req.headers.get('user-agent'),
    }),
  );
  return result.ok ? seeOther(`/q/${token}/certificate?ok=signed`) : fail(result.code);
}
