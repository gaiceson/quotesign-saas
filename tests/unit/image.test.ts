import { crc32 as zlibCrc32, deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { crc32, inspectJpeg, inspectPng } from '@/lib/files/image';
import { makeJpg, makePng, pngChunk, PNG_SIGNATURE } from '../helpers';

const LIMITS = { maxDimension: 2000, maxDecodedBytes: 8 * 1024 * 1024 };

/** Builds a PNG from an IHDR description and raw (already filtered) scanline bytes. */
function png(o: { width: number; height: number; depth?: number; type?: number; interlace?: number; compression?: number; filter?: number }, raw: Buffer, split = 0): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(o.width, 0);
  ihdr.writeUInt32BE(o.height, 4);
  ihdr.set([o.depth ?? 8, o.type ?? 6, o.compression ?? 0, o.filter ?? 0, o.interlace ?? 0], 8);
  const z = deflateSync(raw);
  const idat = split ? [pngChunk('IDAT', z.subarray(0, split)), pngChunk('IDAT', z.subarray(split))] : [pngChunk('IDAT', z)];
  return Buffer.concat([PNG_SIGNATURE, pngChunk('IHDR', ihdr), pngChunk('tEXt', Buffer.from('Software\0test')), ...idat, pngChunk('IEND', Buffer.alloc(0))]);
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
  it('reads a real RGBA image', () => {
    expect(inspectPng(makePng(600, 180), LIMITS)).toEqual({ width: 600, height: 180, blank: false });
    expect(inspectPng(makePng(600, 180, { ink: false }), LIMITS)).toEqual({ width: 600, height: 180, blank: true });
  });

  it('works on a view into a larger buffer', () => {
    const file = makePng(8, 8);
    const padded = Buffer.concat([Buffer.alloc(7, 1), file, Buffer.alloc(5, 1)]);
    expect(inspectPng(new Uint8Array(padded.buffer, padded.byteOffset + 7, file.length), LIMITS)).toMatchObject({ width: 8, height: 8 });
  });

  it.each([
    ['8-bit grayscale', { width: 5, height: 3, type: 0 }, (5 + 1) * 3],
    ['1-bit grayscale', { width: 9, height: 2, type: 0, depth: 1 }, (2 + 1) * 2],
    ['16-bit RGB', { width: 4, height: 2, type: 2, depth: 16 }, (24 + 1) * 2],
    ['4-bit palette', { width: 5, height: 2, type: 3, depth: 4 }, (3 + 1) * 2],
    ['grayscale with alpha', { width: 3, height: 3, type: 4 }, (6 + 1) * 3],
    // Adam7, 8-bit gray, 5×5: passes of 1×1, 1×1, 2×1, 1×2, 3×1, 2×3 and 5×2 pixels (25 in all), one filter byte per row.
    ['interlaced grayscale', { width: 5, height: 5, type: 0, interlace: 1 }, 2 + 2 + 3 + 4 + 4 + 9 + 12],
    // 1×1 interlaced: only the first pass has any pixels.
    ['a single interlaced pixel', { width: 1, height: 1, type: 6, interlace: 1 }, 5],
  ])('accepts %s with exactly the right amount of pixel data', (_label, header, bytes) => {
    expect(inspectPng(png(header, Buffer.alloc(bytes)), LIMITS)).toMatchObject({ width: header.width, height: header.height, blank: true });
    expect(inspectPng(png(header, Buffer.alloc(bytes - 1)), LIMITS)).toBeNull();
    expect(inspectPng(png(header, Buffer.alloc(bytes + 1)), LIMITS)).toBeNull();
  });

  it('accepts pixel data split over several IDAT chunks', () => {
    expect(inspectPng(png({ width: 4, height: 4 }, Buffer.alloc(68, 0), 5), LIMITS)).toMatchObject({ width: 4, height: 4 });
  });

  it.each([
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
    expect(inspectPng(png({ width: 2, height: 2 }, raw), LIMITS)).toMatchObject({ blank: true });
  });

  it('refuses to inflate more than the header allows (decompression bomb)', () => {
    expect(inspectPng(png({ width: 2, height: 2 }, Buffer.alloc(50 * 1024 * 1024)), LIMITS)).toBeNull();
    expect(inspectPng(makePng(2000, 2000), { maxDimension: 2000, maxDecodedBytes: 1024 })).toBeNull();
  });

  it.each([
    ['nothing', () => Buffer.alloc(0)],
    ['only the signature', () => PNG_SIGNATURE],
    ['a file that does not start with IHDR', () => Buffer.concat([PNG_SIGNATURE, pngChunk('IDAT', deflateSync(Buffer.alloc(18))), pngChunk('IEND', Buffer.alloc(0))])],
    ['two IHDR chunks', () => {
      const file = makePng(2, 2);
      return Buffer.concat([file.subarray(0, 33), file.subarray(8, 33), file.subarray(33)]);
    }],
    ['a chunk length that runs past the end', () => {
      const file = Buffer.from(makePng(2, 2));
      file.writeUInt32BE(0x7fffffff, 33);
      return file;
    }],
    ['a flipped bit in the pixel data', () => {
      const file = Buffer.from(makePng(2, 2));
      file[45] = file[45]! ^ 1;
      return file;
    }],
    ['no IEND', () => makePng(2, 2).subarray(0, -12)],
    ['bytes after IEND', () => Buffer.concat([makePng(2, 2), Buffer.from([0])])],
  ])('rejects %s', (_label, file) => {
    expect(inspectPng(file(), LIMITS)).toBeNull();
  });
});

describe('inspectJpeg', () => {
  it('reads the dimensions from the frame header', () => {
    expect(inspectJpeg(makeJpg(320, 120), LIMITS)).toEqual({ width: 320, height: 120, blank: false });
  });

  it('finds a progressive frame header behind other segments and fill bytes', () => {
    const base = makeJpg(64, 48);
    const sof2 = Buffer.from(base.subarray(20, 39));
    sof2[1] = 0xc2;
    const dht = Buffer.from([0xff, 0xc4, 0x00, 0x04, 0x00, 0x00]);
    const file = Buffer.concat([base.subarray(0, 20), dht, Buffer.from([0xff]), sof2, Buffer.from([0xff, 0xd9])]);
    expect(inspectJpeg(file, LIMITS)).toMatchObject({ width: 64, height: 48 });
  });

  it.each([
    ['nothing', () => Buffer.alloc(0)],
    ['only the magic bytes', () => Buffer.from([0xff, 0xd8, 0xff, 0xe0])],
    ['magic bytes followed by junk', () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 2)])],
    ['a file without its end marker', () => makeJpg().subarray(0, -2)],
    ['a segment that runs past the end', () => Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xff, 0x00, 0xff, 0xd9])],
    ['a scan before any frame header', () => Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02, 0xff, 0xd9])],
    ['zero height', () => makeJpg(100, 0)],
    ['a width over the limit', () => makeJpg(2001, 100)],
    ['a PNG', () => makePng(4, 4)],
  ])('rejects %s', (_label, file) => {
    expect(inspectJpeg(file(), LIMITS)).toBeNull();
  });
});
