import type pg from "pg";
import { AppError } from "../../http/errors.js";
import { hasPermission } from "../rbac/rbac.service.js";

/**
 * Who may read a task.
 *
 * - `all`: the account holds tasks.view (all) and sees every task.
 * - `employeeId`: the account's own employee, who sees the tasks assigned to him.
 * - `teamEmployeeIds`: the people on the shifts this account leads, filled only for an account that
 *   holds tasks.progress.view_team. A shift leader sees his people's tasks; a worker's team is empty.
 *
 * Nothing here looks at money: the progress and media views never join payroll, earnings or
 * accounting tables, so an account cannot learn more about pay than it could before.
 */
export type TaskAccess = {
  all: boolean;
  employeeId: string | null;
  teamEmployeeIds: string[];
  canSeeTeam: boolean;
};

export async function loadTaskAccess(
  client: pg.PoolClient,
  userId: string,
  employeeId: string | null
): Promise<TaskAccess> {
  const all = await hasPermission(client, userId, "tasks.view", "all");
  const canSeeTeam = await hasPermission(client, userId, "tasks.progress.view_team", "own");
  let teamEmployeeIds: string[] = [];
  if (canSeeTeam && employeeId) {
    // The shift leader link is the existing staffing data: shift_leaders says who leads a shift and
    // shift_employees says who is on it today.
    const rows = await client.query<{ employee_id: string }>(
      `SELECT DISTINCT se.employee_id
         FROM shift_leaders sl
         JOIN shift_employees se ON se.shift_id = sl.shift_id AND se.is_active = TRUE
        WHERE sl.employee_id = $1
          AND sl.is_active = TRUE
          AND se.employee_id <> $1`,
      [employeeId]
    );
    teamEmployeeIds = rows.rows.map(row => row.employee_id);
  }
  return { all, employeeId, teamEmployeeIds, canSeeTeam };
}

/**
 * SQL condition (on the tasks alias `t`) that keeps only the tasks this account may read.
 * Pushes its parameters onto `params` and returns "" when the account sees everything.
 */
export function taskVisibilityClause(access: TaskAccess, params: unknown[]): string {
  if (access.all) return "";
  const branches: string[] = [];
  const ids = [access.employeeId, ...access.teamEmployeeIds].filter((id): id is string => Boolean(id));
  if (ids.length) {
    params.push(ids);
    branches.push(
      `EXISTS(SELECT 1 FROM task_assignees vis WHERE vis.task_id=t.id AND vis.employee_id=ANY($${params.length}::uuid[]))`
    );
  }
  if (!branches.length) {
    // No employee link and no all-scope permission: the account may read no task at all.
    return " AND FALSE";
  }
  return " AND (" + branches.join(" OR ") + ")";
}

/** True when the account may read this task; throws the same 404 a missing task gives. */
export async function assertTaskVisible(
  client: pg.PoolClient,
  access: TaskAccess,
  taskId: string,
  message = "المهمة غير موجودة أو غير متاحة لك"
): Promise<{ id: string; status: string; title: string }> {
  const params: unknown[] = [taskId];
  const clause = taskVisibilityClause(access, params);
  const result = await client.query<{ id: string; status: string; title: string }>(
    `SELECT t.id,t.status,t.title FROM tasks t WHERE t.id=$1${clause}`,
    params
  );
  const row = result.rows[0];
  if (!row) throw new AppError("TASK_NOT_FOUND", message, 404);
  return row;
}

/** Employee ids this account may look at progress for. */
export function progressScopeIds(access: TaskAccess, requested?: string | null): string[] {
  if (requested) {
    if (access.all) return [requested];
    if (requested === access.employeeId) return [requested];
    if (access.teamEmployeeIds.includes(requested)) return [requested];
    throw new AppError("TASK_FORBIDDEN", "لا يمكنك عرض تقدم هذا الموظف", 403);
  }
  if (access.all) return [];
  const ids = [access.employeeId, ...access.teamEmployeeIds].filter((id): id is string => Boolean(id));
  return [...new Set(ids)];
}
