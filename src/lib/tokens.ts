import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Db } from './db';
import { secretEnv } from './env';

/** SHA-256 hex. Session tokens are only ever persisted in this form. */
export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

/**
 * Signing secret for magic links. Uses APP_SECRET when it is strong enough,
 * otherwise a random secret generated once and kept in the database, so the
 * app never runs with a guessable default.
 */
export function getSecret(db: Db, env: Record<string, string | undefined> = process.env): string {
  // A placeholder copied from .env.example is public, so it is never used as the signing key.
  const fromEnv = secretEnv('APP_SECRET', env);
  if (fromEnv.length >= 32) return fromEnv;
  const row = db.prepare(`SELECT value FROM app_meta WHERE key = 'secret'`).get() as { value: string } | undefined;
  if (row) return row.value;
  const generated = randomBytes(48).toString('base64url');
  db.prepare(`INSERT OR IGNORE INTO app_meta (key, value) VALUES ('secret', ?)`).run(generated);
  return (db.prepare(`SELECT value FROM app_meta WHERE key = 'secret'`).get() as { value: string }).value;
}

function sign(secret: string, quoteId: string, version: number): string {
  return createHmac('sha256', secret).update(`quote:${quoteId}:${version}`).digest('base64url');
}

/**
 * Magic-link token = `<quoteId>.<HMAC(secret, quoteId, tokenVersion)>`.
 * Nothing token-shaped is stored: the link can be re-derived for the owner at
 * any time, and bumping `token_version` revokes every previously issued link.
 */
export function signQuoteToken(secret: string, quoteId: string, version: number): string {
  return `${quoteId}.${sign(secret, quoteId, version)}`;
}

/** `<payload>.<HMAC>`: a value handed to the browser that must come back unchanged, for one purpose, before it expires. */
export function seal(secret: string, purpose: string, value: object, expiresAt: number): string {
  const payload = Buffer.from(JSON.stringify({ v: value, exp: expiresAt })).toString('base64url');
  return `${payload}.${createHmac('sha256', secret).update(`${purpose}:${payload}`).digest('base64url')}`;
}

export function openSealed<T>(secret: string, purpose: string, sealed: string | undefined, now: number = Date.now()): T | null {
  const [payload, mac, ...rest] = (sealed ?? '').split('.');
  if (!payload || !mac || rest.length > 0) return null;
  const expected = createHmac('sha256', secret).update(`${purpose}:${payload}`).digest();
  const actual = Buffer.from(mac, 'base64url');
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  const { v, exp } = JSON.parse(Buffer.from(payload, 'base64url').toString()) as { v: T; exp: number };
  return now < exp ? v : null;
}

const TOKEN_RE = /^([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/;

export function parseQuoteToken(token: string): { quoteId: string; signature: string } | null {
  const m = TOKEN_RE.exec(token);
  return m ? { quoteId: m[1]!, signature: m[2]! } : null;
}

export function verifyQuoteToken(secret: string, token: string, version: number): boolean {
  const parsed = parseQuoteToken(token);
  if (!parsed) return false;
  const expected = Buffer.from(sign(secret, parsed.quoteId, version));
  const actual = Buffer.from(parsed.signature);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
