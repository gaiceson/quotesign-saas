import type { Locale } from '../types';
import type { ErrorCode } from '../errors';
import type { AuditAction } from '../audit';
import type { DisplayStatus } from '../types';
import en from '../../../locales/en.json';
import es from '../../../locales/es.json';
import ja from '../../../locales/ja.json';
import ko from '../../../locales/ko.json';

export * from './config';

/** English defines the keys; a language that misses one does not compile. */
export type Dict = typeof en & {
  errors: Record<ErrorCode, string>;
  status: Record<DisplayStatus, string>;
  auditActions: Record<AuditAction, string>;
  billing: { statuses: Record<string, string> };
};

const DICTS: Record<Locale, Dict> = { en, ko, ja, es };

export function getDict(locale: Locale): Dict {
  return DICTS[locale];
}

/** Only same-site absolute paths are valid redirect targets (blocks `//evil.com`, `/\evil.com`, schemes). */
export function safeNextPath(raw: string | null | undefined, fallback = '/'): string {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\') || /[\u0000-\u001f]/.test(raw)) return fallback;
  return raw;
}

export function formatDateTime(ms: number): string {
  return new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
