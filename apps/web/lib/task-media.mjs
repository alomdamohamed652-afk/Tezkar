// Helpers for task photos and voice notes. Kept free of React and of the DOM so they can be
// unit-tested with node:test, the same way the other web helpers in this folder are.

/** The API refuses a file above this many decoded bytes. */
export const MAX_ATTACHMENT_BYTES = 1_500_000;

/** Longest voice note the recorder allows, in seconds. */
export const MAX_VOICE_SECONDS = 120;

/** Longest edge of a compressed photo, in pixels. */
export const PHOTO_MAX_EDGE = 1280;

/** Compression attempts, tried in order until the result fits under the size limit. */
export const PHOTO_STEPS = [
  { maxEdge: 1280, quality: 0.72 },
  { maxEdge: 1024, quality: 0.6 },
  { maxEdge: 800, quality: 0.5 }
];

/** "0:07", "1:23", "12:05" - the label next to a voice note. */
export function formatDuration(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value < 0) return "0:00";
  const total = Math.round(value);
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return minutes + ":" + String(rest).padStart(2, "0");
}

/** Scales a photo down so its longest edge is at most maxEdge; never scales up. */
export function fitWithin(width, height, maxEdge) {
  const w = Math.max(1, Math.round(Number(width) || 0));
  const h = Math.max(1, Math.round(Number(height) || 0));
  const limit = Math.max(1, Math.round(Number(maxEdge) || 0));
  const longest = Math.max(w, h);
  if (longest <= limit) return { width: w, height: h };
  const scale = limit / longest;
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}

/** Splits a data URL into the mime type and the base64 payload the API expects. */
export function base64FromDataUrl(dataUrl) {
  const text = String(dataUrl ?? "");
  const comma = text.indexOf(",");
  if (comma < 0) throw new Error("صيغة الصورة غير صحيحة");
  const header = text.slice(0, comma);
  const base64 = text.slice(comma + 1);
  const match = /^data:([^;]+)/.exec(header);
  if (!match || !base64) throw new Error("صيغة الصورة غير صحيحة");
  return { mimeType: match[1].toLowerCase(), base64 };
}

/** How many decoded bytes a base64 payload carries. */
export function decodedByteLength(base64) {
  const text = String(base64 ?? "").replace(/=+$/, "");
  if (!text) return 0;
  return Math.floor((text.length * 3) / 4);
}

/** null when the file is acceptable, otherwise the message to show. */
export function validateAttachmentSize(byteSize, maxBytes = MAX_ATTACHMENT_BYTES) {
  const size = Number(byteSize) || 0;
  if (size <= 0) return "الملف فارغ";
  if (size > maxBytes) return "حجم الملف أكبر من الحد المسموح (1.5 ميجابايت)";
  return null;
}

/** The audio type this browser can record, or "" when it cannot record at all. */
export function pickAudioMimeType(isTypeSupported) {
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg"];
  if (typeof isTypeSupported !== "function") return "";
  for (const candidate of candidates) {
    try {
      if (isTypeSupported(candidate)) return candidate;
    } catch {
      // A browser that throws on an unknown type simply does not support it.
    }
  }
  return "";
}

/** Same-origin URL of an attachment's bytes; the session cookie decides who may read it. */
export function attachmentUrl(id) {
  return "/api/tasks/attachments/" + encodeURIComponent(String(id)) + "/content";
}

/** Counts photos and voice notes in a list of attachments. */
export function summarizeMedia(attachments) {
  const list = Array.isArray(attachments) ? attachments : [];
  let photos = 0;
  let voices = 0;
  for (const item of list) {
    if (item?.kind === "PHOTO") photos += 1;
    else if (item?.kind === "VOICE") voices += 1;
  }
  return { photos, voices };
}

/** "3 صور · تسجيلان" style summary; empty string when there is nothing. */
export function mediaSummaryLabel(attachments) {
  const { photos, voices } = summarizeMedia(attachments);
  const parts = [];
  if (photos) parts.push(photos === 1 ? "صورة" : photos === 2 ? "صورتان" : photos + " صور");
  if (voices) parts.push(voices === 1 ? "تسجيل صوتي" : voices === 2 ? "تسجيلان" : voices + " تسجيلات");
  return parts.join(" · ");
}

/** Rating on a 0-5 scale, shown to one decimal; "—" until the person finishes a task. */
export function formatRating(rating) {
  if (rating === null || rating === undefined || rating === "") return "—";
  const value = Number(rating);
  if (!Number.isFinite(value)) return "—";
  return (Math.round(value * 10) / 10).toFixed(1);
}

/** Whole stars for the visual rating, out of five. */
export function ratingStars(rating) {
  const value = Number(rating);
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(5, Math.round(value)));
}
