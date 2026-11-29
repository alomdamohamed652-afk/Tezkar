// Automatic backup cycle (off by default, enabled by a manager with the PIN). Final user rule:
// a new snapshot every 48h; 24h after a new one exists, the older one is dropped, but only if the
// new one is verified at that moment (otherwise nothing is dropped and a notification is raised).
// Timeline: A@0, B@48, drop A@72, C@96, drop B@120. At most 2 snapshots at any moment,
// so peak size is about 2x the data (the next one is built only after the older one is gone).
export const INTERVAL_HOURS = 48;
export const DROP_AFTER_HOURS = 24;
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
  if (sorted.length >= 2 && newest) {
    if (now.getTime() < newest.createdAt.getTime() + DROP_AFTER_HOURS * H) return { action: "none", reason: "لم تمر 24 ساعة على الجديدة" };
    if (!newest.verified) return { action: "blocked", notify: true, reason: "النسخة الجديدة غير مفحوصة، لن يُحذف الأقدم" };
    return { action: "drop_old", oldId: sorted[0]!.id, reason: "مرت 24 ساعة والجديدة سليمة ومفحوصة" };
  }
  if (newest && now.getTime() < newest.createdAt.getTime() + INTERVAL_HOURS * H) return { action: "none", reason: "لم يحن الموعد" };
  if (freeBytes !== undefined && oneSnapshotBytes !== undefined && freeBytes < oneSnapshotBytes * 1.2) return { action: "blocked", notify: true, reason: "المساحة الفارغة في الباكاب لا تكفي نسخة جديدة" };
  return { action: "create", reason: newest ? "مرّت 48 ساعة" : "لا توجد نسخة" };
}
