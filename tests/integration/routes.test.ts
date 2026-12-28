import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as revise } from '@/app/api/q/[token]/revision/route';
import { POST as sign } from '@/app/api/q/[token]/sign/route';
import { setDbForTests, type Db } from '@/lib/db';
import { isCrossSiteRequest } from '@/lib/http';
import { LIMITS } from '@/lib/rate-limit';
import { updateQuote } from '@/lib/services/quotes';
import { createSession } from '@/lib/services/auth';
import { getSecret, signQuoteToken } from '@/lib/tokens';
import { GET as switchLanguage } from '@/app/api/lang/route';
import { count, detailOf, makeScenario, NOW, quoteInput, SIGNATURE, testDb, type Scenario } from '../helpers';

const APP = 'https://quotesign.aiautodeck.com';
const HOST = 'quotesign.aiautodeck.com';

let db: Db;
let s: Scenario;
beforeEach(async () => {
  // The routes read the real clock; the fixture quote is valid until 2027-04-09.
  vi.useFakeTimers({ now: NOW + 3_600_000, toFake: ['Date'] });
  db = testDb();
  setDbForTests(db);
  vi.stubEnv('APP_URL', APP);
  s = await makeScenario(db);
});
afterEach(() => {
  vi.useRealTimers();
  setDbForTests(undefined);
  vi.unstubAllEnvs();
});

const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin', origin: APP };

function post(kind: 'sign' | 'revision', token: string, fields: Record<string, string>, headers: Record<string, string> = SAME_ORIGIN, ip = '198.51.100.24') {
  const req = new Request(`${APP}/api/q/${token}/${kind}`, {
    method: 'POST',
    headers: { host: HOST, 'cf-connecting-ip': ip, 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(fields).toString(),
  });
  return (kind === 'sign' ? sign : revise)(req, { params: Promise.resolve({ token }) });
}

const signFields = (patch: Record<string, string> = {}) => ({ revision: '1', signerName: 'Jordan Lee', signerTitle: 'COO', signatureKind: 'drawn', signatureData: SIGNATURE, consent: 'on', ...patch });
const status = () => detailOf(db, s).quote.status;
/** Rate-limit counters touched by the client endpoints (the quote's own email allowance is not one of them). */
const keys = () => (db.prepare(`SELECT key FROM rate_limits WHERE key NOT LIKE 'quoteEmail:%' ORDER BY key`).all() as { key: string }[]).map((r) => r.key);

describe('isCrossSiteRequest', () => {
  const req = (headers: Record<string, string>) => new Request(`${APP}/api/x`, { method: 'POST', headers: { host: HOST, ...headers } });

  it.each([
    [{ 'sec-fetch-site': 'same-origin' }, false],
    // A user-initiated navigation is not a form posted by one of our pages.
    [{ 'sec-fetch-site': 'none' }, true],
    [{ 'sec-fetch-site': 'cross-site' }, true],
    // Other apps live on sibling subdomains; they are not QuoteSign.
    [{ 'sec-fetch-site': 'same-site' }, true],
    // Sec-Fetch-Site wins over a spoofable or stripped Origin.
    [{ 'sec-fetch-site': 'cross-site', origin: APP }, true],
    [{ 'sec-fetch-site': 'same-origin', origin: 'null' }, false],
    // Older browsers: Origin only.
    [{ origin: APP }, false],
    [{ origin: 'https://evil.example' }, true],
    [{ origin: 'https://doccollect.aiautodeck.com' }, true],
    [{ origin: 'not a url' }, true],
    [{ origin: 'http://quotesign.aiautodeck.com' }, true],
    [{ origin: `${APP}:8443` }, true],
    [{ origin: `${APP}/` }, true],
    // Sandboxed and no-referrer pages post with "Origin: null"; scripts and curl send nothing at all.
    [{ origin: 'null' }, true],
    [{}, true],
  ])('%j → %s', (headers, expected) => {
    expect(isCrossSiteRequest(req(headers as Record<string, string>), APP)).toBe(expected);
  });

  it('does not take the request’s own Host or X-Forwarded-Host as proof of where it came from', () => {
    expect(isCrossSiteRequest(req({ origin: 'http://localhost:3902', host: 'localhost:3902' }), APP)).toBe(true);
    expect(isCrossSiteRequest(req({ origin: 'https://public.example', 'x-forwarded-host': 'public.example', host: '127.0.0.1:3902' }), APP)).toBe(true);
    expect(isCrossSiteRequest(req({ origin: 'http://localhost:3902' }), 'http://localhost:3902')).toBe(false);
  });
});

describe('POST /api/q/[token]/sign', () => {
  it('signs from the signing page and records the Cloudflare client IP', async () => {
    const res = await post('sign', s.token, signFields());
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`/q/${s.token}/certificate?ok=signed`);
    expect(detailOf(db, s).signature).toMatchObject({ signer_name: 'Jordan Lee', ip: '198.51.100.24' });
  });

  it.each([
    ['another site', { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' }],
    ['a sibling subdomain', { 'sec-fetch-site': 'same-site', origin: 'https://other.aiautodeck.com' }],
    ['another origin, on a browser without Sec-Fetch-Site', { origin: 'https://evil.example' }],
    ['a sandboxed page', { origin: 'null' }],
    ['a script that states no origin', {}],
  ])('refuses a form posted from %s before doing anything else', async (_label, headers) => {
    const res = await post('sign', s.token, signFields(), headers);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'cross_site' });
    expect(status()).toBe('sent');
    expect(keys()).toEqual([]);
  });

  it('signs from an older browser that only sends Origin', async () => {
    const res = await post('sign', s.token, signFields(), { origin: APP });
    expect(res.headers.get('location')).toBe(`/q/${s.token}/certificate?ok=signed`);
    expect(status()).toBe('accepted');
  });

  it('refuses to sign once the quote has expired, whatever day the tests run', async () => {
    vi.setSystemTime(Date.UTC(2027, 3, 10, 0, 0, 1));
    const res = await post('sign', s.token, signFields());
    expect(res.headers.get('location')).toContain('error=quote_expired');
    expect(status()).toBe('sent');
  });

  it('answers 404 for a link that does not resolve, without spending the quote’s allowance', async () => {
    const forged = `${s.quoteId}.${'A'.repeat(43)}`;
    const res = await post('sign', forged, signFields());
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'link_invalid' });
    expect(keys()).toEqual(['signIp:198.51.100.24']);
  });

  it('cannot be used to lock the real client out with guessed or revoked links', async () => {
    const revoked = signQuoteToken(getSecret(db), s.quoteId, 99);
    for (let i = 0; i < LIMITS.signQuote[0] + 5; i++) {
      const res = await post('sign', i % 2 ? revoked : `${s.quoteId}.${'B'.repeat(43)}`, signFields(), SAME_ORIGIN, `203.0.113.${i}`);
      expect(res.status).toBe(404);
    }
    expect(count(db, 'rate_limits', `key LIKE 'signQuote:%'`)).toBe(0);
    expect((await post('sign', s.token, signFields())).headers.get('location')).toContain('/certificate?ok=signed');
    expect(status()).toBe('accepted');
  });

  it('limits attempts per quote across IPs and per IP across quotes', async () => {
    const bad = signFields({ signerName: '' });
    for (let i = 0; i < LIMITS.signQuote[0]; i++) expect((await post('sign', s.token, bad, SAME_ORIGIN, `203.0.113.${i}`)).headers.get('location')).toContain('error=signer_required');
    expect((await post('sign', s.token, signFields(), SAME_ORIGIN, '203.0.113.200')).headers.get('location')).toContain('error=rate_limited');
    expect(status()).toBe('sent');

    const other = await makeScenario(db);
    for (let i = 0; i < LIMITS.signIp[0]; i++) await post('sign', `${other.quoteId}.${'C'.repeat(43)}`, bad, SAME_ORIGIN, '192.0.2.77');
    expect((await post('sign', other.token, signFields(), SAME_ORIGIN, '192.0.2.77')).headers.get('location')).toContain('error=rate_limited');
    expect(detailOf(db, other).quote.status).toBe('sent');
  });

  it('sends the client back to review when the quote changed after the page was loaded', async () => {
    updateQuote(db, s.workspace, s.actor, s.quoteId, quoteInput({ taxRate: '5' }), {});
    const res = await post('sign', s.token, signFields({ revision: '1' }));
    expect(res.headers.get('location')).toBe(`/q/${s.token}?error=quote_changed#sign`);
    expect(status()).toBe('sent');
  });

  it('rejects an unparseable body', async () => {
    const res = await post('sign', s.token, signFields(), { ...SAME_ORIGIN, 'content-type': 'multipart/form-data; boundary=missing' });
    expect(res.headers.get('location')).toContain('error=invalid_input');
  });
});

describe('POST /api/q/[token]/revision', () => {
  it('records a revision request from the quote page', async () => {
    const res = await post('revision', s.token, { revision: '1', comment: 'Please split phase two.', author: 'Jordan' });
    expect(res.headers.get('location')).toBe(`/q/${s.token}?ok=revision`);
    expect(status()).toBe('revision_requested');
    expect(detailOf(db, s).revisions[0]).toMatchObject({ comment: 'Please split phase two.', ip: '198.51.100.24' });
  });

  it('refuses a cross-site post and an unknown link without recording anything', async () => {
    expect((await post('revision', s.token, { revision: '1', comment: 'Spam' }, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await post('revision', `${s.quoteId}.${'D'.repeat(43)}`, { revision: '1', comment: 'Spam' })).status).toBe(404);
    expect(status()).toBe('sent');
    expect(count(db, 'quote_revisions')).toBe(0);
    expect(keys()).toEqual(['revisionIp:198.51.100.24']);
  });

  it('refuses a comment written against a version the client is no longer looking at', async () => {
    updateQuote(db, s.workspace, s.actor, s.quoteId, quoteInput({ taxRate: '5' }), {});
    const res = await post('revision', s.token, { revision: '1', comment: 'Too expensive' });
    expect(res.headers.get('location')).toBe(`/q/${s.token}?error=quote_changed`);
    expect(count(db, 'quote_revisions')).toBe(0);
  });

  it('limits requests per quote', async () => {
    for (let i = 0; i < LIMITS.revisionQuote[0]; i++) await post('revision', s.token, { revision: '1', comment: '' }, SAME_ORIGIN, `203.0.113.${i}`);
    expect((await post('revision', s.token, { revision: '1', comment: 'Real one' }, SAME_ORIGIN, '203.0.113.99')).headers.get('location')).toContain('error=rate_limited');
  });
});

describe('GET /api/lang', () => {
  const visit = (query: string) => switchLanguage(new Request(`${APP}/api/lang?${query}`, { headers: { cookie: `qs_session=${session}` } }));
  let session: string;
  beforeEach(() => {
    session = createSession(db, s.user.id).token;
  });
  const userLocale = () => (db.prepare('SELECT locale FROM users WHERE id = ?').get(s.user.id) as { locale: string }).locale;

  it('sets the language cookie and returns to the page, without touching the account', async () => {
    const before = userLocale();
    const res = await visit('l=ko&next=/dashboard/quotes');
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/dashboard/quotes');
    expect(res.headers.get('set-cookie')).toMatch(/^lang=ko; Path=\/; Max-Age=31536000; SameSite=Lax; Secure$/);
    expect(userLocale()).toBe(before);
  });

  it.each(['en', 'ko', 'ja', 'es'])('accepts %s', async (l) => {
    expect((await visit(`l=${l}&next=/`)).headers.get('set-cookie')).toContain(`lang=${l};`);
  });

  it('ignores unknown languages and off-site return addresses', async () => {
    const res = await visit('l=fr&next=https://evil.example/');
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(res.headers.get('location')).toBe('/');
  });
});
