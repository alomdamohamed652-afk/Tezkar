export const MAX_ATTACHMENT_BYTES: number;
export const MAX_VOICE_SECONDS: number;
export const PHOTO_MAX_EDGE: number;
export const PHOTO_STEPS: { maxEdge: number; quality: number }[];

export function formatDuration(seconds: number | null | undefined): string;
export function fitWithin(width: number, height: number, maxEdge: number): { width: number; height: number };
export function base64FromDataUrl(dataUrl: string): { mimeType: string; base64: string };
export function decodedByteLength(base64: string): number;
export function validateAttachmentSize(byteSize: number, maxBytes?: number): string | null;
export function pickAudioMimeType(isTypeSupported?: (type: string) => boolean): string;
export function attachmentUrl(id: string): string;
export function summarizeMedia(attachments: { kind?: string }[] | null | undefined): { photos: number; voices: number };
export function mediaSummaryLabel(attachments: { kind?: string }[] | null | undefined): string;
export function formatRating(rating: number | string | null | undefined): string;
export function ratingStars(rating: number | string | null | undefined): number;
