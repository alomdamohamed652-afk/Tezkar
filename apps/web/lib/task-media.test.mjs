import test from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import {
  MAX_ATTACHMENT_BYTES,
  attachmentUrl,
  base64FromDataUrl,
  decodedByteLength,
  fitWithin,
  formatDuration,
  formatRating,
  mediaSummaryLabel,
  pickAudioMimeType,
  ratingStars,
  summarizeMedia,
  validateAttachmentSize
} from "./task-media.mjs";

test("formatDuration shows minutes and padded seconds", () => {
  assert.equal(formatDuration(0), "0:00");
  assert.equal(formatDuration(7), "0:07");
  assert.equal(formatDuration(83), "1:23");
  assert.equal(formatDuration(725), "12:05");
  assert.equal(formatDuration(null), "0:00");
  assert.equal(formatDuration(-4), "0:00");
});

test("fitWithin scales the longest edge and never enlarges", () => {
  assert.deepEqual(fitWithin(4000, 3000, 1280), { width: 1280, height: 960 });
  assert.deepEqual(fitWithin(3000, 4000, 1280), { width: 960, height: 1280 });
  assert.deepEqual(fitWithin(800, 600, 1280), { width: 800, height: 600 });
  assert.deepEqual(fitWithin(0, 0, 1280), { width: 1, height: 1 });
});

test("base64FromDataUrl splits a jpeg data URL", () => {
  const parsed = base64FromDataUrl("data:image/jpeg;base64,AAAA");
  assert.equal(parsed.mimeType, "image/jpeg");
  assert.equal(parsed.base64, "AAAA");
  assert.throws(() => base64FromDataUrl("nonsense"));
});

test("decodedByteLength matches the real byte count of a payload", () => {
  const bytes = Buffer.from("hello world");
  assert.equal(decodedByteLength(bytes.toString("base64")), bytes.length);
  assert.equal(decodedByteLength(""), 0);
});

test("validateAttachmentSize rejects empty and oversized files", () => {
  assert.equal(validateAttachmentSize(0), "الملف فارغ");
  assert.equal(validateAttachmentSize(MAX_ATTACHMENT_BYTES + 1), "حجم الملف أكبر من الحد المسموح (1.5 ميجابايت)");
  assert.equal(validateAttachmentSize(120_000), null);
});

test("pickAudioMimeType takes the first type the browser supports", () => {
  assert.equal(pickAudioMimeType(type => type === "audio/webm"), "audio/webm");
  assert.equal(pickAudioMimeType(() => false), "");
  assert.equal(pickAudioMimeType(undefined), "");
  assert.equal(pickAudioMimeType(() => {
    throw new Error("unsupported");
  }), "");
});

test("attachmentUrl stays on the same origin and escapes the id", () => {
  assert.equal(attachmentUrl("abc"), "/api/tasks/attachments/abc/content");
  assert.equal(attachmentUrl("a b"), "/api/tasks/attachments/a%20b/content");
});

test("summarizeMedia and mediaSummaryLabel count photos and voice notes", () => {
  const list = [{ kind: "PHOTO" }, { kind: "PHOTO" }, { kind: "VOICE" }];
  assert.deepEqual(summarizeMedia(list), { photos: 2, voices: 1 });
  assert.deepEqual(summarizeMedia(null), { photos: 0, voices: 0 });
  assert.equal(mediaSummaryLabel(list), "صورتان · تسجيل صوتي");
  assert.equal(mediaSummaryLabel([]), "");
});

test("formatRating and ratingStars keep the 0-5 scale", () => {
  assert.equal(formatRating(null), "—");
  assert.equal(formatRating(4.25), "4.3");
  assert.equal(formatRating(0), "0.0");
  assert.equal(ratingStars(4.4), 4);
  assert.equal(ratingStars(9), 5);
  assert.equal(ratingStars(null), 0);
});
