/**
 * Reads a request body into memory, aborting as soon as it exceeds `cap`
 * bytes. Unlike `request.formData()`, this bounds memory even when the client
 * lies about (or omits) Content-Length. Returns null when the cap is exceeded.
 */
export async function readBodyCapped(req: Request, cap: number): Promise<Uint8Array | null> {
  const declared = Number(req.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > cap) return null;
  const reader = req.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** Parses an already-buffered multipart/urlencoded body. Returns null if it is malformed. */
export async function parseFormData(body: Uint8Array, contentType: string | null): Promise<FormData | null> {
  try {
    return await new Response(Buffer.from(body), { headers: { 'content-type': contentType ?? '' } }).formData();
  } catch {
    return null;
  }
}

/**
 * True unless a state-changing request provably comes from one of QuoteSign's
 * own pages. Browsers that send `Sec-Fetch-Site` must say `same-origin`
 * (sibling subdomains host other apps and do not count). Older browsers must
 * send an `Origin` equal to the app's own origin, scheme and port included;
 * the client pages use `Referrer-Policy: same-origin` so that they do. A
 * request that states neither is refused: nothing but a script sends one, and a
 * script has no business signing.
 */
export function isCrossSiteRequest(req: Request, appOrigin: string): boolean {
  const site = req.headers.get('sec-fetch-site');
  if (site) return site !== 'same-origin';
  return req.headers.get('origin') !== appOrigin;
}

/** 303 See Other with a same-origin relative Location (immune to Host/APP_URL mismatches). */
export function seeOther(path: string): Response {
  return new Response(null, { status: 303, headers: { Location: path, 'Cache-Control': 'no-store' } });
}

/** RFC 5987 Content-Disposition for arbitrary (e.g. Korean) filenames. */
export function attachment(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}
