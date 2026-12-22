import type { FastifyInstance } from "fastify";
import { pool } from "../../db/pool.js";
import { AppError } from "../../http/errors.js";
import { authenticateRequest } from "../auth/auth.middleware.js";
import { requireAnyPermission } from "../rbac/permission.guard.js";
import { loadTaskAccess, progressScopeIds } from "./task-access.js";

/**
 * Per-person task progress: how many tasks were assigned, finished, are still running, and are late,
 * with a rating derived from those same numbers.
 *
 * The rating is a tasks-only score, on a 0 to 5 scale:
 *
 *     rating = 5 × (tasks finished on time ÷ tasks finished) − 0.25 × (tasks still overdue)
 *
 * clamped to 0…5 and rounded to one decimal, and empty (null) until the person has finished a task.
 * A task counts as finished on time when its completion day is on or before its own due date; a task
 * that is still open counts as overdue once its own due date has passed. Nothing here reads payroll,
 * earnings or accounting data, and the rating is never written back to pay.
 */
const ratingSql = `
  CASE WHEN COALESCE(agg.completed,0) = 0 THEN NULL
       ELSE GREATEST(0, LEAST(5, ROUND(
              5.0 * agg.on_time / agg.completed - LEAST(1.5, 0.25 * COALESCE(agg.overdue_open,0)), 1)))
  END`;

// Cairo is the business day the factory works in: a task due on the 20th is late from the 21st in
// Cairo, whatever the server clock or the database time zone says.
const cairoToday = `(now() AT TIME ZONE 'Africa/Cairo')::date`;
const cairoDay = (column: string) => `(${column} AT TIME ZONE 'Africa/Cairo')::date`;
const completedDay = cairoDay("t.completed_at");

const statsCte = `
  WITH scope AS (
    SELECT e.id, e.code, e.full_name, d.name AS department_name
      FROM employees e
      LEFT JOIN departments d ON d.id = e.department_id
     WHERE e.id = ANY($1::uuid[])
  ),
  assigned AS (
    SELECT s.id AS employee_id, t.id AS task_id, t.status, t.due_date, t.completed_at
      FROM scope s
      JOIN task_assignees ta ON ta.employee_id = s.id
      JOIN tasks t ON t.id = ta.task_id
     WHERE t.status <> 'CANCELLED'
  ),
  agg AS (
    SELECT employee_id,
      COUNT(*)::int AS assigned,
      COUNT(*) FILTER (WHERE status = 'COMPLETED')::int AS completed,
      COUNT(*) FILTER (WHERE status = 'IN_PROGRESS')::int AS in_progress,
      COUNT(*) FILTER (WHERE status IN ('OPEN','BLOCKED'))::int AS waiting,
      COUNT(*) FILTER (WHERE status = 'BLOCKED')::int AS blocked,
      COUNT(*) FILTER (WHERE status = 'COMPLETED' AND (due_date IS NULL OR ${cairoDay("completed_at")} <= due_date))::int AS on_time,
      COUNT(*) FILTER (WHERE status = 'COMPLETED' AND due_date IS NOT NULL AND ${cairoDay("completed_at")} > due_date)::int AS completed_late,
      COUNT(*) FILTER (WHERE status <> 'COMPLETED' AND due_date IS NOT NULL AND due_date < ${cairoToday})::int AS overdue_open
    FROM assigned
    GROUP BY employee_id
  )`;

const statsSelect = `
  SELECT s.id AS employee_id, s.code AS employee_code, s.full_name, s.department_name,
    COALESCE(agg.assigned,0)::int AS assigned,
    COALESCE(agg.completed,0)::int AS completed,
    COALESCE(agg.in_progress,0)::int AS in_progress,
    COALESCE(agg.waiting,0)::int AS waiting,
    COALESCE(agg.blocked,0)::int AS blocked,
    COALESCE(agg.on_time,0)::int AS on_time,
    COALESCE(agg.completed_late,0)::int AS completed_late,
    COALESCE(agg.overdue_open,0)::int AS overdue_open,
    (COALESCE(agg.completed_late,0) + COALESCE(agg.overdue_open,0))::int AS late,
    ${ratingSql} AS rating
  FROM scope s
  LEFT JOIN agg ON agg.employee_id = s.id`;

function mapStats(row: Record<string, unknown>) {
  return {
    employee_id: row.employee_id,
    employee_code: row.employee_code,
    full_name: row.full_name,
    department_name: row.department_name ?? null,
    assigned: Number(row.assigned ?? 0),
    completed: Number(row.completed ?? 0),
    in_progress: Number(row.in_progress ?? 0),
    waiting: Number(row.waiting ?? 0),
    blocked: Number(row.blocked ?? 0),
    on_time: Number(row.on_time ?? 0),
    completed_late: Number(row.completed_late ?? 0),
    overdue_open: Number(row.overdue_open ?? 0),
    late: Number(row.late ?? 0),
    rating: row.rating === null || row.rating === undefined ? null : Number(row.rating)
  };
}

export async function taskProgressRoutes(app: FastifyInstance) {
  const canReadProgress = {
    preHandler: [authenticateRequest, requireAnyPermission(
      ["tasks.progress.view", "all"],
      ["tasks.progress.view_team", "own"],
      ["tasks.view_own", "own"],
      ["tasks.view", "all"]
    )]
  };

  async function statsFor(employeeIds: string[]) {
    if (!employeeIds.length) return [];
    const result = await pool.query(`${statsCte} ${statsSelect} ORDER BY s.full_name`, [employeeIds]);
    return result.rows.map(mapStats);
  }

  async function detail(employeeId: string) {
    const stats = (await statsFor([employeeId]))[0];
    if (!stats) throw new AppError("EMPLOYEE_NOT_FOUND", "الموظف غير موجود", 404);
    const tasks = await pool.query(
      `SELECT t.id,t.code,t.title,t.status,t.priority,
              to_char(t.due_date,'YYYY-MM-DD') AS due_date,
              t.completed_at,
              CASE WHEN t.completed_at IS NOT NULL AND t.due_date IS NOT NULL
                     AND ${completedDay} > t.due_date
                   THEN (${completedDay} - t.due_date)
                   WHEN t.completed_at IS NULL AND t.due_date IS NOT NULL AND t.due_date < ${cairoToday}
                   THEN (${cairoToday} - t.due_date)
                   ELSE NULL END AS late_by_days,
              CASE WHEN t.completed_at IS NOT NULL
                   THEN (t.due_date IS NULL OR ${completedDay} <= t.due_date)
                   ELSE NULL END AS on_time
         FROM task_assignees ta
         JOIN tasks t ON t.id = ta.task_id
        WHERE ta.employee_id = $1 AND t.status <> 'CANCELLED'
        ORDER BY (t.status = 'COMPLETED') ASC, t.due_date NULLS LAST, t.created_at DESC
        LIMIT 200`,
      [employeeId]
    );
    const rows = tasks.rows.map(row => ({
      ...row,
      late_by_days: row.late_by_days === null || row.late_by_days === undefined ? null : Number(row.late_by_days),
      on_time: row.on_time === null || row.on_time === undefined ? null : Boolean(row.on_time)
    }));
    return {
      ...stats,
      late_tasks: rows.filter(row => row.late_by_days !== null && row.status !== "COMPLETED"),
      completed_late_tasks: rows.filter(row => row.status === "COMPLETED" && row.on_time === false),
      in_progress_tasks: rows.filter(row => row.status === "IN_PROGRESS"),
      recent_completed: rows.filter(row => row.status === "COMPLETED").slice(0, 10)
    };
  }

  // The signed-in person's own progress: the same numbers he sees on his own page.
  app.get("/api/tasks/progress/me", canReadProgress, async request => {
    const employeeId = request.user!.employeeId;
    if (!employeeId) throw new AppError("EMPLOYEE_LINK_REQUIRED", "الحساب غير مرتبط بموظف", 403);
    return { data: await detail(employeeId) };
  });

  // Everyone this account may look at: all active employees for a manager, the people on the shifts
  // he leads plus himself for a supervisor, and himself for anyone else.
  app.get("/api/tasks/progress/people", canReadProgress, async request => {
    const client = await pool.connect();
    try {
      const access = await loadTaskAccess(client, request.user!.userId, request.user!.employeeId);
      let ids: string[];
      if (access.all) {
        const all = await client.query<{ id: string }>("SELECT id FROM employees WHERE is_active = TRUE ORDER BY full_name");
        ids = all.rows.map(row => row.id);
      } else {
        ids = progressScopeIds(access);
        if (!ids.length) throw new AppError("EMPLOYEE_LINK_REQUIRED", "الحساب غير مرتبط بموظف", 403);
      }
      const rows = await statsFor(ids);
      return { data: rows, scope: access.all ? "ALL" : access.canSeeTeam ? "TEAM" : "SELF" };
    } finally { client.release(); }
  });

  app.get("/api/tasks/progress/employee/:employeeId", canReadProgress, async request => {
    const employeeId = (request.params as { employeeId: string }).employeeId;
    const client = await pool.connect();
    try {
      const access = await loadTaskAccess(client, request.user!.userId, request.user!.employeeId);
      const ids = progressScopeIds(access, employeeId);
      if (!ids.length) throw new AppError("TASK_FORBIDDEN", "لا يمكنك عرض تقدم هذا الموظف", 403);
      return { data: await detail(employeeId) };
    } finally { client.release(); }
  });
}
