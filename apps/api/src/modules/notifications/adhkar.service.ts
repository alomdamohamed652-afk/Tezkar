import { pool } from "../../db/pool.js";
import { notifyType } from "./events.service.js";

// Adhkar: the saved list plus the schedule that sends one of them on its own. The window and
// the interval are stored in the database, so the screen, the scheduler and a manual "send
// now" all read the same numbers.

export type AdhkarSettings = {
  enabled: boolean;
  intervalHours: number;
  windowStartHour: number;
  windowEndHour: number;
  lastSentAt: string | null;
  lastIndex: number;
};

export type AdhkarItem = { id: string; body: string; kind: string; sort_order: number };

export async function getAdhkarSettings(): Promise<AdhkarSettings> {
  const row = await pool.query(
    `SELECT enabled, interval_hours, window_start_hour, window_end_hour, last_sent_at, last_index
       FROM adhkar_settings WHERE id=TRUE`
  );
  const r = row.rows[0];
  return {
    enabled: Boolean(r?.enabled ?? true),
    intervalHours: Number(r?.interval_hours ?? 3),
    windowStartHour: Number(r?.window_start_hour ?? 8),
    windowEndHour: Number(r?.window_end_hour ?? 22),
    lastSentAt: r?.last_sent_at ? new Date(r.last_sent_at).toISOString() : null,
    lastIndex: Number(r?.last_index ?? -1)
  };
}

export async function saveAdhkarSettings(input: {
  enabled?: boolean | undefined;
  intervalHours?: number | undefined;
  windowStartHour?: number | undefined;
  windowEndHour?: number | undefined;
}, actorUserId: string | null): Promise<AdhkarSettings> {
  const current = await getAdhkarSettings();
  const next = {
    enabled: input.enabled ?? current.enabled,
    intervalHours: input.intervalHours ?? current.intervalHours,
    windowStartHour: input.windowStartHour ?? current.windowStartHour,
    windowEndHour: input.windowEndHour ?? current.windowEndHour
  };
  await pool.query(
    `UPDATE adhkar_settings
        SET enabled=$1, interval_hours=$2, window_start_hour=$3, window_end_hour=$4,
            updated_by=$5, updated_at=now()
      WHERE id=TRUE`,
    [next.enabled, next.intervalHours, next.windowStartHour, next.windowEndHour, actorUserId]
  );
  return getAdhkarSettings();
}

export async function listAdhkar(activeOnly = true): Promise<AdhkarItem[]> {
  const rows = await pool.query(
    `SELECT id, body, kind, sort_order FROM adhkar
      ${activeOnly ? "WHERE is_active=TRUE" : ""}
      ORDER BY sort_order, created_at`
  );
  return rows.rows;
}

/** The hour of the day in Cairo, whatever the server timezone is. */
export function cairoHour(now = new Date()): number {
  return Number(
    new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Cairo", hour: "2-digit", hour12: false }).format(now)
  );
}

function insideWindow(hour: number, settings: AdhkarSettings) {
  // The end hour is exclusive: 8 → 22 covers 08:00 up to 21:59, which is «٨ صباحًا لـ١٠ مساءً».
  return hour >= settings.windowStartHour && hour < settings.windowEndHour;
}

/**
 * Sends the next dhikr to everyone. Returns what happened so the caller (the scheduler or the
 * "send now" button) can report it. A forced send ignores the window and the interval.
 */
export async function runAdhkar(options: { force?: boolean } = {}) {
  const settings = await getAdhkarSettings();
  if (!settings.enabled && !options.force) return { sent: false, reason: "disabled" as const };
  if (!options.force) {
    if (!insideWindow(cairoHour(), settings)) return { sent: false, reason: "outside_window" as const };
    if (settings.lastSentAt) {
      const due = new Date(settings.lastSentAt).getTime() + settings.intervalHours * 60 * 60 * 1000;
      if (Date.now() < due) return { sent: false, reason: "not_due" as const };
    }
  }
  const items = await listAdhkar();
  if (!items.length) return { sent: false, reason: "empty" as const };
  const nextIndex = (settings.lastIndex + 1) % items.length;
  const item = items[nextIndex] ?? items[0];
  if (!item) return { sent: false, reason: "empty" as const };
  const result = await notifyType("adhkar", {
    title: item.kind === "SALAWAT" ? "صلّى الله عليه وسلّم" : "ذكر",
    message: item.body,
    link: "/notifications"
  });
  await pool.query("UPDATE adhkar_settings SET last_sent_at=now(), last_index=$1 WHERE id=TRUE", [nextIndex]);
  return { sent: true, index: nextIndex, body: item.body, notified: result.notified };
}
