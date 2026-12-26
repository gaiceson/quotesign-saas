import type { Db } from '../db';
import { AppError } from '../errors';
import { newId } from '../ids';
import { logAudit } from '../audit';
import { limitsFor } from '../plans';
import { requireText } from '../validate';
import { decodesFully } from '../files/decode';
import { inspectJpeg, inspectPng } from '../files/image';
import { detectFileType } from '../files/magic';
import { deleteFile, readFile, saveFile, storageKey } from '../files/storage';
import { refreshPendingInvitations } from './quotes';
import type { Actor, WorkspaceRow } from '../types';

export const MAX_LOGO_BYTES = 1024 * 1024;
const COLOR_RE = /^#[0-9a-f]{6}$/i;
const LOGO_LIMITS = { maxDimension: 2000, maxDecodedBytes: 2000 * 2000 * 8 + 4096 };

/**
 * The seller's name is part of every signed document. Renaming therefore bumps
 * the revision of quotes that are out for signature: a client who still has the
 * old name on screen is asked to review again instead of signing under a name
 * they never saw.
 */
export function renameWorkspace(db: Db, workspaceId: string, nameRaw: unknown, now: number = Date.now()): void {
  const name = requireText(nameRaw, 100);
  db.transaction(() => {
    const current = db.prepare('SELECT name FROM workspaces WHERE id = ?').get(workspaceId) as { name: string } | undefined;
    if (!current || current.name === name) return;
    db.prepare('UPDATE workspaces SET name = ? WHERE id = ?').run(name, workspaceId);
    db.prepare(`UPDATE quotes SET revision = revision + 1, updated_at = ? WHERE workspace_id = ? AND status IN ('sent','viewed','revision_requested')`).run(now, workspaceId);
    // Invitations that have not gone out yet must carry the new name too.
    refreshPendingInvitations(db, workspaceId);
  }).immediate();
}

/** Brand settings (Pro and Business): accent colour and logo on the client portal and certificate. */
export async function updateBranding(
  db: Db,
  workspace: WorkspaceRow,
  actor: Actor,
  input: { color: string; logo?: Uint8Array | null; removeLogo?: boolean },
): Promise<void> {
  if (!limitsFor(workspace).branding) throw new AppError('plan_required');
  const color = input.color.trim();
  if (color && !COLOR_RE.test(color)) throw new AppError('color_invalid');

  // null: the logo is left as it is.
  let logo: { key: string | null; mime: string | null } | null = null;
  if (input.logo && input.logo.byteLength > 0) {
    if (input.logo.byteLength > MAX_LOGO_BYTES) throw new AppError('logo_invalid');
    const mime = detectFileType(input.logo);
    // Magic bytes pick the format; the file must then be well-formed and within the size limits,
    // and finally a picture that a real decoder can decode to the last pixel.
    const image = mime === 'image/png' ? inspectPng(input.logo, LOGO_LIMITS) : mime === 'image/jpeg' ? inspectJpeg(input.logo, LOGO_LIMITS) : null;
    if ((mime !== 'image/png' && mime !== 'image/jpeg') || !image) throw new AppError('logo_invalid');
    if (!(await decodesFully(input.logo, LOGO_LIMITS.maxDimension ** 2))) throw new AppError('logo_invalid');
    logo = { key: storageKey(workspace.id, newId()), mime };
    saveFile(logo.key!, input.logo);
  } else if (input.removeLogo) {
    logo = { key: null, mime: null };
  }

  // The file that goes is the one the database points to when the change is made, not the one this
  // request started with: two uploads at once must not leave a file nothing refers to.
  let displaced: string | null = null;
  try {
    db.transaction(() => {
      const current = db.prepare('SELECT brand_logo_key AS key, brand_logo_mime AS mime FROM workspaces WHERE id = ?').get(workspace.id) as { key: string | null; mime: string | null };
      const next = logo ?? current;
      displaced = logo && current.key !== logo.key ? current.key : null;
      db.prepare('UPDATE workspaces SET brand_color = ?, brand_logo_key = ?, brand_logo_mime = ? WHERE id = ?').run(color ? color.toLowerCase() : null, next.key, next.mime, workspace.id);
      logAudit(db, { workspaceId: workspace.id, actor, action: 'workspace.branding_updated', entityType: 'workspace', entityId: workspace.id });
    }).immediate();
  } catch (e) {
    if (logo?.key) deleteFile(logo.key);
    throw e;
  }
  if (displaced) deleteFile(displaced);
}

export interface Branding {
  color: string | null;
  hasLogo: boolean;
}

/** Branding only applies while the workspace is entitled to custom branding. */
export function getBranding(workspace: WorkspaceRow, now: number = Date.now()): Branding {
  if (!limitsFor(workspace, now).branding) return { color: null, hasLogo: false };
  return { color: workspace.brand_color, hasLogo: Boolean(workspace.brand_logo_key) };
}

export function readLogo(workspace: WorkspaceRow): { bytes: Buffer; mime: string } | null {
  if (!getBranding(workspace).hasLogo || !workspace.brand_logo_key || !workspace.brand_logo_mime) return null;
  const bytes = readFile(workspace.brand_logo_key);
  return bytes ? { bytes, mime: workspace.brand_logo_mime } : null;
}
