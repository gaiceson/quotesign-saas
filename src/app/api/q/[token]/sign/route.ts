import { getDb } from '@/lib/db';
import { getAppUrl } from '@/lib/env';
import { attempt, type ErrorCode } from '@/lib/errors';
import { isCrossSiteRequest, parseFormData, readBodyCapped, seeOther } from '@/lib/http';
import { clientIp, hit } from '@/lib/rate-limit';
import { acceptQuote } from '@/lib/services/portal';
import { resolveQuote } from '@/lib/services/quotes';

export const dynamic = 'force-dynamic';

/** Signature PNG (≤256 KB, base64-inflated) plus form fields. */
const BODY_CAP = 512 * 1024;

/** Accept & Sign endpoint. Authorised solely by the magic-link token in the path. */
export async function POST(req: Request, ctx: { params: Promise<{ token: string }> }) {
  const { token } = await ctx.params;
  // A signature must come from QuoteSign's own signing page, never from a form on another site.
  if (isCrossSiteRequest(req, getAppUrl())) return Response.json({ error: 'cross_site' }, { status: 403 });

  const fail = (code: ErrorCode) => seeOther(`/q/${encodeURIComponent(token)}?error=${code}${code === 'already_accepted' ? '' : '#sign'}`);
  const db = getDb();
  const ip = clientIp(req.headers);
  if (!hit(db, 'signIp', ip).ok) return fail('rate_limited');
  // Only a working link may spend the quote's own allowance: a revoked or guessed one cannot lock the client out.
  const portal = resolveQuote(db, token);
  if (!portal) return Response.json({ error: 'link_invalid' }, { status: 404 });
  if (!hit(db, 'signQuote', portal.quote.id).ok) return fail('rate_limited');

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
