// Automatic backup cycle (off by default, enabled by a manager with the PIN). Final rule (c8e9b053):
// a new snapshot every 48h; the older one is dropped 24h after the newer one is created, and only if
// the newer one is verified (else nothing is dropped and a notification is raised).
// Timeline: A@0, B@48, drop A@72, C@96, drop B@120, ... Two snapshots coexist for 24h, one the rest.
export const INTERVAL_HOURS = 48;
export const DROP_AFTER_NEW_HOURS = 24;
export const MAX_RETRIES = 3;
export const RETRY_MINUTES = 15;

export type Snap = { id: string; createdAt: Date; verified: boolean };
export type Step =
  | { action: "none"; reason: string }
  | { action: "create"; reason: string }
  | { action: "drop_old"; oldId: string; reason: string }
  | { action: "blocked"; reason: string; notify?: boolean };

const H = 3600 * 1000;

export function nextStep(enabled: boolean, snaps: Snap[], now: Date, freeBytes?: number, oneSnapshotBytes?: number): Step {
  if (!enabled) return { action: "none", reason: "الجدولة مقفولة" };
  const sorted = [...snaps].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const newest = sorted[sorted.length - 1];
  const oldest = sorted[0];
  if (sorted.length >= 2 && oldest && newest) {
    if (now.getTime() < newest.createdAt.getTime() + DROP_AFTER_NEW_HOURS * H) return { action: "none", reason: "نسختان، بانتظار مرور 24 ساعة على الأحدث" };
    if (!newest.verified) return { action: "blocked", notify: true, reason: "أحدث نسخة غير مفحوصة، لن يُحذف الأقدم" };
    return { action: "drop_old", oldId: oldest.id, reason: "مرّت 24 ساعة على الأحدث وهي سليمة ومفحوصة" };
  }
  if (newest && now.getTime() < newest.createdAt.getTime() + INTERVAL_HOURS * H) return { action: "none", reason: "لم يحن الموعد" };
  if (freeBytes !== undefined && oneSnapshotBytes !== undefined && freeBytes < oneSnapshotBytes * 1.2) return { action: "blocked", notify: true, reason: "المساحة الفارغة في الباكاب لا تكفي نسخة جديدة" };
  return { action: "create", reason: newest ? "مرّت 48 ساعة" : "لا توجد نسخة" };
}
