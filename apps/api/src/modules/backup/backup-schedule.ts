// Automatic backup cycle (off by default, enabled by a manager with the PIN). Final user rule:
// always two snapshots, each lives 72h; a new snapshot every 36h. The oldest is dropped when it is
// 72h old, and only if the newest snapshot is verified at that moment (else nothing is dropped and a
// notification is raised). The new snapshot is built BEFORE the oldest is dropped, so for a short time
// (the build) three snapshots exist: peak size is about 3x the data, steady state 2x.
// Timeline: A@0, B@36, C@72 (A dropped once C is verified), D@108 (B dropped), ...
export const INTERVAL_HOURS = 36;
export const MAX_AGE_HOURS = 72;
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
  if (sorted.length >= 3 && oldest && newest && now.getTime() >= oldest.createdAt.getTime() + MAX_AGE_HOURS * H) {
    if (!newest.verified) return { action: "blocked", notify: true, reason: "أحدث نسخة غير مفحوصة، لن يُحذف الأقدم" };
    return { action: "drop_old", oldId: oldest.id, reason: "عمر الأقدم 72 ساعة والأحدث سليمة ومفحوصة" };
  }
  if (sorted.length >= 3) return { action: "none", reason: "ثلاث نسخ وقت البناء، بانتظار فحص الأحدث وحذف الأقدم" };
  if (newest && now.getTime() < newest.createdAt.getTime() + INTERVAL_HOURS * H) return { action: "none", reason: "لم يحن الموعد" };
  if (freeBytes !== undefined && oneSnapshotBytes !== undefined && freeBytes < oneSnapshotBytes * 1.2) return { action: "blocked", notify: true, reason: "المساحة الفارغة في الباكاب لا تكفي نسخة جديدة" };
  return { action: "create", reason: newest ? "مرّت 36 ساعة" : "لا توجد نسخة" };
}
