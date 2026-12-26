import { inflateSync } from 'node:zlib';

/**
 * Structural validation of uploaded images without an image library.
 * A file that passes is one a browser can actually decode: for PNG every chunk
 * checksum is verified and the pixel data is inflated and measured against the
 * dimensions in the header; for JPEG the segment chain is walked to the frame
 * header. The client-supplied MIME type is never trusted.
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
  /** PNG only: every sample is zero, i.e. a fully transparent (or all-black) image such as an untouched canvas. */
  blank: boolean;
}

/** Returns the image's properties, or null unless `input` is a complete, well-formed PNG within `limits`. */
export function inspectPng(input: Uint8Array, limits: ImageLimits): ImageInfo | null {
  const buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (buf.length < 8 || !PNG_MAGIC.every((b, i) => buf[i] === b)) return null;

  let header: { width: number; height: number; depth: number; type: number; interlaced: boolean } | null = null;
  const data: Buffer[] = [];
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
    else if (type === 'IDAT') data.push(chunk);
    else if (type === 'IEND') ended = true;
    pos = end;
  }
  // Nothing may follow IEND: trailing bytes are how other files get smuggled inside an "image".
  if (!header || pos !== buf.length || data.length === 0) return null;

  const { width, height } = header;
  const format = PNG_FORMATS[header.type];
  if (!format || !format.depths.includes(header.depth)) return null;
  if (width < 1 || height < 1 || width > limits.maxDimension || height > limits.maxDimension) return null;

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

  let blank = true;
  let offset = 0;
  for (const [rowBytes, count] of rows) {
    for (let y = 0; y < count; y++) {
      if (raw[offset]! > 4) return null; // unknown scanline filter
      if (blank) for (let i = offset + 1; i <= offset + rowBytes; i++) if (raw[i] !== 0) blank = false;
      offset += rowBytes + 1;
    }
  }
  return { width, height, blank };
}

/** Returns the image's dimensions, or null unless `input` is a JPEG with a readable frame header that runs to its end marker. */
export function inspectJpeg(input: Uint8Array, limits: Pick<ImageLimits, 'maxDimension'>): ImageInfo | null {
  const buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  if (buf[buf.length - 2] !== 0xff || buf[buf.length - 1] !== 0xd9) return null;
  let pos = 2;
  for (;;) {
    if (pos + 4 > buf.length || buf[pos] !== 0xff) return null;
    const marker = buf[pos + 1]!;
    if (marker === 0xff) {
      pos += 1; // fill byte
      continue;
    }
    // Start of scan or end of image before any frame header: not a usable picture.
    if (marker === 0xda || marker === 0xd9) return null;
    const length = buf.readUInt16BE(pos + 2);
    if (length < 2 || pos + 2 + length > buf.length) return null;
    const isFrameHeader = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrameHeader) {
      if (length < 8) return null;
      const height = buf.readUInt16BE(pos + 5);
      const width = buf.readUInt16BE(pos + 7);
      if (width < 1 || height < 1 || width > limits.maxDimension || height > limits.maxDimension) return null;
      return { width, height, blank: false };
    }
    pos += 2 + length;
  }
}
