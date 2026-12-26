import { getDb } from '@/lib/db';
import { readLogo } from '@/lib/services/branding';
import { resolveQuote } from '@/lib/services/quotes';

export const dynamic = 'force-dynamic';

/** Brand logo for a client portal (Pro and Business). */
export async function GET(_req: Request, ctx: { params: Promise<{ token: string }> }) {
  const { token } = await ctx.params;
  const portal = resolveQuote(getDb(), token);
  const logo = portal ? readLogo(portal.workspace) : null;
  if (!logo) return new Response(null, { status: 404 });
  return new Response(new Uint8Array(logo.bytes), {
    headers: { 'Content-Type': logo.mime, 'Cache-Control': 'private, max-age=300', 'X-Content-Type-Options': 'nosniff' },
  });
}
