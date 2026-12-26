import { inflateSync } from 'node:zlib';

/**
 * Structural validation of uploaded images without an image library.
 * A file that passes is one a browser can actually decode: for PNG every chunk
 * checksum is verified, the chunk layout is checked and the pixel data is
 * inflated and measured against the dimensions in the header; for JPEG the
 * whole marker chain is walked, from the tables and frame header through every
 * scan to the end marker. The client-supplied MIME type is never trusted.
 */

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** Samples per pixel by PNG colour type, and the bit depths each type allows. */
const PNG_FORMATS: Record<number, { channels: number; depths: number[] }> = {
  0: { channels: 1, depths: [1, 2, 4, 8, 16] },
  2: { channels: 3, depths: [8, 16] },
  3: { channels: 1, depths: [1, 2, 4, 8] },
  4: { channels: 2, depths: [8, 16] },
  6: { channels: 4, depths: [8, 16] },
};
/** Chunks a decoder must understand. Any other chunk whose name starts with a capital letter makes the file undecodable. */
const PNG_CRITICAL = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND']);
/** Adam7 passes: [x start, y start, x step, y step]. */
const ADAM7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
] as const;

let crcTable: Uint32Array | null = null;

export function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export interface ImageLimits {
  /** Largest accepted width and height, in pixels. */
  maxDimension: number;
  /** Largest accepted size of the decoded pixel data, in bytes (decompression-bomb guard). */
  maxDecodedBytes: number;
}

export interface ImageInfo {
  width: number;
  height: number;
  /**
   * PNG only: how many pixels would be visible on a white page (after blending
   * transparency), i.e. how much was actually drawn. Measured for the formats a
   * canvas produces — 8 bits per sample, not interlaced, no palette — and null
   * for every other PNG and for JPEG.
   */
  ink: number | null;
}

/** A pixel counts as ink when, blended onto white, it is clearly darker than the page (luminance below this, of 255). */
const INK_LUMINANCE = 200;

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Reverses the PNG scanline filters of an 8-bit image and counts the pixels that show on white. */
function countInk(raw: Buffer, width: number, height: number, channels: number): number {
  const rowBytes = width * channels;
  let prev = new Uint8Array(rowBytes);
  let cur = new Uint8Array(rowBytes);
  const hasAlpha = channels === 2 || channels === 4;
  const colour = channels >= 3;
  let ink = 0;
  for (let y = 0; y < height; y++) {
    const start = y * (rowBytes + 1);
    const filter = raw[start]!;
    for (let i = 0; i < rowBytes; i++) {
      const x = raw[start + 1 + i]!;
      const a = i >= channels ? cur[i - channels]! : 0;
      const b = prev[i]!;
      const c = i >= channels ? prev[i - channels]! : 0;
      cur[i] = (filter === 0 ? x : filter === 1 ? x + a : filter === 2 ? x + b : filter === 3 ? x + ((a + b) >> 1) : x + paeth(a, b, c)) & 0xff;
    }
    for (let p = 0; p < rowBytes; p += channels) {
      // Luminance × 1000, then blended over white by the alpha value.
      const lum = colour ? 299 * cur[p]! + 587 * cur[p + 1]! + 114 * cur[p + 2]! : 1000 * cur[p]!;
      const alpha = hasAlpha ? cur[p + channels - 1]! : 255;
      if (alpha * lum + (255 - alpha) * 255_000 < INK_LUMINANCE * 255_000) ink += 1;
    }
    [prev, cur] = [cur, prev];
  }
  return ink;
}

/** Returns the image's properties, or null unless `input` is a complete, well-formed PNG within `limits`. */
export function inspectPng(input: Uint8Array, limits: ImageLimits): ImageInfo | null {
  const buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (buf.length < 8 || !PNG_MAGIC.every((b, i) => buf[i] === b)) return null;

  let header: { width: number; height: number; depth: number; type: number; interlaced: boolean } | null = null;
  const data: Buffer[] = [];
  let palette = -1;
  let transparency = false;
  let dataEnded = false;
  let pos = 8;
  let ended = false;
  while (!ended) {
    if (pos + 12 > buf.length) return null;
    const length = buf.readUInt32BE(pos);
    const end = pos + 12 + length;
    if (end > buf.length) return null;
    const type = buf.toString('latin1', pos + 4, pos + 8);
    if (crc32(buf.subarray(pos + 4, pos + 8 + length)) !== buf.readUInt32BE(pos + 8 + length)) return null;
    const chunk = buf.subarray(pos + 8, pos + 8 + length);
    if (!header) {
      if (type !== 'IHDR' || length !== 13) return null;
      header = { width: chunk.readUInt32BE(0), height: chunk.readUInt32BE(4), depth: chunk[8]!, type: chunk[9]!, interlaced: chunk[12] === 1 };
      // Compression and filter method must be 0; interlace 0 or 1.
      if (chunk[10] !== 0 || chunk[11] !== 0 || chunk[12]! > 1) return null;
    } else if (type === 'IHDR') return null;
    else if (type === 'PLTE') {
      // One palette, before the pixel data, in whole RGB entries.
      if (palette >= 0 || data.length > 0 || length === 0 || length % 3 !== 0 || length > 768) return null;
      palette = length / 3;
    } else if (type === 'tRNS') {
      // Transparency for images without an alpha channel: before the pixel data, once.
      if (transparency || data.length > 0) return null;
      transparency = true;
    } else if (type === 'IDAT') {
      // The pixel data is one uninterrupted run of chunks.
      if (dataEnded) return null;
      data.push(chunk);
    } else if (type === 'IEND') {
      if (length !== 0) return null;
      ended = true;
    } else if (type.charCodeAt(0) < 0x61 && !PNG_CRITICAL.has(type)) return null;
    if (type !== 'IDAT' && data.length > 0) dataEnded = true;
    pos = end;
  }
  // Nothing may follow IEND: trailing bytes are how other files get smuggled inside an "image".
  if (!header || pos !== buf.length || data.length === 0) return null;

  const { width, height } = header;
  const format = PNG_FORMATS[header.type];
  if (!format || !format.depths.includes(header.depth)) return null;
  if (width < 1 || height < 1 || width > limits.maxDimension || height > limits.maxDimension) return null;
  // An indexed image is undecodable without its palette, and the palette cannot outgrow the bit depth.
  if (header.type === 3 && (palette < 0 || palette > 1 << header.depth)) return null;
  // Greyscale images must not carry one at all.
  if ((header.type === 0 || header.type === 4) && palette >= 0) return null;

  const bitsPerPixel = format.channels * header.depth;
  const rows: [rowBytes: number, count: number][] = header.interlaced
    ? ADAM7.map(([x0, y0, dx, dy]): [number, number] => {
        const w = Math.ceil((width - x0) / dx);
        const h = Math.ceil((height - y0) / dy);
        return w > 0 && h > 0 ? [Math.ceil((w * bitsPerPixel) / 8), h] : [0, 0];
      })
    : [[Math.ceil((width * bitsPerPixel) / 8), height]];
  const expected = rows.reduce((sum, [rowBytes, count]) => sum + (rowBytes + 1) * count, 0);
  if (expected > limits.maxDecodedBytes) return null;

  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(data), { maxOutputLength: expected });
  } catch {
    return null;
  }
  if (raw.length !== expected) return null;

  let offset = 0;
  for (const [rowBytes, count] of rows) {
    for (let y = 0; y < count; y++) {
      if (raw[offset]! > 4) return null; // unknown scanline filter
      offset += rowBytes + 1;
    }
  }
  // Ink is counted only where every pixel's colour and opacity is in the pixel data itself:
  // not for palettes, and not when a tRNS chunk makes one colour transparent.
  const measurable = header.depth === 8 && !header.interlaced && header.type !== 3 && !transparency;
  return { width, height, ink: measurable ? countInk(raw, width, height, format.channels) : null };
}

/**
 * Returns the image's dimensions, or null unless `input` is a JPEG that
 * browsers decode: baseline, extended or progressive Huffman coding, with its
 * quantisation and Huffman tables, one frame header, at least one scan with
 * data, and the end marker as the last two bytes.
 */
export function inspectJpeg(input: Uint8Array, limits: Pick<ImageLimits, 'maxDimension'>): ImageInfo | null {
  const buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let frame: { width: number; height: number } | null = null;
  let quantTables = 0;
  let huffmanTables = 0;
  let scans = 0;
  let pos = 2;
  for (;;) {
    if (pos + 2 > buf.length || buf[pos] !== 0xff) return null;
    const marker = buf[pos + 1]!;
    if (marker === 0xff) {
      pos += 1; // fill byte before a marker
      continue;
    }
    if (marker === 0xd9) {
      // End of image: must close a picture that has a frame and a scan, and nothing may follow.
      return frame && scans > 0 && pos + 2 === buf.length ? { ...frame, ink: null } : null;
    }
    // Restart markers only occur inside scan data; a second start-of-image or a reserved marker is malformed.
    if (marker === 0xd8 || marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) return null;
    if (pos + 4 > buf.length) return null;
    const length = buf.readUInt16BE(pos + 2);
    const next = pos + 2 + length;
    if (length < 2 || next > buf.length) return null;

    if (marker === 0xdb) quantTables += 1;
    else if (marker === 0xc4) huffmanTables += 1;
    else if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (frame) return null;
      const components = buf[pos + 9];
      if (length < 8 || components === undefined || ![1, 3, 4].includes(components) || length !== 8 + 3 * components) return null;
      if (buf[pos + 4] !== 8) return null; // browsers only show 8-bit samples
      const height = buf.readUInt16BE(pos + 5);
      const width = buf.readUInt16BE(pos + 7);
      if (width < 1 || height < 1 || width > limits.maxDimension || height > limits.maxDimension) return null;
      frame = { width, height };
    } else if (marker >= 0xc0 && marker <= 0xcf) {
      // Lossless, hierarchical and arithmetic-coded frames: valid JPEG, but browsers do not show them.
      return null;
    } else if (marker === 0xda) {
      if (!frame || quantTables === 0 || huffmanTables === 0) return null;
      const components = buf[pos + 4];
      if (components === undefined || components < 1 || components > 4 || length !== 6 + 2 * components) return null;
      // Entropy-coded data runs until the next marker that is neither a stuffed zero nor a restart marker.
      let p = next;
      for (;;) {
        const at = buf.indexOf(0xff, p);
        if (at < 0 || at + 1 >= buf.length) return null;
        const following = buf[at + 1]!;
        if (following === 0x00 || (following >= 0xd0 && following <= 0xd7)) p = at + 2;
        else if (following === 0xff) p = at + 1;
        else {
          p = at;
          break;
        }
      }
      if (p === next) return null; // a scan without any data
      scans += 1;
      pos = p;
      continue;
    }
    pos = next;
  }
}
