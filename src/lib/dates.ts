import type { DisplayStatus, QuoteStatus } from './types';

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Strict `YYYY-MM-DD` calendar-date check (rejects 2026-02-30). */
export function isValidDate(value: string): boolean {
  const m = DATE_RE.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/** Today's date (UTC) as `YYYY-MM-DD`. */
export function todayIso(now: number | Date = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** A quote is valid through the end (UTC) of its valid-until date. */
export function isPastDate(date: string | null, today: string): boolean {
  return date !== null && date < today;
}

/**
 * Status shown to humans. Only quotes that are waiting on the client (sent or
 * viewed) can expire; drafts, accepted quotes and pending revision requests keep
 * their own status.
 */
export function displayStatus(quote: { status: QuoteStatus; valid_until: string | null }, today: string): DisplayStatus {
  if ((quote.status === 'sent' || quote.status === 'viewed') && isPastDate(quote.valid_until, today)) return 'expired';
  return quote.status;
}
