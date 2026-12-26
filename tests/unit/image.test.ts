import { crc32 as zlibCrc32, deflateSync } from 'node:zlib';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { decodesFully } from '@/lib/files/decode';
import { crc32, inspectJpeg, inspectPng } from '@/lib/files/image';
import { JPG, jpgClaiming, jpgCutScan, jpgGarbledScan, makeIndexedPng, makePng, makeRgbPng, pngChunk, PNG_SIGNATURE, RGB_INK } from '../helpers';

const LIMITS = { maxDimension: 2000, maxDecodedBytes: 8 * 1024 * 1024 };

/** An independent decoder (libvips). Resolves to whether it can fully decode the bytes. */
async function decodes(bytes: Uint8Array): Promise<boolean> {
  try {
    await sharp(bytes, { failOn: 'error' }).raw().toBuffer();
    return true;
  } catch {
    return false;
  }
}

interface Header {
  width: number;
  height: number;
  depth?: number;
  type?: number;
  interlace?: number;
  compression?: number;
  filter?: number;
}

/** Builds a PNG from an IHDR description and raw (already filtered) scanline bytes. */
function png(o: Header, raw: Buffer, opts: { split?: number; palette?: number | null; extra?: Buffer[] } = {}): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(o.width, 0);
  ihdr.writeUInt32BE(o.height, 4);
  ihdr.set([o.depth ?? 8, o.type ?? 6, o.compression ?? 0, o.filter ?? 0, o.interlace ?? 0], 8);
  const z = deflateSync(raw);
  const idat = opts.split ? [pngChunk('IDAT', z.subarray(0, opts.split)), pngChunk('IDAT', z.subarray(opts.split))] : [pngChunk('IDAT', z)];
  // Indexed images get a palette unless the test asks for none.
  const entries = opts.palette === undefined ? (o.type === 3 ? 2 : null) : opts.palette;
  const plte = entries === null ? [] : [pngChunk('PLTE', Buffer.alloc(entries * 3, 0x40))];
  return Buffer.concat([PNG_SIGNATURE, pngChunk('IHDR', ihdr), pngChunk('tEXt', Buffer.from('Software\0test')), ...plte, ...(opts.extra ?? []), ...idat, pngChunk('IEND', Buffer.alloc(0))]);
}

/** Canvas-like pixels: transparent, with antialiased dark strokes. Returns the raw RGBA and how many pixels show on white. */
function strokes(width: number, height: number): { rgba: Buffer; visible: number } {
  const rgba = Buffer.alloc(width * height * 4);
  let visible = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const onStroke = Math.abs(y - (height / 2 + 20 * Math.sin(x / 17))) < 2 || Math.abs(x - y * 3) < 2;
      if (!onStroke) continue;
      const alpha = (x * 7 + y * 13) % 256; // every level of antialiasing, including invisible ones
      rgba.set([0x16, 0x20, 0x2e, alpha], (y * width + x) * 4);
      const luminance = (299 * 0x16 + 587 * 0x20 + 114 * 0x2e) / 1000;
      if ((alpha * luminance + (255 - alpha) * 255) / 255 < 200) visible += 1;
    }
  }
  return { rgba, visible };
}

describe('crc32', () => {
  it.each(['', 'IEND', 'The quick brown fox jumps over the lazy dog'])('matches zlib for %j', (text) => {
    expect(crc32(Buffer.from(text))).toBe(zlibCrc32(Buffer.from(text)));
  });

  it('matches the well-known check value', () => {
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
  });
});

describe('inspectPng', () => {
  it('reads a real RGBA image and measures what was drawn', () => {
    expect(inspectPng(makePng(600, 180), LIMITS)).toEqual({ width: 600, height: 180, ink: 40 });
    expect(inspectPng(makePng(600, 180, { ink: false }), LIMITS)).toEqual({ width: 600, height: 180, ink: 0 });
  });

  it('works on a view into a larger buffer', () => {
    const file = makePng(8, 8);
    const padded = Buffer.concat([Buffer.alloc(7, 1), file, Buffer.alloc(5, 1)]);
    expect(inspectPng(new Uint8Array(padded.buffer, padded.byteOffset + 7, file.length), LIMITS)).toMatchObject({ width: 8, height: 8 });
  });

  it.each<[string, Header, number, boolean]>([
    ['8-bit grayscale', { width: 5, height: 3, type: 0 }, (5 + 1) * 3, true],
    ['1-bit grayscale', { width: 9, height: 2, type: 0, depth: 1 }, (2 + 1) * 2, false],
    ['16-bit RGB', { width: 4, height: 2, type: 2, depth: 16 }, (24 + 1) * 2, false],
    ['4-bit palette', { width: 5, height: 2, type: 3, depth: 4 }, (3 + 1) * 2, false],
    ['grayscale with alpha', { width: 3, height: 3, type: 4 }, (6 + 1) * 3, true],
    // Adam7, 8-bit gray, 5×5: passes of 1×1, 1×1, 2×1, 1×2, 3×1, 2×3 and 5×2 pixels (25 in all), one filter byte per row.
    ['interlaced grayscale', { width: 5, height: 5, type: 0, interlace: 1 }, 2 + 2 + 3 + 4 + 4 + 9 + 12, false],
    // 1×1 interlaced: only the first pass has any pixels.
    ['a single interlaced pixel', { width: 1, height: 1, type: 6, interlace: 1 }, 5, false],
  ])('accepts %s with exactly the right amount of pixel data, as a real decoder does', async (_label, header, bytes, measurable) => {
    const file = png(header, Buffer.alloc(bytes));
    const info = inspectPng(file, LIMITS);
    expect(info).toMatchObject({ width: header.width, height: header.height });
    // Ink is only measured for the formats a canvas produces.
    expect(info!.ink === null).toBe(!measurable);
    expect(await decodes(file)).toBe(true);
    expect(inspectPng(png(header, Buffer.alloc(bytes - 1)), LIMITS)).toBeNull();
    expect(inspectPng(png(header, Buffer.alloc(bytes + 1)), LIMITS)).toBeNull();
  });

  it('accepts pixel data split over several IDAT chunks', () => {
    expect(inspectPng(png({ width: 4, height: 4 }, Buffer.alloc(68, 0), { split: 5 }), LIMITS)).toMatchObject({ width: 4, height: 4 });
  });

  it.each<[string, Header, number]>([
    ['an impossible colour type', { width: 2, height: 2, type: 5 }, 18],
    ['a bit depth the colour type does not allow', { width: 2, height: 2, type: 2, depth: 4 }, 18],
    ['an unknown compression method', { width: 2, height: 2, compression: 1 }, 18],
    ['an unknown filter method', { width: 2, height: 2, filter: 1 }, 18],
    ['an unknown interlace method', { width: 2, height: 2, interlace: 2 }, 18],
    ['zero width', { width: 0, height: 2 }, 2],
    ['a width over the limit', { width: 2001, height: 1 }, 8005],
    ['a height over the limit', { width: 1, height: 2001 }, 2001 * 5],
  ])('rejects %s', (_label, header, bytes) => {
    expect(inspectPng(png(header, Buffer.alloc(bytes)), LIMITS)).toBeNull();
  });

  it('rejects an unknown scanline filter', () => {
    const raw = Buffer.alloc(18);
    raw[9] = 5;
    expect(inspectPng(png({ width: 2, height: 2 }, raw), LIMITS)).toBeNull();
    raw[9] = 4;
    expect(inspectPng(png({ width: 2, height: 2 }, raw), LIMITS)).toMatchObject({ ink: 0 });
  });

  it('refuses to inflate more than the header allows (decompression bomb)', () => {
    expect(inspectPng(png({ width: 2, height: 2 }, Buffer.alloc(50 * 1024 * 1024)), LIMITS)).toBeNull();
    expect(inspectPng(makePng(2000, 2000), { maxDimension: 2000, maxDecodedBytes: 1024 })).toBeNull();
  });

  it.each<[string, () => Buffer]>([
    ['nothing', () => Buffer.alloc(0)],
    ['only the signature', () => PNG_SIGNATURE],
    ['a file that does not start with IHDR', () => Buffer.concat([PNG_SIGNATURE, pngChunk('IDAT', deflateSync(Buffer.alloc(18))), pngChunk('IEND', Buffer.alloc(0))])],
    [
      'two IHDR chunks',
      () => {
        const file = makePng(2, 2);
        return Buffer.concat([file.subarray(0, 33), file.subarray(8, 33), file.subarray(33)]);
      },
    ],
    [
      'a chunk length that runs past the end',
      () => {
        const file = Buffer.from(makePng(2, 2));
        file.writeUInt32BE(0x7fffffff, 33);
        return file;
      },
    ],
    ['no IEND', () => makePng(2, 2).subarray(0, -12)],
    ['bytes after IEND', () => Buffer.concat([makePng(2, 2), Buffer.from([0])])],
    ['an IEND chunk that carries data', () => Buffer.concat([makePng(2, 2).subarray(0, -12), pngChunk('IEND', Buffer.from([1]))])],
    ['pixel data interrupted by another chunk', () => Buffer.concat([png({ width: 4, height: 4 }, Buffer.alloc(68)).subarray(0, -12), pngChunk('tEXt', Buffer.from('a\0b')), pngChunk('IDAT', Buffer.alloc(0)), pngChunk('IEND', Buffer.alloc(0))])],
    // A chunk decoders must understand (capital first letter) but do not.
    ['an unknown critical chunk', () => png({ width: 2, height: 2 }, Buffer.alloc(18), { extra: [pngChunk('ABCD', Buffer.from('x'))] })],
  ])('rejects %s', (_label, file) => {
    expect(inspectPng(file(), LIMITS)).toBeNull();
  });

  it.each<[string, () => Buffer]>([
    ['an indexed image without its palette', () => png({ width: 5, height: 2, type: 3, depth: 4 }, Buffer.alloc(8), { palette: null })],
    ['a palette larger than the bit depth can address', () => png({ width: 5, height: 2, type: 3, depth: 1 }, Buffer.alloc(4), { palette: 3 })],
    ['a palette after the pixel data', () => Buffer.concat([png({ width: 5, height: 2, type: 3, depth: 4 }, Buffer.alloc(8), { palette: null }).subarray(0, -12), pngChunk('PLTE', Buffer.alloc(6)), pngChunk('IEND', Buffer.alloc(0))])],
    ['a second palette', () => png({ width: 5, height: 2, type: 3, depth: 4 }, Buffer.alloc(8), { extra: [pngChunk('PLTE', Buffer.alloc(6))] })],
    ['a palette that is not whole RGB entries', () => png({ width: 5, height: 2, type: 3, depth: 4 }, Buffer.alloc(8), { palette: null, extra: [pngChunk('PLTE', Buffer.alloc(5))] })],
    ['a greyscale image with a palette', () => png({ width: 5, height: 3, type: 0 }, Buffer.alloc(18), { palette: 2 })],
  ])('rejects %s', (_label, file) => {
    expect(inspectPng(file(), LIMITS)).toBeNull();
  });

  it('does not count ink when a tRNS chunk can make any of it transparent', async () => {
    // Without the chunk every dark pixel is there to see.
    expect(inspectPng(makeRgbPng(), LIMITS)).toEqual({ width: 600, height: 180, ink: 120 });
    // With it, the "stroke" is the transparent colour: a real decoder shows nothing at all.
    const invisible = makeRgbPng(600, 180, RGB_INK);
    expect(inspectPng(invisible, LIMITS)).toEqual({ width: 600, height: 180, ink: null });
    const { data, info } = await sharp(invisible).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    expect(info.channels).toBe(4);
    let opaqueDark = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i]! < 128 && data[i + 3]! > 0) opaqueDark += 1;
    expect(opaqueDark).toBe(0);
    // The same holds whichever colour it names, and for greyscale.
    expect(inspectPng(makeRgbPng(600, 180, [255, 255, 255]), LIMITS)).toMatchObject({ ink: null });
    expect(inspectPng(png({ width: 5, height: 3, type: 0 }, Buffer.alloc(18), { extra: [pngChunk('tRNS', Buffer.from([0, 0]))] }), LIMITS)).toEqual({ width: 5, height: 3, ink: null });
    expect(inspectPng(png({ width: 5, height: 3, type: 0 }, Buffer.alloc(18)), LIMITS)).toEqual({ width: 5, height: 3, ink: 15 });
  });

  it.each<[string, () => Buffer]>([
    ['two tRNS chunks', () => png({ width: 5, height: 3, type: 0 }, Buffer.alloc(18), { extra: [pngChunk('tRNS', Buffer.from([0, 0])), pngChunk('tRNS', Buffer.from([0, 1]))] })],
    ['a tRNS chunk after the pixel data', () => Buffer.concat([png({ width: 5, height: 3, type: 0 }, Buffer.alloc(18)).subarray(0, -12), pngChunk('tRNS', Buffer.from([0, 0])), pngChunk('IEND', Buffer.alloc(0))])],
  ])('rejects %s', (_label, file) => {
    expect(inspectPng(file(), LIMITS)).toBeNull();
  });

  it('agrees with a real decoder that a palette-less indexed image cannot be shown', async () => {
    expect(inspectPng(makeIndexedPng(false), LIMITS)).toBeNull();
    expect(await decodes(makeIndexedPng(false))).toBe(false);
    expect(inspectPng(makeIndexedPng(true), LIMITS)).toEqual({ width: 4, height: 4, ink: null });
    expect(await decodes(makeIndexedPng(true))).toBe(true);
    expect(await decodes(png({ width: 5, height: 2, type: 3, depth: 4 }, Buffer.alloc(8), { palette: null }))).toBe(false);
    expect(await decodes(png({ width: 5, height: 2, type: 3, depth: 4 }, Buffer.alloc(8)))).toBe(true);
  });

  it('rejects every single-byte corruption of a valid file', () => {
    const file = makePng(24, 6);
    const accepted: number[] = [];
    for (let i = 0; i < file.length; i++) {
      const damaged = Buffer.from(file);
      damaged[i] = damaged[i]! ^ 0x20;
      if (inspectPng(damaged, LIMITS)) accepted.push(i);
    }
    expect(accepted).toEqual([]);
  });

  it('rejects every truncation of a valid file', () => {
    const file = makePng(24, 6);
    for (let length = 0; length < file.length; length++) expect(inspectPng(file.subarray(0, length), LIMITS), `first ${length} bytes`).toBeNull();
  });
});

describe('inspectPng on files written by a real encoder', () => {
  const { rgba, visible } = strokes(600, 180);
  const base = () => sharp(rgba, { raw: { width: 600, height: 180, channels: 4 } });

  it.each<[string, () => Promise<Buffer>, boolean]>([
    ['adaptive scanline filters', () => base().png({ adaptiveFiltering: true }).toBuffer(), true],
    ['no scanline filtering', () => base().png({ adaptiveFiltering: false, compressionLevel: 1 }).toBuffer(), true],
    ['interlacing', () => base().png({ progressive: true }).toBuffer(), false],
    ['a palette', () => base().png({ palette: true, colours: 16 }).toBuffer(), false],
    ['16-bit samples', () => base().toColourspace('rgb16').png().toBuffer(), false],
  ])('accepts a canvas-sized drawing saved with %s', async (_label, encode, measurable) => {
    const file = await encode();
    const info = inspectPng(file, LIMITS);
    expect(info).toMatchObject({ width: 600, height: 180 });
    // The ink count is computed from un-filtered pixels, so it must equal what was drawn, whatever filters the encoder chose.
    expect(info!.ink).toBe(measurable ? visible : null);
  });

  it('counts ink in greyscale and opaque images too', async () => {
    // Flattening rounds each blended pixel, so the few that sit exactly on the threshold may fall either way.
    const near = (ink: number | null) => Math.abs((ink ?? 0) - visible) / visible;
    const opaque = await base().flatten({ background: '#ffffff' }).png().toBuffer();
    expect(near(inspectPng(opaque, LIMITS)!.ink)).toBeLessThan(0.02);
    const grey = await base().flatten({ background: '#ffffff' }).greyscale().png().toBuffer();
    expect(near(inspectPng(grey, LIMITS)!.ink)).toBeLessThan(0.05);
  });

  it.each<[string, { r: number; g: number; b: number; alpha: number }]>([
    ['fully white', { r: 255, g: 255, b: 255, alpha: 1 }],
    ['fully transparent with dark colour underneath', { r: 10, g: 10, b: 10, alpha: 0 }],
    ['almost transparent', { r: 0, g: 0, b: 0, alpha: 0.1 }],
    ['a pale yellow nobody could read on paper', { r: 255, g: 255, b: 200, alpha: 1 }],
  ])('finds no ink in a %s image', async (_label, background) => {
    const file = await sharp({ create: { width: 600, height: 180, channels: 4, background } }).png().toBuffer();
    expect(inspectPng(file, LIMITS)).toEqual({ width: 600, height: 180, ink: 0 });
  });

  it('finds ink everywhere in a solid dark image', async () => {
    const file = await sharp({ create: { width: 30, height: 10, channels: 4, background: { r: 22, g: 32, b: 46, alpha: 1 } } }).png().toBuffer();
    expect(inspectPng(file, LIMITS)!.ink).toBe(300);
  });
});

describe('inspectJpeg', () => {
  const picture = () => sharp({ create: { width: 320, height: 120, channels: 3, background: { r: 31, g: 78, b: 121 } } });

  it('reads the inline fixture, which a real decoder reads too', async () => {
    expect(inspectJpeg(JPG, LIMITS)).toEqual({ width: 64, height: 24, ink: null });
    expect(await decodes(JPG)).toBe(true);
  });

  it.each<[string, () => Promise<Buffer>]>([
    ['baseline', () => picture().jpeg().toBuffer()],
    ['progressive', () => picture().jpeg({ progressive: true }).toBuffer()],
    ['optimised (mozjpeg)', () => picture().jpeg({ mozjpeg: true }).toBuffer()],
    ['greyscale', () => picture().greyscale().jpeg().toBuffer()],
    ['4:4:4', () => picture().jpeg({ chromaSubsampling: '4:4:4' }).toBuffer()],
    ['with EXIF and an ICC profile', () => picture().withExif({ IFD0: { Copyright: 'Acme Inc.' } }).withIccProfile('srgb').jpeg().toBuffer()],
    ['a noisy photo-like image', () => sharp(Buffer.from(Array.from({ length: 96 * 64 * 3 }, (_, i) => (i * 2654435761) >>> 24)), { raw: { width: 96, height: 64, channels: 3 } }).jpeg({ quality: 90 }).toBuffer()],
  ])('accepts a %s JPEG from a real encoder', async (_label, encode) => {
    const file = await encode();
    expect(inspectJpeg(file, LIMITS)).toMatchObject({ ink: null });
    expect(inspectJpeg(file, LIMITS)!.width).toBeGreaterThan(0);
  });

  it('rejects every truncation of a valid file', async () => {
    const file = await picture().jpeg({ progressive: true }).toBuffer();
    for (let length = 0; length < file.length; length++) expect(inspectJpeg(file.subarray(0, length), LIMITS), `first ${length} bytes`).toBeNull();
  });

  it.each<[string, () => Buffer]>([
    ['nothing', () => Buffer.alloc(0)],
    ['only the magic bytes', () => Buffer.from([0xff, 0xd8, 0xff, 0xe0])],
    ['magic bytes followed by junk', () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 2)])],
    // Headers alone are not a picture: this is what the previous fixture looked like.
    ['a frame header without any scan', () => Buffer.concat([JPG.subarray(0, JPG.indexOf(Buffer.from([0xff, 0xda]))), Buffer.from([0xff, 0xd9])])],
    ['a scan without data', () => Buffer.concat([JPG.subarray(0, JPG.indexOf(Buffer.from([0xff, 0xda])) + 14), Buffer.from([0xff, 0xd9])])],
    ['a scan before the frame header', () => Buffer.concat([JPG.subarray(0, 2), JPG.subarray(JPG.indexOf(Buffer.from([0xff, 0xda])))])],
    ['a file without quantisation tables', () => Buffer.concat([JPG.subarray(0, 2), JPG.subarray(JPG.indexOf(Buffer.from([0xff, 0xc0])))])],
    ['two frame headers', () => Buffer.concat([JPG.subarray(0, JPG.indexOf(Buffer.from([0xff, 0xc4]))), JPG.subarray(JPG.indexOf(Buffer.from([0xff, 0xc0])))])],
    ['an arithmetic-coded frame', () => {
      const copy = Buffer.from(JPG);
      copy[JPG.indexOf(Buffer.from([0xff, 0xc0])) + 1] = 0xc9;
      return copy;
    }],
    ['12-bit samples', () => {
      const copy = Buffer.from(JPG);
      copy[JPG.indexOf(Buffer.from([0xff, 0xc0])) + 4] = 12;
      return copy;
    }],
    ['a file without its end marker', () => JPG.subarray(0, -2)],
    ['bytes after the end marker', () => Buffer.concat([JPG, Buffer.from('<script>alert(1)</script>')])],
    ['a segment that runs past the end', () => Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xff, 0x00, 0xff, 0xd9])],
    ['zero height', () => jpgClaiming(100, 0)],
    ['a width over the limit', () => jpgClaiming(2001, 100)],
    ['a PNG', () => makePng(4, 4)],
  ])('rejects %s', (_label, file) => {
    expect(inspectJpeg(file(), LIMITS)).toBeNull();
  });

  it('agrees with a real decoder about header-only and truncated files', async () => {
    const headersOnly = Buffer.concat([JPG.subarray(0, JPG.indexOf(Buffer.from([0xff, 0xda]))), Buffer.from([0xff, 0xd9])]);
    expect(await decodes(headersOnly)).toBe(false);
    expect(await decodes(JPG.subarray(0, 40))).toBe(false);
  });
});

describe('decodesFully (a real decoder reads every pixel)', () => {
  const MAX = 2000 * 2000;
  const noise = () => sharp(Buffer.from(Array.from({ length: 96 * 64 * 3 }, (_, i) => (i * 2654435761) >>> 24)), { raw: { width: 96, height: 64, channels: 3 } });

  it.each<[string, () => Buffer | Promise<Buffer>]>([
    ['the inline JPEG fixture', () => JPG],
    ['a baseline JPEG', () => noise().jpeg({ quality: 90 }).toBuffer()],
    ['a progressive JPEG', () => noise().jpeg({ progressive: true }).toBuffer()],
    ['a JPEG with EXIF and an ICC profile', () => noise().withExif({ IFD0: { Copyright: 'Acme Inc.' } }).withIccProfile('srgb').jpeg().toBuffer()],
    ['a greyscale JPEG', () => noise().greyscale().jpeg().toBuffer()],
    ['an RGBA PNG', () => makePng(64, 24)],
    ['an RGB PNG with a transparent colour', () => makeRgbPng(64, 24, RGB_INK)],
    ['an indexed PNG', () => makeIndexedPng(true)],
    ['an interlaced PNG', () => noise().png({ progressive: true }).toBuffer()],
  ])('accepts %s', async (_label, file) => {
    expect(await decodesFully(await file(), MAX)).toBe(true);
  });

  // These pass every structural check (markers, tables, lengths, end marker): only decoding tells.
  it.each<[string, (file: Buffer) => Buffer]>([
    ['picture data that stops half way', jpgCutScan],
    ['overwritten picture data', jpgGarbledScan],
  ])('rejects a JPEG with %s, which looks well-formed from its structure', async (_label, damage) => {
    for (const original of [JPG, await noise().jpeg({ quality: 90 }).toBuffer(), await noise().jpeg({ progressive: true }).toBuffer()]) {
      const file = damage(original);
      expect(inspectJpeg(file, LIMITS)).not.toBeNull();
      expect(await decodesFully(file, MAX)).toBe(false);
    }
  });

  it('rejects what is not an image, and images larger than allowed', async () => {
    expect(await decodesFully(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), MAX)).toBe(false);
    expect(await decodesFully(Buffer.alloc(0), MAX)).toBe(false);
    expect(await decodesFully(makeIndexedPng(false), MAX)).toBe(false);
    expect(await decodesFully(makePng(64, 24), 64 * 24)).toBe(true);
    expect(await decodesFully(makePng(64, 24), 64 * 24 - 1)).toBe(false);
  });
});
