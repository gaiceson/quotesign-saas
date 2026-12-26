import sharp from 'sharp';

/**
 * Whether a real decoder (libvips) can decode every pixel of the image without complaint.
 * The structural checks in `image.ts` come first and bound what is handed to it; this catches
 * what they cannot see without decoding, such as damaged or cut-off JPEG scan data.
 */
export async function decodesFully(bytes: Uint8Array, maxPixels: number): Promise<boolean> {
  try {
    // stats() reads the whole image; failOn "warning" also refuses files libvips can only partly recover.
    await sharp(bytes, { failOn: 'warning', limitInputPixels: maxPixels, sequentialRead: true }).stats();
    return true;
  } catch {
    return false;
  }
}
