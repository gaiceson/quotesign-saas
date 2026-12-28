import { logAudit } from '../audit';
import { isOAuthProvider, OAUTH_NAMES, type OAuthProfile, type OAuthProvider } from '../auth/oauth';
import type { Db } from '../db';
import { allowSignup } from '../env';
import { AppError } from '../errors';
import { getSecret, openSealed, seal } from '../tokens';
import type { StoredLocale, UserRow } from '../types';
import { normalizeEmail } from '../validate';
import { createAccount, NO_PASSWORD } from './auth';

export const OAUTH_COOKIE_SEC = 10 * 60;
export const OAUTH_STATE_COOKIE = 'qs_oauth';
export const OAUTH_LINK_COOKIE = 'qs_oauth_link';

/** A provider account waiting to be connected to the QuoteSign account with the same address. */
export interface PendingLink {
  provider: OAuthProvider;
  subject: string;
  email: string;
  emailVerified: boolean;
}

export type OAuthOutcome = { kind: 'login'; userId: string; email: string } | { kind: 'link_required'; link: PendingLink };

function connect(db: Db, user: Pick<UserRow, 'id' | 'workspace_id' | 'email'>, link: PendingLink, now: number): boolean {
  const added = db
    .prepare('INSERT OR IGNORE INTO oauth_accounts (provider, subject, user_id, email, email_verified, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(link.provider, link.subject, user.id, link.email, link.emailVerified ? 1 : 0, now).changes;
  if (added === 0) return false;
  logAudit(db, {
    workspaceId: user.workspace_id,
    actor: { type: 'user', label: user.email, userId: user.id },
    action: 'account.login_connected',
    entityType: 'user',
    entityId: user.id,
    detail: OAUTH_NAMES[link.provider],
    now,
  });
  return true;
}

/**
 * Logs in the owner of a provider account, creating a QuoteSign account and workspace the first time.
 *
 * A matching address alone never opens an existing account. It is connected at once only when both
 * sides are proven: this provider confirmed the address, and so did the provider the account already
 * uses. Everyone else logs in once the usual way (see `completeLink`) — otherwise an unconfirmed
 * address would open someone else's account, or a password set by a stranger would stay valid.
 */
export function loginWithProvider(db: Db, provider: OAuthProvider, profile: OAuthProfile, opts: { locale: StoredLocale; env?: Record<string, string | undefined>; now?: number }): OAuthOutcome {
  const now = opts.now ?? Date.now();
  return db
    .transaction((): OAuthOutcome => {
      const known = db
        .prepare('SELECT u.id, u.email FROM oauth_accounts o JOIN users u ON u.id = o.user_id WHERE o.provider = ? AND o.subject = ?')
        .get(provider, profile.subject) as Pick<UserRow, 'id' | 'email'> | undefined;
      if (known) return { kind: 'login', userId: known.id, email: known.email };

      if (!profile.email) throw new AppError('oauth_email_missing');
      const email = normalizeEmail(profile.email);
      const link: PendingLink = { provider, subject: profile.subject, email, emailVerified: profile.emailVerified };
      const existing = db.prepare('SELECT * FROM users WHERE email = ?').get(email) as UserRow | undefined;
      if (existing) {
        const proven = db.prepare('SELECT 1 FROM oauth_accounts WHERE user_id = ? AND email = ? COLLATE NOCASE AND email_verified = 1').get(existing.id, email);
        if (!profile.emailVerified || !proven) return { kind: 'link_required', link };
        connect(db, existing, link, now);
        return { kind: 'login', userId: existing.id, email };
      }

      if (!allowSignup(opts.env)) throw new AppError('signup_disabled');
      const name = profile.name.replace(/\s+/g, ' ').trim().slice(0, 100) || email.split('@')[0]!.slice(0, 100);
      const { userId, workspaceId } = createAccount(db, { email, name, workspaceName: name, passwordHash: NO_PASSWORD, locale: opts.locale, now });
      connect(db, { id: userId, workspace_id: workspaceId, email }, link, now);
      return { kind: 'login', userId, email };
    })
    .immediate();
}

const LINK_PURPOSE = 'oauth-link';

export function sealLink(db: Db, link: PendingLink, now: number = Date.now()): string {
  return seal(getSecret(db), LINK_PURPOSE, link, now + OAUTH_COOKIE_SEC * 1000);
}

export function readLink(db: Db, sealed: string | undefined, now: number = Date.now()): PendingLink | null {
  const link = openSealed<PendingLink>(getSecret(db), LINK_PURPOSE, sealed, now);
  return link && isOAuthProvider(link.provider) ? link : null;
}

/** Connects the waiting provider account to the user who has just logged in, if the address is theirs. */
export function completeLink(db: Db, userId: string, sealed: string | undefined, now: number = Date.now()): boolean {
  const link = readLink(db, sealed, now);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as UserRow | undefined;
  if (!link || !user || user.email.toLowerCase() !== link.email) return false;
  return db.transaction(() => connect(db, user, link, now))();
}
