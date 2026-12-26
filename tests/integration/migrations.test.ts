import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrate, type Db } from '@/lib/db';
import { MIGRATIONS } from '@/lib/db/schema';
import { CLIENT_LINK, retryPendingEmails } from '@/lib/email/send';
import { processBillingEvent } from '@/lib/billing/webhook';
import { getWorkspace, signup } from '@/lib/services/auth';
import { createQuote, getQuoteDetail, quoteLink, resolveQuote, updateQuote } from '@/lib/services/quotes';
import { recordView, requestRevision } from '@/lib/services/portal';
import { signQuoteToken, getSecret } from '@/lib/tokens';
import { NOW, quoteInput } from '../helpers';

const DAY = 86_400_000;
const T0 = NOW - 10 * DAY;
const QUOTE = 'q'.repeat(22);
const GONE = 'x'.repeat(22);

/** A database exactly as the first released version created it, with data in it. */
function releasedV1(extraDdl = ''): Db {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(MIGRATIONS[0] as string);
  if (extraDdl) db.exec(extraDdl);
  db.pragma('user_version = 1');

  const ws = db.prepare(`INSERT INTO workspaces (id, name, plan, plan_status, plan_expires_at, billing_customer_id, billing_subscription_id, billing_event_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  ws.run('ws_a', 'Alpha', 'pro', 'active', null, 'cust_a', 'sub_dup', T0, T0);
  // The first release did not stop one subscription from ending up on two workspaces.
  ws.run('ws_b', 'Beta', 'business', 'active', null, 'cust_b', extraDdl ? 'sub_b' : 'sub_dup', T0 + 1000, T0);
  ws.run('ws_c', 'Gamma', 'pro', 'canceling', T0 + 20 * DAY, 'cust_c', 'sub_c', T0 + 2000, T0);
  ws.run('ws_d', 'Delta', 'free', 'none', null, null, null, 0, T0);
  ws.run('ws_e', 'Epsilon', 'free', 'expired', null, 'cust_e', 'sub_e', T0 + 3000, T0);
  db.prepare(`INSERT INTO users (id, workspace_id, email, name, password_hash, created_at) VALUES ('u_a', 'ws_a', 'owner@alpha.example', 'Owner', 'x', ?)`).run(T0);
  db.prepare(
    `INSERT INTO quotes (id, workspace_id, number, title, client_name, client_company, client_email, currency, valid_until, status, sent_at, created_at, updated_at)
     VALUES (?, 'ws_a', 'Q-0001', 'Website redesign', 'Jordan Lee', 'Acme Inc.', 'jordan@acme.example', 'USD', '2027-04-09', 'viewed', ?, ?, ?)`,
  ).run(QUOTE, T0, T0, T0);
  db.prepare(`INSERT INTO quote_items (id, quote_id, workspace_id, kind, name, quantity_milli, unit_price, sort) VALUES ('i_1', ?, 'ws_a', 'line', 'Design', 1000, 100000, 0)`).run(QUOTE);
  db.prepare(`INSERT INTO quote_revisions (quote_id, workspace_id, author, comment, quote_revision, ip, created_at) VALUES (?, 'ws_a', 'Jordan', 'Earlier comment', 1, '198.51.100.24', ?)`).run(QUOTE, T0);

  const link = (id: string) => `https://quotesign.test/q/${signQuoteToken(getSecret(db), id, 1)}`;
  const mail = db.prepare(`INSERT INTO email_outbox (workspace_id, to_email, template, locale, subject, body, status, attempts, created_at) VALUES ('ws_a', ?, ?, 'en', 'Quote Q-0001', ?, ?, ?, ?)`);
  mail.run('jordan@acme.example', 'quote_sent', `Sign here:\n\n${link(QUOTE)}\n\nThanks`, 'sent', 1, T0);
  mail.run('jordan@acme.example', 'quote_sent', `Sign here:\n\n${link(QUOTE)}\n\nThanks`, 'logged', 0, T0);
  mail.run('jordan@acme.example', 'quote_sent', `Sign here:\n\n${link(QUOTE)}\n\nThanks`, 'failed', 1, NOW - DAY);
  mail.run('jordan@acme.example', 'quote_signed_copy', `Your copy:\n\n${link(QUOTE)}/certificate\n`, 'queued', 0, NOW - DAY);
  mail.run('casey@gone.example', 'quote_sent', `Sign here:\n\n${link(GONE)}\n`, 'failed', 1, NOW - DAY);
  mail.run('owner@alpha.example', 'quote_viewed', 'Opened: https://quotesign.test/dashboard/quotes/abc', 'failed', 1, NOW - DAY);
  return db;
}

const columns = (db: Db, table: string) => (db.pragma(`table_info(${table})`) as { name: string }[]).map((c) => c.name);
const outbox = (db: Db) => db.prepare('SELECT id, template, status, error, body, quote_id, recipient_gen FROM email_outbox ORDER BY id').all() as { id: number; template: string; status: string; error: string | null; body: string; quote_id: string | null; recipient_gen: number | null }[];
const LINK = /\/q\/[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}/;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('upgrading a database created by the first release', () => {
  it('keeps the first migration exactly as released', () => {
    const first = MIGRATIONS[0] as string;
    expect(typeof first).toBe('string');
    // Everything added since lives in later migrations: installations that ran this one never run it again.
    for (const later of ['recipient_gen', 'billing_subscriptions', 'idx_workspaces_subscription', 'idx_outbox_quote']) expect(first).not.toContain(later);
    expect(first).not.toMatch(/email_outbox \([^;]*quote_id/s);
  });

  it('adds what later versions need and leaves existing rows usable', () => {
    const db = releasedV1();
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length);
    expect(columns(db, 'quotes')).toContain('recipient_gen');
    expect(columns(db, 'quote_revisions')).toContain('recipient_gen');
    expect(columns(db, 'email_outbox')).toEqual(expect.arrayContaining(['quote_id', 'recipient_gen']));
    expect(db.prepare('SELECT recipient_gen, status, title FROM quotes WHERE id = ?').get(QUOTE)).toEqual({ recipient_gen: 1, status: 'viewed', title: 'Website redesign' });
    expect(db.prepare('SELECT recipient_gen, comment FROM quote_revisions').get()).toEqual({ recipient_gen: 1, comment: 'Earlier comment' });
    expect(db.pragma('foreign_key_check')).toEqual([]);
    // Running it again changes nothing.
    migrate(db);
    expect(db.prepare('SELECT COUNT(*) AS n FROM billing_subscriptions').get()).toEqual({ n: 3 });
  });

  it('gives every subscription one owner and every paid plan an end date', () => {
    const db = releasedV1();
    migrate(db);
    const plans = Object.fromEntries((db.prepare('SELECT id, plan, plan_status, plan_expires_at, billing_subscription_id FROM workspaces').all() as { id: string }[]).map((w) => [w.id, w]));
    // The subscription two workspaces claimed stays with the first; the other falls back to Free.
    expect(plans.ws_a).toMatchObject({ plan: 'pro', plan_status: 'active', billing_subscription_id: 'sub_dup', plan_expires_at: T0 + 38 * DAY });
    expect(plans.ws_b).toMatchObject({ plan: 'free', plan_status: 'none', billing_subscription_id: null, plan_expires_at: null });
    // A date that was already set is kept.
    expect(plans.ws_c).toMatchObject({ plan: 'pro', plan_status: 'canceling', plan_expires_at: T0 + 20 * DAY });
    expect(plans.ws_d).toMatchObject({ plan: 'free', plan_expires_at: null });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM workspaces WHERE plan <> 'free' AND plan_expires_at IS NULL`).get()).toEqual({ n: 0 });
    expect(() => db.prepare(`UPDATE workspaces SET billing_subscription_id = 'sub_dup' WHERE id = 'ws_d'`).run()).toThrow(/UNIQUE/);

    expect(db.prepare('SELECT id, workspace_id, state, event_at FROM billing_subscriptions ORDER BY id').all()).toEqual([
      { id: 'sub_c', workspace_id: 'ws_c', state: 'canceling', event_at: T0 + 2000 },
      { id: 'sub_dup', workspace_id: 'ws_a', state: 'active', event_at: T0 },
      { id: 'sub_e', workspace_id: 'ws_e', state: 'expired', event_at: T0 + 3000 },
    ]);
    // Webhooks keep working against the migrated state: a renewal extends, a stale event is refused.
    const env = { CREEM_PRODUCT_PRO: 'prod_pro', CREEM_PRODUCT_BUSINESS: 'prod_biz' };
    const event = (id: string, type: string, at: number, sub: string) => ({ id, eventType: type, created_at: at, object: { id: sub, object: 'subscription', status: 'active', product: { id: 'prod_pro' }, current_period_end_date: new Date(NOW + 30 * DAY).toISOString() } });
    expect(processBillingEvent(db, event('evt_1', 'subscription.paid', NOW, 'sub_dup'), env, NOW)).toBe('plan_granted');
    expect(db.prepare(`SELECT plan_expires_at FROM workspaces WHERE id = 'ws_a'`).get()).toEqual({ plan_expires_at: NOW + 37 * DAY });
    expect(processBillingEvent(db, event('evt_2', 'subscription.paid', T0, 'sub_e'), env, NOW)).toBe('ignored_out_of_order');
  });

  it('takes client links out of the outbox and still delivers what was waiting, with the link valid then', async () => {
    const db = releasedV1();
    migrate(db);
    const rows = outbox(db);
    for (const r of rows) expect(r.body).not.toMatch(LINK);
    // Already out (or only logged): the link is simply removed.
    expect(rows[0]).toMatchObject({ status: 'sent', quote_id: null });
    expect(rows[0]!.body).toContain('https://quotesign.test/q/[link removed]');
    expect(rows[1]).toMatchObject({ status: 'logged' });
    // Still waiting: tied to its quote and recipient, with a placeholder for the link.
    expect(rows[2]).toMatchObject({ status: 'failed', quote_id: QUOTE, recipient_gen: 1, body: `Sign here:\n\n${CLIENT_LINK}\n\nThanks` });
    expect(rows[3]).toMatchObject({ status: 'queued', quote_id: QUOTE, recipient_gen: 1, body: `Your copy:\n\n${CLIENT_LINK}/certificate\n` });
    // Its quote no longer exists: never sent.
    expect(rows[4]).toMatchObject({ status: 'canceled', error: 'quote deleted', quote_id: null });
    // Emails without a client link are untouched.
    expect(rows[5]).toMatchObject({ status: 'failed', body: 'Opened: https://quotesign.test/dashboard/quotes/abc' });

    // The link is replaced before the retry job runs: the invitation goes out with the new one.
    db.prepare('UPDATE quotes SET token_version = 2 WHERE id = ?').run(QUOTE);
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    const sent: { to: string[]; text: string }[] = [];
    const resend = vi.fn(async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(init.body as string) as { to: string[]; text: string });
      return Response.json({ id: 'email_1' });
    });
    const env = { ...process.env, EMAIL_DRIVER: 'resend', RESEND_API_KEY: 're_test', EMAIL_FROM: 'QuoteSign <no-reply@example.com>' };
    expect(await retryPendingEmails(db, env, resend as unknown as typeof fetch, NOW)).toEqual({ sent: 2, failed: 0 });
    const current = `https://quotesign.test/q/${signQuoteToken(getSecret(db), QUOTE, 2)}`;
    expect(sent.map((m) => m.text)).toEqual([`Sign here:\n\n${current}\n\nThanks`, 'Opened: https://quotesign.test/dashboard/quotes/abc']);
    // The signed copy is for a quote that is not signed: it is dropped instead of being sent.
    expect(outbox(db)[3]).toMatchObject({ status: 'canceled', error: 'quote is not signed' });
  });

  it('runs the application on the upgraded database', async () => {
    const db = releasedV1();
    migrate(db);
    // The quote that existed before the upgrade still opens with its link and can be re-addressed.
    const token = signQuoteToken(getSecret(db), QUOTE, 1);
    const opened = resolveQuote(db, token)!;
    expect(opened.quote).toMatchObject({ number: 'Q-0001', recipient_gen: 1 });
    const alpha = getWorkspace(db, 'ws_a')!;
    const actor = { type: 'user' as const, label: 'owner@alpha.example', userId: 'u_a', ip: '203.0.113.7' };
    expect(updateQuote(db, alpha, actor, QUOTE, quoteInput({ clientName: 'Blake Roe', clientEmail: 'blake@other.example' }), { now: NOW })).toEqual({ linkReplaced: true });
    expect(resolveQuote(db, token)).toBeNull();
    expect(getQuoteDetail(db, 'ws_a', QUOTE)!.quote).toMatchObject({ recipient_gen: 2, token_version: 2, status: 'sent' });

    // New accounts and quotes work as on a fresh install.
    const { workspaceId, userId } = await signup(db, { email: 'new@example.com', password: 'correct horse battery', name: 'New Owner', workspaceName: 'New Co', locale: 'en' });
    const quoteId = createQuote(db, getWorkspace(db, workspaceId)!, { type: 'user', label: 'new@example.com', userId, ip: '203.0.113.8' }, quoteInput(), { send: true, now: NOW });
    const detail = getQuoteDetail(db, workspaceId, quoteId)!;
    const fresh = quoteLink(db, detail.quote).split('/q/')[1]!;
    expect(recordView(db, resolveQuote(db, fresh)!, '198.51.100.24', NOW + 60_000)).toBe(true);
    requestRevision(db, { token: fresh, comment: 'Can we start in May?', ip: '198.51.100.24', now: NOW + 120_000 });
    expect(getQuoteDetail(db, workspaceId, quoteId)!.revisions[0]).toMatchObject({ recipient_gen: 1, comment: 'Can we start in May?' });
    expect(db.prepare(`SELECT quote_id, recipient_gen FROM email_outbox WHERE template = 'quote_sent' AND quote_id = ?`).get(quoteId)).toEqual({ quote_id: quoteId, recipient_gen: 1 });
  });

  it('also upgrades a database created by the pre-release build that had already added some of it', () => {
    // That build created these as part of the first migration and never bumped the schema version.
    const db = releasedV1(`
      CREATE UNIQUE INDEX idx_workspaces_subscription ON workspaces(billing_subscription_id) WHERE billing_subscription_id IS NOT NULL;
      ALTER TABLE email_outbox ADD COLUMN quote_id TEXT;
      ALTER TABLE email_outbox ADD COLUMN token_version INTEGER;
      ALTER TABLE email_outbox ADD COLUMN quote_revision INTEGER;
    `);
    expect(() => migrate(db)).not.toThrow();
    expect(db.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length);
    expect(columns(db, 'email_outbox').filter((c) => c === 'quote_id')).toHaveLength(1);
    expect(columns(db, 'email_outbox')).toContain('recipient_gen');
    expect(outbox(db)[2]).toMatchObject({ status: 'failed', quote_id: QUOTE, recipient_gen: 1 });
    expect(db.prepare(`SELECT plan, billing_subscription_id FROM workspaces WHERE id = 'ws_b'`).get()).toEqual({ plan: 'business', billing_subscription_id: 'sub_b' });
    expect(db.prepare('SELECT COUNT(*) AS n FROM billing_subscriptions').get()).toEqual({ n: 4 });
  });

  it('matches a fresh install table for table', () => {
    const upgraded = releasedV1();
    upgraded.exec('DELETE FROM email_outbox; DELETE FROM quote_revisions; DELETE FROM quote_items; DELETE FROM quotes; DELETE FROM users; DELETE FROM workspaces;');
    migrate(upgraded);
    const fresh = new Database(':memory:');
    migrate(fresh);
    const shape = (db: Db) =>
      Object.fromEntries(
        (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as { name: string }[]).map((t) => [
          t.name,
          (db.pragma(`table_info(${t.name})`) as { name: string; type: string; notnull: number; dflt_value: string | null }[]).map((c) => `${c.name} ${c.type} ${c.notnull} ${c.dflt_value}`),
        ]),
      );
    const indexes = (db: Db) => (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as { name: string }[]).map((i) => i.name);
    expect(shape(upgraded)).toEqual(shape(fresh));
    expect(indexes(upgraded)).toEqual(indexes(fresh));
  });
});
