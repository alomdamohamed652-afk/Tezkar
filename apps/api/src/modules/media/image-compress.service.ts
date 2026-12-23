import sharp from "sharp";

/**
 * Server-side image compression for every uploaded photo.
 *
 * The browser already shrinks what it sends, but the API is the last gate: an old client, a
 * direct API call or a large original can still arrive. Every stored photo goes through here, so
 * the database keeps small, readable images instead of multi-megabyte originals.
 *
 * Rules:
 *  - orientation is applied first, so a phone photo is stored upright;
 *  - the longest edge is capped at 1600 px (a delivery note or a task photo reads fine);
 *  - photos are re-encoded as JPEG (mozjpeg) at quality 78; a picture with transparency stays
 *    lossless-capable as WebP so it does not get a black background;
 *  - a file that is already smaller than the result is stored untouched — compression never makes
 *    a file bigger;
 *  - anything that cannot be decoded is stored as it arrived rather than failing the upload.
 */
export const MAX_IMAGE_EDGE = 1600;
export const JPEG_QUALITY = 78;

export type CompressedImage = {
  content: Buffer;
  mimeType: string;
  width: number | null;
  height: number | null;
  originalBytes: number;
  compressed: boolean;
};

export async function compressImage(input: { content: Buffer; mimeType: string }): Promise<CompressedImage> {
  const originalBytes = input.content.length;
  try {
    const pipeline = sharp(input.content, { failOn: "none" }).rotate();
    const meta = await pipeline.metadata();
    const width = meta.width ?? 0;
    const height = meta.height ?? 0;
    if (!width || !height) {
      return { content: input.content, mimeType: input.mimeType, width: null, height: null, originalBytes, compressed: false };
    }
    const resized = width > MAX_IMAGE_EDGE || height > MAX_IMAGE_EDGE
      ? pipeline.resize({ width: MAX_IMAGE_EDGE, height: MAX_IMAGE_EDGE, fit: "inside", withoutEnlargement: true })
      : pipeline;
    const hasAlpha = Boolean(meta.hasAlpha);
    const output = hasAlpha
      ? await resized.webp({ quality: JPEG_QUALITY }).toBuffer({ resolveWithObject: true })
      : await resized.jpeg({ quality: JPEG_QUALITY, mozjpeg: true }).toBuffer({ resolveWithObject: true });
    if (output.data.length >= originalBytes) {
      return { content: input.content, mimeType: input.mimeType, width, height, originalBytes, compressed: false };
    }
    return {
      content: output.data,
      mimeType: hasAlpha ? "image/webp" : "image/jpeg",
      width: output.info.width ?? null,
      height: output.info.height ?? null,
      originalBytes,
      compressed: true
    };
  } catch {
    return { content: input.content, mimeType: input.mimeType, width: null, height: null, originalBytes, compressed: false };
  }
}
