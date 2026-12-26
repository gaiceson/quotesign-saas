import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrate, type Db } from '@/lib/db';
import { MIGRATIONS } from '@/lib/db/schema';
import { CLIENT_LINK, clientEmailState, retryPendingEmails } from '@/lib/email/send';
import { processBillingEvent } from '@/lib/billing/webhook';
import { listAudit } from '@/lib/audit';
import { getWorkspace, signup } from '@/lib/services/auth';
import { createQuote, getQuoteDetail, quoteLink, resolveQuote, updateQuote } from '@/lib/services/quotes';
import { lastRevisionRequest, recordView, requestRevision } from '@/lib/services/portal';
import { signQuoteToken, getSecret } from '@/lib/tokens';
import { NOW, quoteInput } from '../helpers';

const DAY = 86_400_000;
const T0 = NOW - 10 * DAY;
const QUOTE = 'q'.repeat(22);
const QUOTE2 = 'r'.repeat(22);
const GONE = 'x'.repeat(22);
const LINK = /\/q\/[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}/;

/**
 * A database exactly as the first released version created it, with data in it.
 * `duplicates: false` leaves out the rows the pre-release build's unique index would have refused.
 */
function releasedV1(extraDdl = '', duplicates = true): Db {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(MIGRATIONS[0] as string);
  if (extraDdl) db.exec(extraDdl);
  db.pragma('user_version = 1');

  const ws = db.prepare(`INSERT INTO workspaces (id, name, plan, plan_status, plan_expires_at, billing_customer_id, billing_subscription_id, billing_event_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  // The first release did not stop one subscription from ending up on two workspaces.
  // Here the older row only has a stale reference to it; the newer one is the customer paying for it.
  ws.run('ws_a', 'Alpha', 'free', 'expired', null, 'cust_a', 'sub_dup', T0, T0);
  ws.run('ws_b', 'Beta', 'business', 'active', null, 'cust_b', duplicates ? 'sub_dup' : 'sub_b', T0 + 1000, T0);
  ws.run('ws_c', 'Gamma', 'pro', 'canceling', T0 + 20 * DAY, 'cust_c', 'sub_c', T0 + 2000, T0);
  ws.run('ws_d', 'Delta', 'free', 'none', null, null, null, 0, T0);
  ws.run('ws_e', 'Epsilon', 'free', 'expired', null, 'cust_e', 'sub_e', T0 + 3000, T0);
  // Both look paid: the one billing spoke to last keeps the subscription.
  ws.run('ws_f', 'Phi', 'pro', 'active', null, 'cust_f', 'sub_two', T0 + 500, T0);
  ws.run('ws_g', 'Gamma Two', 'pro', 'active', null, 'cust_g', duplicates ? 'sub_two' : 'sub_g', T0 + 900, T0);
  // Paid through billing, but the event carried no subscription id.
  ws.run('ws_h', 'Eta', 'business', 'active', null, 'cust_h', null, T0 + 100, T0);
  // Set by an operator, never touched by billing.
  ws.run('ws_i', 'Iota', 'pro', 'none', null, null, null, 0, T0);

  db.prepare(`INSERT INTO users (id, workspace_id, email, name, password_hash, created_at) VALUES ('u_a', 'ws_a', 'owner@alpha.example', 'Owner', 'x', ?)`).run(T0);
  const quote = db.prepare(
    `INSERT INTO quotes (id, workspace_id, number, title, client_name, client_company, client_email, currency, valid_until, status, sent_at, created_at, updated_at)
     VALUES (?, 'ws_a', ?, 'Website redesign', ?, 'Acme Inc.', ?, 'USD', '2027-04-09', 'revision_requested', ?, ?, ?)`,
  );
  const item = db.prepare(`INSERT INTO quote_items (id, quote_id, workspace_id, kind, name, quantity_milli, unit_price, sort) VALUES (?, ?, 'ws_a', 'line', 'Design', 1000, 100000, 0)`);
  const revision = db.prepare(`INSERT INTO quote_revisions (quote_id, workspace_id, author, comment, quote_revision, ip, created_at) VALUES (?, 'ws_a', ?, ?, 1, '198.51.100.24', ?)`);
  const audit = db.prepare(`INSERT INTO audit_logs (workspace_id, actor_type, actor_label, action, entity_type, entity_id, detail, created_at) VALUES ('ws_a', 'user', 'owner@alpha.example', ?, 'quote', ?, '', ?)`);
  // Alice asked for a change; afterwards the seller re-addressed the quote to Bob without sending it again.
  quote.run(QUOTE, 'Q-0001', 'Bob', 'bob@acme.example', T0, T0, T0 + 5000);
  item.run('i_1', QUOTE);
  revision.run(QUOTE, 'Alice', 'Our budget is 1,200 — confidential', T0 + 1000);
  audit.run('quote.updated', QUOTE, T0 + 5000);
  // Carol asked for a change and nothing happened to the quote since.
  quote.run(QUOTE2, 'Q-0002', 'Carol', 'carol@acme.example', T0, T0, T0);
  item.run('i_2', QUOTE2);
  audit.run('quote.updated', QUOTE2, T0 + 500);
  revision.run(QUOTE2, 'Carol', 'Please add hosting', T0 + 1000);

  const link = (id: string) => `https://quotesign.test/q/${signQuoteToken(getSecret(db), id, 1)}`;
  const mail = db.prepare(`INSERT INTO email_outbox (workspace_id, to_email, template, locale, subject, body, status, attempts, created_at) VALUES (?, ?, ?, 'en', 'Quote Q-0001', ?, ?, ?, ?)`);
  mail.run('ws_a', 'alice@acme.example', 'quote_sent', `Sign here:\n\n${link(QUOTE)}\n\nThanks`, 'sent', 1, T0);
  mail.run('ws_a', 'alice@acme.example', 'quote_sent', `Sign here:\n\n${link(QUOTE)}\n\nThanks`, 'logged', 0, T0);
  // Written for Alice and for the offer as it was then; still waiting when the server is upgraded.
  mail.run('ws_a', 'alice@acme.example', 'quote_sent', `Offer A, total $1,000.00. Sign here:\n\n${link(QUOTE)}\n\nThanks`, 'failed', 1, NOW - DAY);
  mail.run('ws_a', 'alice@acme.example', 'quote_signed_copy', `Your copy:\n\n${link(QUOTE)}/certificate\n`, 'queued', 0, NOW - DAY);
  mail.run('ws_a', 'casey@gone.example', 'quote_sent', `Sign here:\n\n${link(GONE)}\n`, 'failed', 1, NOW - DAY);
  mail.run('ws_a', 'owner@alpha.example', 'quote_viewed', 'Opened: https://quotesign.test/dashboard/quotes/abc', 'failed', 1, NOW - DAY);
  // A notification to ANOTHER workspace whose client pasted Alpha's quote link into a comment.
  mail.run('ws_b', 'owner@beta.example', 'revision_requested', `Client wrote: see ${link(QUOTE)} for what we want`, 'failed', 1, NOW - DAY);
  return db;
}

const columns = (db: Db, table: string) => (db.pragma(`table_info(${table})`) as { name: string }[]).map((c) => c.name);
type Mail = { id: number; workspace_id: string; template: string; status: string; error: string | null; body: string; quote_id: string | null; recipient_gen: number | null };
const outbox = (db: Db) => db.prepare('SELECT id, workspace_id, template, status, error, body, quote_id, recipient_gen FROM email_outbox ORDER BY id').all() as Mail[];
type Plan = { plan: string; plan_status: string; plan_expires_at: number | null; billing_subscription_id: string | null };
const plans = (db: Db) =>
  Object.fromEntries((db.prepare('SELECT id, plan, plan_status, plan_expires_at, billing_subscription_id FROM workspaces').all() as ({ id: string } & Plan)[]).map((w) => [w.id, w])) as Record<string, Plan>;
const state = (db: Db) => JSON.stringify([plans(db), outbox(db), db.prepare('SELECT * FROM billing_subscriptions ORDER BY id').all(), db.prepare('SELECT * FROM quote_revisions ORDER BY id').all()]);
const RESEND = { EMAIL_DRIVER: 'resend', RESEND_API_KEY: 're_test', EMAIL_FROM: 'QuoteSign <no-reply@example.com>' };

/** Upgrades without the operator warnings about duplicate subscriptions cluttering the test output. */
function upgraded(db: Db): Db {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  migrate(db);
  warn.mockRestore();
  return db;
}

/** Runs the retry job and returns the text of every email that went out. */
async function retried(db: Db): Promise<string[]> {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  const sent: string[] = [];
  const resend = vi.fn(async (_url: string, init: RequestInit) => {
    sent.push((JSON.parse(init.body as string) as { text: string }).text);
    return Response.json({ id: 'email_1' });
  });
  await retryPendingEmails(db, { ...process.env, ...RESEND }, resend as unknown as typeof fetch, NOW);
  return sent;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('upgrading a database created by the first release', () => {
  it('keeps the first migration byte for byte as released', () => {
    // SHA-256 of the schema in the first release (commit 3c9d4b2). Installations that ran it never
    // run it again, so every change since has to live in a later migration.
    const first = (MIGRATIONS[0] as string).replace(/\r\n/g, '\n');
    expect(createHash('sha256').update(first).digest('hex')).toBe('d0b3e94ea1fe1a5321f58a51373315e8400f5ffe7c1d625183c35fac8001a028');
  });

  it('adds what later versions need and leaves existing rows usable', () => {
    const db = upgraded(releasedV1());
    expect(db.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length);
    expect(columns(db, 'quotes')).toContain('recipient_gen');
    expect(columns(db, 'quote_revisions')).toContain('recipient_gen');
    expect(columns(db, 'email_outbox')).toEqual(expect.arrayContaining(['quote_id', 'recipient_gen']));
    expect(columns(db, 'billing_subscriptions')).toEqual(expect.arrayContaining(['cancel_requested_at', 'cancel_attempts', 'cancel_next_at']));
    expect(db.prepare('SELECT cancel_attempts, cancel_next_at FROM billing_subscriptions LIMIT 1').get()).toEqual({ cancel_attempts: 0, cancel_next_at: 0 });
    expect(db.prepare('SELECT recipient_gen, status, title FROM quotes WHERE id = ?').get(QUOTE)).toEqual({ recipient_gen: 1, status: 'revision_requested', title: 'Website redesign' });
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    // Running it again changes nothing.
    const before = state(db);
    migrate(db);
    expect(state(db)).toBe(before);
  });

  it('gives a subscription claimed twice to the workspace that is paying for it, and says so', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = releasedV1();
    migrate(db);
    expect(warn).toHaveBeenCalledTimes(2);
    const p = plans(db);
    // Not simply the older row: the stale reference loses, the paying customer keeps the plan.
    expect(p.ws_b).toMatchObject({ plan: 'business', plan_status: 'active', billing_subscription_id: 'sub_dup' });
    expect(p.ws_a).toMatchObject({ plan: 'free', plan_status: 'none', billing_subscription_id: null });
    // Two paid claimants: the one billing spoke to last.
    expect(p.ws_g).toMatchObject({ plan: 'pro', billing_subscription_id: 'sub_two' });
    expect(p.ws_f).toMatchObject({ plan: 'free', plan_status: 'none', billing_subscription_id: null, plan_expires_at: null });
    // The workspace that lost its plan can read why.
    expect(listAudit(db, 'ws_f')[0]).toMatchObject({
      action: 'billing.plan_changed',
      actor_type: 'system',
      detail: 'pro → free (upgrade: subscription sub_two was also recorded for workspace ws_g, which keeps it; this workspace had status "active")',
    });
    expect(listAudit(db, 'ws_a')[0]!.detail).toContain('subscription sub_dup was also recorded for workspace ws_b');
    expect(listAudit(db, 'ws_b')).toEqual([]);
    expect(() => db.prepare(`UPDATE workspaces SET billing_subscription_id = 'sub_dup' WHERE id = 'ws_d'`).run()).toThrow(/UNIQUE/);

    expect(db.prepare('SELECT id, workspace_id, state, event_at FROM billing_subscriptions ORDER BY id').all()).toEqual([
      { id: 'sub_c', workspace_id: 'ws_c', state: 'canceling', event_at: T0 + 2000 },
      { id: 'sub_dup', workspace_id: 'ws_b', state: 'active', event_at: T0 + 1000 },
      { id: 'sub_e', workspace_id: 'ws_e', state: 'expired', event_at: T0 + 3000 },
      { id: 'sub_two', workspace_id: 'ws_g', state: 'active', event_at: T0 + 900 },
    ]);
    // Webhooks keep working against the migrated state: a renewal reaches the owner (whatever its
    // metadata says), a stale event is refused.
    const env = { CREEM_PRODUCT_PRO: 'prod_pro', CREEM_PRODUCT_BUSINESS: 'prod_biz' };
    const event = (id: string, at: number, sub: string, product: string) => ({
      id,
      eventType: 'subscription.paid',
      created_at: at,
      object: { id: sub, object: 'subscription', status: 'active', product: { id: product }, current_period_end_date: new Date(NOW + 30 * DAY).toISOString(), metadata: { workspace_id: 'ws_a' } },
    });
    expect(processBillingEvent(db, event('evt_1', NOW, 'sub_dup', 'prod_biz'), env, NOW)).toBe('plan_granted');
    expect(plans(db).ws_b).toMatchObject({ plan: 'business', plan_expires_at: NOW + 37 * DAY });
    expect(plans(db).ws_a).toMatchObject({ plan: 'free', billing_subscription_id: null });
    expect(processBillingEvent(db, event('evt_2', T0, 'sub_e', 'prod_pro'), env, NOW)).toBe('ignored_out_of_order');
  });

  it('gives every plan that billing granted an end date', () => {
    const p = plans(upgraded(releasedV1()));
    expect(p.ws_b).toMatchObject({ plan_expires_at: T0 + 1000 + 38 * DAY });
    expect(p.ws_g).toMatchObject({ plan_expires_at: T0 + 900 + 38 * DAY });
    // Also without a subscription id on record.
    expect(p.ws_h).toMatchObject({ plan: 'business', plan_expires_at: T0 + 100 + 38 * DAY });
    // A date that was already set is kept.
    expect(p.ws_c).toMatchObject({ plan: 'pro', plan_status: 'canceling', plan_expires_at: T0 + 20 * DAY });
    expect(p.ws_d).toMatchObject({ plan: 'free', plan_expires_at: null });
    // The one exception: a plan an operator set by hand, which billing never touched.
    expect(p.ws_i).toMatchObject({ plan: 'pro', plan_expires_at: null });
    expect(Object.entries(p).filter(([, w]) => w.plan !== 'free' && w.plan_expires_at === null).map(([id]) => id)).toEqual(['ws_i']);
  });

  it('never shows a client a revision comment that may have been written by an earlier recipient', () => {
    const db = upgraded(releasedV1());
    // Edited after the comment was made: who it was addressed to then is unknown.
    const bob = getQuoteDetail(db, 'ws_a', QUOTE)!;
    expect(bob.quote).toMatchObject({ client_name: 'Bob', status: 'revision_requested', recipient_gen: 1 });
    expect(lastRevisionRequest(db, bob.quote)).toBeNull();
    // The workspace still has it.
    expect(bob.revisions).toHaveLength(1);
    expect(bob.revisions[0]).toMatchObject({ comment: 'Our budget is 1,200 — confidential', recipient_gen: 0 });
    // Untouched since the comment: it is still the same client's, and they still see it.
    const carol = getQuoteDetail(db, 'ws_a', QUOTE2)!;
    expect(lastRevisionRequest(db, carol.quote)).toMatchObject({ comment: 'Please add hosting', recipient_gen: 1 });
  });

  it('takes client links out of the outbox and sends nothing that was written for another time', async () => {
    const db = upgraded(releasedV1());
    const rows = outbox(db);
    for (const r of rows) expect(r.body).not.toMatch(LINK);
    // No email is tied to a quote on the strength of a link found in its text.
    expect(rows.map((r) => r.quote_id)).toEqual([null, null, null, null, null, null, null]);
    // Already out (or only logged): the link is simply removed.
    expect(rows[0]).toMatchObject({ status: 'sent' });
    expect(rows[0]!.body).toContain('https://quotesign.test/q/[link removed]');
    expect(rows[1]).toMatchObject({ status: 'logged' });
    // Still waiting, for a recipient and an offer that may both have changed since: not sent.
    expect(rows[2]).toMatchObject({ status: 'canceled', error: 'upgrade' });
    expect(rows[3]).toMatchObject({ status: 'canceled', error: 'upgrade' });
    expect(rows[4]).toMatchObject({ status: 'canceled', error: 'upgrade' });
    // Emails without a client link are untouched and still go out.
    expect(rows[5]).toMatchObject({ status: 'failed', body: 'Opened: https://quotesign.test/dashboard/quotes/abc' });
    // The other workspace's notification that merely quoted Alpha's link: scrubbed, cancelled, tied to nothing.
    expect(rows[6]).toMatchObject({ workspace_id: 'ws_b', status: 'canceled', error: 'upgrade', body: 'Client wrote: see https://quotesign.test/q/[link removed] for what we want' });

    const sent = await retried(db);
    expect(sent).toEqual(['Opened: https://quotesign.test/dashboard/quotes/abc']);
    expect(await retried(db)).toEqual([]);
    for (const r of outbox(db)) expect(r.body).not.toContain(CLIENT_LINK);
    // Nothing is on record as emailed to the quote's current client: the sender sends it again.
    expect(clientEmailState(db, { id: QUOTE, recipient_gen: 1 }, NOW)).toBeNull();
  });

  it('runs the application on the upgraded database', async () => {
    const db = upgraded(releasedV1());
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
    const db = releasedV1(
      `
      CREATE UNIQUE INDEX idx_workspaces_subscription ON workspaces(billing_subscription_id) WHERE billing_subscription_id IS NOT NULL;
      ALTER TABLE email_outbox ADD COLUMN quote_id TEXT;
      ALTER TABLE email_outbox ADD COLUMN token_version INTEGER;
      ALTER TABLE email_outbox ADD COLUMN quote_revision INTEGER;
    `,
      false,
    );
    // It tied waiting emails to their quote itself.
    db.prepare(`UPDATE email_outbox SET quote_id = ?, token_version = 1, quote_revision = 1 WHERE template = 'quote_sent' AND status = 'failed' AND to_email = 'alice@acme.example'`).run(QUOTE);
    expect(() => migrate(db)).not.toThrow();
    expect(db.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length);
    expect(columns(db, 'email_outbox').filter((c) => c === 'quote_id')).toHaveLength(1);
    expect(columns(db, 'email_outbox')).toContain('recipient_gen');
    // Alice's waiting invitation is not sent to anyone, with any link.
    expect(outbox(db)[2]).toMatchObject({ status: 'canceled', error: 'upgrade' });
    expect(outbox(db)[2]!.body).not.toMatch(LINK);
    expect(plans(db).ws_b).toMatchObject({ plan: 'business', billing_subscription_id: 'sub_b' });
    expect(db.prepare('SELECT COUNT(*) AS n FROM billing_subscriptions').get()).toEqual({ n: 6 });
    // Alice's comment is not shown to Bob here either.
    expect(lastRevisionRequest(db, getQuoteDetail(db, 'ws_a', QUOTE)!.quote)).toBeNull();
  });

  it('repairs a database that an earlier form of the later migrations had already upgraded', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = releasedV1();
    // Bring it to schema version 3 and put back what the earlier forms of migrations 2 and 3 left behind:
    for (const step of MIGRATIONS.slice(1, 3)) (step as (db: Db) => void)(db);
    db.pragma('user_version = 3');
    warn.mockRestore();
    // … every old comment attributed to the current recipient,
    db.prepare('UPDATE quote_revisions SET recipient_gen = 1').run();
    // … a paid plan without a subscription id left open-ended,
    db.prepare(`UPDATE workspaces SET plan_expires_at = NULL WHERE id = 'ws_h'`).run();
    // … and waiting emails tied to a quote because its link appeared in their text — one of them
    // another workspace's notification.
    const relink = db.prepare(`UPDATE email_outbox SET status = 'failed', error = 'Resend responded 503', quote_id = ?, recipient_gen = 1, body = ? WHERE id = ?`);
    relink.run(QUOTE, `Offer A, total $1,000.00. Sign here:\n\n${CLIENT_LINK}\n\nThanks`, 3);
    relink.run(QUOTE, `Client wrote: see ${CLIENT_LINK} for what we want`, 7);

    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length);
    expect(columns(db, 'billing_subscriptions')).toEqual(expect.arrayContaining(['cancel_attempts', 'cancel_next_at']));
    expect(outbox(db).filter((r) => r.quote_id !== null).map((r) => [r.id, r.status, r.error])).toEqual([
      [3, 'canceled', 'upgrade'],
      [7, 'canceled', 'upgrade'],
    ]);
    // Nothing goes out with a link to Alpha's quote, to anybody.
    expect(await retried(db)).toEqual(['Opened: https://quotesign.test/dashboard/quotes/abc']);
    expect(lastRevisionRequest(db, getQuoteDetail(db, 'ws_a', QUOTE)!.quote)).toBeNull();
    expect(lastRevisionRequest(db, getQuoteDetail(db, 'ws_a', QUOTE2)!.quote)).toMatchObject({ comment: 'Please add hosting' });
    expect(plans(db).ws_h).toMatchObject({ plan_expires_at: T0 + 100 + 38 * DAY });
  });

  it('matches a fresh install table for table', () => {
    const old = releasedV1();
    old.exec('DELETE FROM email_outbox; DELETE FROM audit_logs; DELETE FROM quote_revisions; DELETE FROM quote_items; DELETE FROM quotes; DELETE FROM users; DELETE FROM workspaces;');
    migrate(old);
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
    expect(shape(old)).toEqual(shape(fresh));
    expect(indexes(old)).toEqual(indexes(fresh));
  });
});
