import sharp, { type Sharp } from "sharp";

/**
 * Server-side image compression for every uploaded photo: sample photos, product photos,
 * delivery note photos and task photos all pass through here.
 *
 * The browser already shrinks what it sends, but the API is the last gate: an old client, a
 * direct API call or a large original can still arrive. Photos are proof of what was produced
 * or delivered, so the goal is a small file that still reads clearly, not the smallest file.
 *
 * Rules:
 *  - orientation is applied first, so a phone photo is stored upright;
 *  - the longest edge is capped at 1600 px, and a photo that is still heavy after quality
 *    reduction is stepped down to 1280 then 1024 px before the quality goes lower;
 *  - quality starts at 70 and drops in steps of 10 until the file fits in 300 KB, with a floor
 *    of 45 so the photo never turns into mush;
 *  - a picture with transparency stays WebP so it does not get a black background;
 *  - a file that is already smaller than the result is stored untouched — compression never
 *    makes a file bigger;
 *  - anything that cannot be decoded is stored as it arrived rather than failing the upload.
 */
export const MAX_IMAGE_EDGE = 1600;
export const JPEG_QUALITY = 70;
export const TARGET_MAX_BYTES = 300 * 1024;
const QUALITY_FLOOR = 45;
const QUALITY_STEP = 10;
const EDGE_STEPS = [MAX_IMAGE_EDGE, 1280, 1024];

export type CompressedImage = {
  content: Buffer;
  mimeType: string;
  width: number | null;
  height: number | null;
  originalBytes: number;
  compressed: boolean;
};

type Encoded = { data: Buffer; info: { width?: number; height?: number } };

async function encode(pipeline: Sharp, hasAlpha: boolean, quality: number): Promise<Encoded> {
  return hasAlpha
    ? pipeline.clone().webp({ quality }).toBuffer({ resolveWithObject: true })
    : pipeline.clone().jpeg({ quality, mozjpeg: true }).toBuffer({ resolveWithObject: true });
}

export async function compressImage(input: { content: Buffer; mimeType: string }): Promise<CompressedImage> {
  const originalBytes = input.content.length;
  try {
    const base = sharp(input.content, { failOn: "none" }).rotate();
    const meta = await base.metadata();
    const width = meta.width ?? 0;
    const height = meta.height ?? 0;
    if (!width || !height) {
      return { content: input.content, mimeType: input.mimeType, width: null, height: null, originalBytes, compressed: false };
    }
    const hasAlpha = Boolean(meta.hasAlpha);
    let best: Encoded | null = null;
    for (const edge of EDGE_STEPS) {
      const resized = width > edge || height > edge
        ? base.clone().resize({ width: edge, height: edge, fit: "inside", withoutEnlargement: true })
        : base.clone();
      for (let quality = JPEG_QUALITY; quality >= QUALITY_FLOOR; quality -= QUALITY_STEP) {
        const output = await encode(resized, hasAlpha, quality);
        best = output;
        if (output.data.length <= TARGET_MAX_BYTES) break;
      }
      if (best && best.data.length <= TARGET_MAX_BYTES) break;
    }
    if (!best || best.data.length >= originalBytes) {
      return { content: input.content, mimeType: input.mimeType, width, height, originalBytes, compressed: false };
    }
    return {
      content: best.data,
      mimeType: hasAlpha ? "image/webp" : "image/jpeg",
      width: best.info.width ?? null,
      height: best.info.height ?? null,
      originalBytes,
      compressed: true
    };
  } catch {
    return { content: input.content, mimeType: input.mimeType, width: null, height: null, originalBytes, compressed: false };
  }
}
