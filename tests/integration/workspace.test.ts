import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '@/lib/db';
import { listAudit } from '@/lib/audit';
import { uploadRoot } from '@/lib/files/storage';
import { getBranding, readLogo, renameWorkspace, updateBranding } from '@/lib/services/branding';
import sharp from 'sharp';
import { EXE, expectCode, JPG, jpgClaiming, jpgCutScan, jpgGarbledScan, makeIndexedPng, makePng, makeRgbPng, makeTenant, PNG, reload, RGB_INK, setPlan, testDb } from '../helpers';

let db: Db;
beforeEach(() => {
  db = testDb();
});

describe('branding (custom logo & colour, Pro and Business)', () => {
  it('is refused on Free and allowed on Pro', async () => {
    const free = await makeTenant(db);
    const pro = await makeTenant(db, { plan: 'pro' });
    await expectCode(() => updateBranding(db, free.workspace, free.actor, { color: '#112233' }), 'plan_required');
    await updateBranding(db, pro.workspace, pro.actor, { color: '#112233', logo: JPG });
    expect(getBranding(reload(db, pro).workspace)).toEqual({ color: '#112233', hasLogo: true });
    expect(readLogo(reload(db, pro).workspace)).toMatchObject({ mime: 'image/jpeg' });
  });

  it('stores a validated colour and logo on Business', async () => {
    const t = await makeTenant(db, { plan: 'business' });
    await updateBranding(db, t.workspace, t.actor, { color: '#AABBCC', logo: PNG });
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

  it.each([
    ['a PNG with a damaged checksum', () => Buffer.from(PNG).fill(0xff, 40, 44)],
    ['a PNG cut short', () => PNG.subarray(0, PNG.length - 20)],
    ['a PNG with a script appended', () => Buffer.concat([PNG, Buffer.from('<script>alert(1)</script>')])],
    ['a PNG wider than 2000 pixels', () => makePng(2001, 4)],
    ['a JPG with only the right first bytes', () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 2)])],
    ['a JPG cut short', () => JPG.subarray(0, JPG.length - 2)],
    ['a JPG without a frame header', () => Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xd9])],
    ['a JPG that is only headers, without picture data', () => Buffer.concat([JPG.subarray(0, JPG.indexOf(Buffer.from([0xff, 0xda]))), Buffer.from([0xff, 0xd9])])],
    ['a JPG with a script appended', () => Buffer.concat([JPG, Buffer.from('<script>alert(1)</script>')])],
    ['a JPG taller than 2000 pixels', () => jpgClaiming(100, 2001)],
    ['an indexed PNG without a palette', () => makeIndexedPng(false)],
    // Well-formed as far as markers and lengths go; only a decoder finds the picture is damaged.
    ['a JPG whose picture data stops half way', () => jpgCutScan()],
    ['a JPG whose picture data was overwritten', () => jpgGarbledScan()],
  ])('rejects %s as a logo', async (_label, file) => {
    const t = await makeTenant(db, { plan: 'business' });
    await expectCode(() => updateBranding(db, t.workspace, t.actor, { color: '', logo: file() }), 'logo_invalid');
    expect(getBranding(reload(db, t).workspace).hasLogo).toBe(false);
  });

  it('accepts logos up to 2000 pixels a side', async () => {
    const t = await makeTenant(db, { plan: 'business' });
    await updateBranding(db, t.workspace, t.actor, { color: '', logo: makePng(2000, 8) });
    // Unusual but valid files are fine as logos: with a palette, or with a transparent colour.
    for (const logo of [makeIndexedPng(true), makeRgbPng(64, 24, RGB_INK), JPG]) {
      await updateBranding(db, reload(db, t).workspace, t.actor, { color: '', logo });
      expect(readLogo(reload(db, t).workspace)!.bytes.equals(logo)).toBe(true);
    }
    const photo = await sharp({ create: { width: 2000, height: 2000, channels: 3, background: '#1f4e79' } }).jpeg({ progressive: true }).toBuffer();
    await updateBranding(db, reload(db, t).workspace, t.actor, { color: '', logo: photo });
    expect(readLogo(reload(db, t).workspace)).toMatchObject({ mime: 'image/jpeg' });
    expect(readLogo(reload(db, t).workspace)!.bytes.equals(photo)).toBe(true);
    await expectCode(async () => updateBranding(db, reload(db, t).workspace, t.actor, { color: '', logo: await sharp({ create: { width: 2001, height: 10, channels: 3, background: '#1f4e79' } }).jpeg().toBuffer() }), 'logo_invalid');
  });

  it('keeps exactly the file the workspace points to, also when two uploads overlap', async () => {
    const t = await makeTenant(db, { plan: 'business' });
    const stored = () => {
      const dir = path.join(uploadRoot(), t.workspace.id);
      return fs.existsSync(dir) ? fs.readdirSync(dir).map((name) => `${t.workspace.id}/${name}`) : [];
    };
    await updateBranding(db, t.workspace, t.actor, { color: '', logo: PNG });
    const first = reload(db, t).workspace;
    expect(stored()).toEqual([first.brand_logo_key]);
    // Both requests were started with the first logo in place.
    await Promise.all([updateBranding(db, first, t.actor, { color: '', logo: JPG }), updateBranding(db, first, t.actor, { color: '', logo: makeIndexedPng(true) })]);
    expect(stored()).toEqual([reload(db, t).workspace.brand_logo_key]);
    // A rejected upload leaves nothing behind either, and neither does removing the logo.
    await expectCode(() => updateBranding(db, reload(db, t).workspace, t.actor, { color: 'nope', logo: PNG }), 'color_invalid');
    await expectCode(() => updateBranding(db, reload(db, t).workspace, t.actor, { color: '', logo: jpgCutScan() }), 'logo_invalid');
    expect(stored()).toEqual([reload(db, t).workspace.brand_logo_key]);
    await updateBranding(db, first, t.actor, { color: '', removeLogo: true });
    expect(stored()).toEqual([]);
    expect(reload(db, t).workspace.brand_logo_key).toBeNull();
    // Saving only the colour keeps the logo that is there.
    await updateBranding(db, reload(db, t).workspace, t.actor, { color: '', logo: PNG });
    await updateBranding(db, first, t.actor, { color: '#112233' });
    expect(stored()).toEqual([reload(db, t).workspace.brand_logo_key]);
    expect(readLogo(reload(db, t).workspace)!.bytes.equals(PNG)).toBe(true);
  });

  it('removes the uploaded file again when the change cannot be saved', async () => {
    const t = await makeTenant(db, { plan: 'business' });
    const stored = () => fs.readdirSync(path.join(uploadRoot(), t.workspace.id)).map((name) => `${t.workspace.id}/${name}`);
    await updateBranding(db, t.workspace, t.actor, { color: '', logo: PNG });
    const before = reload(db, t).workspace.brand_logo_key;
    // The new file is on disk by the time the database refuses the change.
    db.exec(`CREATE TRIGGER refuse_logo BEFORE UPDATE OF brand_logo_key ON workspaces BEGIN SELECT RAISE(ABORT, 'database refused'); END`);
    await expect(updateBranding(db, reload(db, t).workspace, t.actor, { color: '#112233', logo: JPG })).rejects.toThrow('database refused');
    db.exec('DROP TRIGGER refuse_logo');
    expect(stored()).toEqual([before]);
    expect(reload(db, t).workspace).toMatchObject({ brand_logo_key: before, brand_color: null });
    expect(readLogo(reload(db, t).workspace)!.bytes.equals(PNG)).toBe(true);
  });

  it('removes the logo on request and hides branding after a downgrade', async () => {
    const t = await makeTenant(db, { plan: 'business' });
    await updateBranding(db, t.workspace, t.actor, { color: '#aabbcc', logo: PNG });
    setPlan(db, t.workspace.id, 'free');
    const downgraded = reload(db, t).workspace;
    expect(getBranding(downgraded)).toEqual({ color: null, hasLogo: false });
    expect(readLogo(downgraded)).toBeNull();

    setPlan(db, t.workspace.id, 'business');
    await updateBranding(db, reload(db, t).workspace, t.actor, { color: '', removeLogo: true });
    expect(getBranding(reload(db, t).workspace)).toEqual({ color: null, hasLogo: false });
  });

  it('renames the workspace with validation', async () => {
    const t = await makeTenant(db);
    renameWorkspace(db, t.workspace.id, '  New   Name ');
    expect(reload(db, t).workspace.name).toBe('New Name');
    await expectCode(() => renameWorkspace(db, t.workspace.id, ''), 'name_required');
  });
});
