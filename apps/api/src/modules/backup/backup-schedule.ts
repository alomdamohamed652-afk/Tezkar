// Pure decision logic for the automatic backup cycle (off by default, enabled by a manager with the PIN).
// User-confirmed timeline: A at 0h, B at 48h, drop A at 71h, C at 72h (first cycle after B is 24h),
// then every 48h from the last snapshot: drop the oldest at last+47h, create at last+48h (drop B at 119h, D at 120h). Repeat:
// the oldest snapshot is dropped one hour before the next one is created, so at most 2 snapshot schemas exist.
export const INTERVAL_HOURS = 48;
export const FIRST_CYCLE_AFTER_SECOND_HOURS = 24;
export const DROP_BEFORE_HOURS = 1;
export const MAX_RETRIES = 3;
export const RETRY_MINUTES = 15;

export type Snap = { id: string; createdAt: Date; verified: boolean };
export type Step =
  | { action: "none"; reason: string }
  | { action: "create"; reason: string }
  | { action: "drop_oldest"; oldestId: string; reason: string }
  | { action: "blocked"; reason: string };

const H = 3600 * 1000;

export function nextStep(enabled: boolean, snaps: Snap[], now: Date, freeBytes?: number, oneSnapshotBytes?: number, totalCreated = snaps.length): Step {
  if (!enabled) return { action: "none", reason: "الجدولة مقفولة" };
  const sorted = [...snaps].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const newest = sorted[sorted.length - 1];
  const gap = totalCreated === 2 ? FIRST_CYCLE_AFTER_SECOND_HOURS : INTERVAL_HOURS;
  const dueAt = newest ? newest.createdAt.getTime() + gap * H : now.getTime();
  const needsRoom = sorted.length >= 2;
  if (now.getTime() >= dueAt) {
    if (needsRoom) return { action: "blocked", reason: "لا يمكن إنشاء نسخة جديدة قبل حذف الأقدم وفحص الأحدث" };
    if (freeBytes !== undefined && oneSnapshotBytes !== undefined && freeBytes < oneSnapshotBytes * 1.2) return { action: "blocked", reason: "المساحة الفارغة في الباكاب لا تكفي نسخة جديدة" };
    return { action: "create", reason: "حان موعد النسخة" };
  }
  if (needsRoom && now.getTime() >= dueAt - DROP_BEFORE_HOURS * H) {
    const oldest = sorted[0]!;
    if (!newest!.verified) return { action: "blocked", reason: "أحدث نسخة غير مفحوصة، لن يُحذف الأقدم" };
    return { action: "drop_oldest", oldestId: oldest.id, reason: "ساعة قبل الموعد والأحدث سليمة" };
  }
  return { action: "none", reason: "لم يحن الموعد" };
}
