// Automatic backup cycle (off by default, enabled by a manager with the PIN).
// One snapshot only. Every 48h from the last snapshot a new one is built and verified first;
// only after it is verified is the old one dropped. Temporary peak size is about 2x the data.
export const INTERVAL_HOURS = 48;
export const MAX_RETRIES = 3;
export const RETRY_MINUTES = 15;

export type Snap = { id: string; createdAt: Date; verified: boolean };
export type Step =
  | { action: "none"; reason: string }
  | { action: "create"; reason: string }
  | { action: "drop_old"; oldId: string; reason: string }
  | { action: "blocked"; reason: string };

const H = 3600 * 1000;

export function nextStep(enabled: boolean, snaps: Snap[], now: Date, freeBytes?: number, oneSnapshotBytes?: number): Step {
  if (!enabled) return { action: "none", reason: "الجدولة مقفولة" };
  const sorted = [...snaps].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  if (sorted.length >= 2) {
    const newest = sorted[sorted.length - 1]!;
    if (!newest.verified) return { action: "blocked", reason: "النسخة الجديدة غير مفحوصة، لن تُحذف القديمة" };
    return { action: "drop_old", oldId: sorted[0]!.id, reason: "الجديدة سليمة ومفحوصة" };
  }
  const last = sorted[0];
  if (last && now.getTime() < last.createdAt.getTime() + INTERVAL_HOURS * H) return { action: "none", reason: "لم يحن الموعد" };
  if (freeBytes !== undefined && oneSnapshotBytes !== undefined && freeBytes < oneSnapshotBytes * 1.2) return { action: "blocked", reason: "المساحة الفارغة في الباكاب لا تكفي نسخة جديدة" };
  return { action: "create", reason: last ? "مرّت 48 ساعة" : "لا توجد نسخة" };
}
