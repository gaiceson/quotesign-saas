import type Database from 'better-sqlite3';

/** A migration is SQL, or a function for steps SQL cannot express. Each runs once, inside a transaction. */
export type Migration = string | ((db: Database.Database) => void);

/** Stands in for the client link in a stored email body; replaced when the email is delivered. */
export const CLIENT_LINK_PLACEHOLDER = '{{client_link}}';
/** Client magic links (`/q/<id>.<signature>`) as they appear in text. */
export const CLIENT_LINK_RE = /\/q\/[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}/g;

function addColumn(db: Database.Database, table: string, column: string, definition: string): void {
  const exists = (db.pragma(`table_info(${table})`) as { name: string }[]).some((c) => c.name === column);
  if (!exists) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

/**
 * Ordered, append-only migrations. Index + 1 is stored in PRAGMA user_version.
 * Never edit a released entry: installations that already ran it will not run it again.
 */
export const MIGRATIONS: Migration[] = [
  `
  CREATE TABLE app_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE workspaces (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    plan TEXT NOT NULL DEFAULT 'free' CHECK (plan IN ('free','pro','business')),
    plan_status TEXT NOT NULL DEFAULT 'none',
    plan_expires_at INTEGER,
    billing_customer_id TEXT,
    billing_subscription_id TEXT,
    billing_event_at INTEGER NOT NULL DEFAULT 0,
    brand_color TEXT,
    brand_logo_key TEXT,
    brand_logo_mime TEXT,
    quote_seq INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'owner',
    locale TEXT NOT NULL DEFAULT 'en',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX idx_users_workspace ON users(workspace_id);

  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX idx_sessions_user ON sessions(user_id);

  CREATE TABLE quotes (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    number TEXT NOT NULL,
    title TEXT NOT NULL,
    client_name TEXT NOT NULL,
    client_company TEXT NOT NULL DEFAULT '',
    client_email TEXT NOT NULL DEFAULT '',
    locale TEXT NOT NULL DEFAULT 'en' CHECK (locale IN ('en','ko')),
    currency TEXT NOT NULL CHECK (currency IN ('USD','KRW','EUR')),
    tax_rate_bp INTEGER NOT NULL DEFAULT 0 CHECK (tax_rate_bp BETWEEN 0 AND 10000),
    discount_type TEXT NOT NULL DEFAULT 'none' CHECK (discount_type IN ('none','percent','fixed')),
    discount_value INTEGER NOT NULL DEFAULT 0 CHECK (discount_value >= 0),
    valid_until TEXT,
    terms TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','sent','viewed','accepted','revision_requested')),
    revision INTEGER NOT NULL DEFAULT 1,
    token_version INTEGER NOT NULL DEFAULT 1,
    view_count INTEGER NOT NULL DEFAULT 0,
    first_viewed_at INTEGER,
    last_viewed_at INTEGER,
    sent_at INTEGER,
    accepted_at INTEGER,
    archived_at INTEGER,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (workspace_id, number)
  );
  CREATE INDEX idx_quotes_workspace ON quotes(workspace_id, status, created_at DESC);

  CREATE TABLE quote_items (
    id TEXT PRIMARY KEY,
    quote_id TEXT NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('line','addon')),
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    quantity_milli INTEGER NOT NULL CHECK (quantity_milli > 0),
    unit_price INTEGER NOT NULL CHECK (unit_price >= 0),
    -- Add-ons only: pre-selected by the seller; after acceptance, what the client chose.
    selected INTEGER NOT NULL DEFAULT 0,
    sort INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX idx_quote_items_quote ON quote_items(quote_id, sort);

  CREATE TABLE quote_revisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    quote_id TEXT NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    author TEXT NOT NULL DEFAULT '',
    comment TEXT NOT NULL,
    quote_revision INTEGER NOT NULL,
    ip TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX idx_quote_revisions_quote ON quote_revisions(quote_id, id DESC);

  -- One immutable acceptance record per quote: who signed what, when and from where.
  CREATE TABLE signatures (
    id TEXT PRIMARY KEY,
    quote_id TEXT NOT NULL UNIQUE REFERENCES quotes(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    signer_name TEXT NOT NULL,
    signer_title TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL CHECK (kind IN ('drawn','typed')),
    image BLOB,
    typed_text TEXT,
    doc_hash TEXT NOT NULL,
    snapshot TEXT NOT NULL,
    total INTEGER NOT NULL,
    ip TEXT,
    user_agent TEXT NOT NULL DEFAULT '',
    signed_at INTEGER NOT NULL
  );

  CREATE TABLE audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    actor_type TEXT NOT NULL CHECK (actor_type IN ('user','client','system')),
    actor_label TEXT NOT NULL,
    action TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    ip TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX idx_audit_workspace ON audit_logs(workspace_id, id DESC);
  CREATE INDEX idx_audit_entity ON audit_logs(workspace_id, entity_id, id DESC);

  CREATE TABLE rate_limits (
    key TEXT PRIMARY KEY,
    count INTEGER NOT NULL,
    window_start INTEGER NOT NULL
  );

  CREATE TABLE billing_events (
    id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL,
    workspace_id TEXT,
    outcome TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE email_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
    to_email TEXT NOT NULL,
    template TEXT NOT NULL,
    locale TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'logged',
    error TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    attempted_at INTEGER,
    created_at INTEGER NOT NULL
  );
  `,

  // 2 ── recipient generations, link-free outbox, subscription ledger
  (db) => {
    // Who a quote is addressed to. Bumped when the client changes, so the previous
    // recipient's comments, views and pending emails never reach the new one.
    addColumn(db, 'quotes', 'recipient_gen', 'INTEGER NOT NULL DEFAULT 1');
    addColumn(db, 'quote_revisions', 'recipient_gen', 'INTEGER NOT NULL DEFAULT 1');
    // Emails about a quote are tied to it and to the recipient they were written for.
    // Their stored body holds a placeholder instead of the client link.
    // (addColumn tolerates the pre-release build that created quote_id together with the table.)
    addColumn(db, 'email_outbox', 'quote_id', 'TEXT');
    addColumn(db, 'email_outbox', 'recipient_gen', 'INTEGER');
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_outbox_quote ON email_outbox(quote_id, template, id);

      -- A subscription that ended up on several workspaces stays with the first of them.
      UPDATE workspaces SET billing_subscription_id = NULL, plan = 'free', plan_status = 'none', plan_expires_at = NULL
       WHERE billing_subscription_id IS NOT NULL
         AND rowid NOT IN (SELECT MIN(rowid) FROM workspaces WHERE billing_subscription_id IS NOT NULL GROUP BY billing_subscription_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_workspaces_subscription ON workspaces(billing_subscription_id) WHERE billing_subscription_id IS NOT NULL;

      -- Every subscription ever seen: its owner (fixed once known) and its latest lifecycle state,
      -- kept even while no workspace is bound to it so events are ordered per subscription.
      CREATE TABLE billing_subscriptions (
        id TEXT PRIMARY KEY,
        workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
        state TEXT NOT NULL CHECK (state IN ('active','canceling','canceled','paused','expired','superseded')),
        event_at INTEGER NOT NULL,
        period_end INTEGER,
        cancel_requested_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX idx_billing_subscriptions_workspace ON billing_subscriptions(workspace_id);
      INSERT INTO billing_subscriptions (id, workspace_id, state, event_at, period_end, created_at)
        SELECT billing_subscription_id, id,
               CASE WHEN plan_status IN ('active','canceling','canceled','paused','expired') THEN plan_status ELSE 'active' END,
               billing_event_at, NULL, billing_event_at
          FROM workspaces WHERE billing_subscription_id IS NOT NULL;

      -- Paid plans used to have no end date unless they were cancelled. Give running subscriptions
      -- one month plus a week from their last billing event; the next renewal moves it forward.
      UPDATE workspaces SET plan_expires_at = billing_event_at + 38 * 86400000
       WHERE plan <> 'free' AND plan_expires_at IS NULL AND billing_subscription_id IS NOT NULL AND plan_status IN ('active','canceling');
    `);
  },
  // 3 ── remove client links that earlier versions stored in the outbox
  (db) => {
    const rows = db.prepare(`SELECT id, body, status FROM email_outbox WHERE body LIKE '%/q/%'`).all() as { id: number; body: string; status: string }[];
    const known = db.prepare('SELECT recipient_gen FROM quotes WHERE id = ?');
    const finish = db.prepare('UPDATE email_outbox SET body = ? WHERE id = ?');
    const relink = db.prepare('UPDATE email_outbox SET body = ?, quote_id = ?, recipient_gen = ? WHERE id = ?');
    const cancel = db.prepare(`UPDATE email_outbox SET body = ?, status = 'canceled', error = 'quote deleted' WHERE id = ?`);
    for (const row of rows) {
      const links = row.body.match(CLIENT_LINK_RE);
      if (!links) continue;
      const scrubbed = row.body.replace(CLIENT_LINK_RE, '/q/[link removed]');
      if (row.status !== 'queued' && row.status !== 'failed') {
        finish.run(scrubbed, row.id);
        continue;
      }
      // Still waiting to go out: tie it to its quote, so it is delivered with the link that is
      // valid then (or not at all), exactly like an email queued by this version.
      const quoteId = links[0].slice('/q/'.length, '/q/'.length + 22);
      const quote = known.get(quoteId) as { recipient_gen: number } | undefined;
      const body = row.body.replace(new RegExp(`https?://[^\\s/]+${CLIENT_LINK_RE.source}`, 'g'), CLIENT_LINK_PLACEHOLDER);
      if (quote && body.search(CLIENT_LINK_RE) === -1) relink.run(body, quoteId, quote.recipient_gen, row.id);
      else cancel.run(scrubbed, row.id);
    }
  },
];
