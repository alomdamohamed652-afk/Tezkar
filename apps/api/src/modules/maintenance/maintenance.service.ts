import { pool } from "../../db/pool.js";
import { hasPermission } from "../rbac/rbac.service.js";
import type { SessionUser } from "../auth/auth.types.js";

export type MaintenanceState = { enabled: boolean; message: string | null; enabledAt: string | null };
let cache: { at: number; state: MaintenanceState } | null = null;
const TTL_MS = 3000;

export function invalidateMaintenanceCache(): void { cache = null; }

export const MAINTENANCE_PERMISSION = "system.maintenance.manage";

/** "System admin" = bootstrap account or any role holding system.maintenance.manage. */
export async function isMaintenanceAdmin(user: Pick<SessionUser, "userId" | "isBootstrap">): Promise<boolean> {
  if (user.isBootstrap) return true;
  const client = await pool.connect();
  try { return await hasPermission(client, user.userId, MAINTENANCE_PERMISSION); } finally { client.release(); }
}

/** Fail-open: if the table is missing (migration not yet run) the system behaves as "off". */
export async function getMaintenanceState(): Promise<MaintenanceState> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.state;
  let state: MaintenanceState = { enabled: false, message: null, enabledAt: null };
  try {
    const r = await pool.query("SELECT enabled, message, enabled_at FROM maintenance_mode WHERE id = TRUE");
    if (r.rows[0]) state = { enabled: r.rows[0].enabled, message: r.rows[0].message, enabledAt: r.rows[0].enabled_at ? new Date(r.rows[0].enabled_at).toISOString() : null };
  } catch { /* table not present yet */ }
  cache = { at: Date.now(), state };
  return state;
}
