import { beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '@/lib/db';
import { listAudit } from '@/lib/audit';
import { getBranding, readLogo, renameWorkspace, updateBranding } from '@/lib/services/branding';
import { EXE, expectCode, JPG, makeTenant, PNG, reload, setPlan, testDb } from '../helpers';

let db: Db;
beforeEach(() => {
  db = testDb();
});

describe('branding (custom logo & colour, Pro and Business)', () => {
  it('is refused on Free and allowed on Pro', async () => {
    const free = await makeTenant(db);
    const pro = await makeTenant(db, { plan: 'pro' });
    await expectCode(() => updateBranding(db, free.workspace, free.actor, { color: '#112233' }), 'plan_required');
    updateBranding(db, pro.workspace, pro.actor, { color: '#112233', logo: JPG });
    expect(getBranding(reload(db, pro).workspace)).toEqual({ color: '#112233', hasLogo: true });
    expect(readLogo(reload(db, pro).workspace)).toMatchObject({ mime: 'image/jpeg' });
  });

  it('stores a validated colour and logo on Business', async () => {
    const t = await makeTenant(db, { plan: 'business' });
    updateBranding(db, t.workspace, t.actor, { color: '#AABBCC', logo: PNG });
    const ws = reload(db, t).workspace;
    expect(getBranding(ws)).toEqual({ color: '#aabbcc', hasLogo: true });
    expect(readLogo(ws)).toMatchObject({ mime: 'image/png' });
    expect(readLogo(ws)!.bytes.equals(PNG)).toBe(true);
    expect(listAudit(db, ws.id)[0]!.action).toBe('workspace.branding_updated');
  });

  it.each(['red', '#12345', '#12345g', 'url(javascript:1)', '#112233; background:url(x)'])('rejects colour %j', async (color) => {
    const t = await makeTenant(db, { plan: 'business' });
    await expectCode(() => updateBranding(db, t.workspace, t.actor, { color }), 'color_invalid');
  });

  it('rejects logos that are not PNG/JPG or are too large', async () => {
    const t = await makeTenant(db, { plan: 'business' });
    await expectCode(() => updateBranding(db, t.workspace, t.actor, { color: '', logo: EXE }), 'logo_invalid');
    await expectCode(() => updateBranding(db, t.workspace, t.actor, { color: '', logo: Buffer.from('<svg onload=alert(1)>') }), 'logo_invalid');
    const huge = Buffer.concat([PNG, Buffer.alloc(1024 * 1024)]);
    await expectCode(() => updateBranding(db, t.workspace, t.actor, { color: '', logo: huge }), 'logo_invalid');
  });

  it('removes the logo on request and hides branding after a downgrade', async () => {
    const t = await makeTenant(db, { plan: 'business' });
    updateBranding(db, t.workspace, t.actor, { color: '#aabbcc', logo: PNG });
    setPlan(db, t.workspace.id, 'free');
    const downgraded = reload(db, t).workspace;
    expect(getBranding(downgraded)).toEqual({ color: null, hasLogo: false });
    expect(readLogo(downgraded)).toBeNull();

    setPlan(db, t.workspace.id, 'business');
    updateBranding(db, reload(db, t).workspace, t.actor, { color: '', removeLogo: true });
    expect(getBranding(reload(db, t).workspace)).toEqual({ color: null, hasLogo: false });
  });

  it('renames the workspace with validation', async () => {
    const t = await makeTenant(db);
    renameWorkspace(db, t.workspace.id, '  New   Name ');
    expect(reload(db, t).workspace.name).toBe('New Name');
    await expectCode(() => renameWorkspace(db, t.workspace.id, ''), 'name_required');
  });
});
