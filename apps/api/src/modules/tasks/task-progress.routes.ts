import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pool, withTransaction } from "../../db/pool.js";
import { AppError } from "../../http/errors.js";
import { writeAudit } from "../audit/audit.service.js";
import { authenticateRequest } from "../auth/auth.middleware.js";
import { requireAnyPermission, requirePermission } from "../rbac/permission.guard.js";
import { hasPermission } from "../rbac/rbac.service.js";
import { loadTaskAccess, progressScopeIds } from "./task-access.js";

/**
 * Per-person task progress.
 *
 * The counts are facts read from the tasks: assigned, finished, still running, waiting, late and
 * finished on time. A task counts as finished on time when its completion day is on or before its
 * own due date; a task that is still open counts as late once its own due date has passed. Cairo is
 * the business day the factory works in, so the comparison is made there and not on the server clock.
 *
 * The rating is NOT derived from those counts. A person gives it, and every rating is stored with
 * who gave it and when, so the history can be traced. Nothing here reads or writes pay data.
 */
const cairoToday = `(now() AT TIME ZONE 'Africa/Cairo')::date`;
const cairoDay = (column: string) => `(${column} AT TIME ZONE 'Africa/Cairo')::date`;
const completedDay = cairoDay("t.completed_at");

const latestRatingJoin = `
  LEFT JOIN LATERAL (
    SELECT r.score, r.note, r.created_at, r.rated_by,
           ru.username AS rated_by_username,
           COALESCE(re.full_name, ru.username) AS rated_by_name
      FROM employee_task_ratings r
      JOIN users ru ON ru.id = r.rated_by
      LEFT JOIN employees re ON re.id = ru.employee_id
     WHERE r.employee_id = s.id
     ORDER BY r.created_at DESC, r.id DESC
     LIMIT 1
  ) rating ON TRUE`;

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
    rating.score AS rating, rating.note AS rating_note, rating.created_at AS rating_at,
    rating.rated_by_name, rating.rated_by_username
  FROM scope s
  LEFT JOIN agg ON agg.employee_id = s.id
  ${latestRatingJoin}`;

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
    rating: row.rating === null || row.rating === undefined ? null : Number(row.rating),
    rating_note: (row.rating_note as string | null) ?? null,
    rating_at: (row.rating_at as string | null) ?? null,
    rated_by_name: (row.rated_by_name as string | null) ?? null,
    rated_by_username: (row.rated_by_username as string | null) ?? null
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

  async function ratingHistory(employeeId: string) {
    const result = await pool.query(
      `SELECT r.id,r.score,r.note,r.created_at,ru.username AS rated_by_username,
              COALESCE(e.full_name,ru.username) AS rated_by_name
         FROM employee_task_ratings r
         JOIN users ru ON ru.id=r.rated_by
         LEFT JOIN employees e ON e.id=ru.employee_id
        WHERE r.employee_id=$1
        ORDER BY r.created_at DESC, r.id DESC
        LIMIT 50`,
      [employeeId]
    );
    return result.rows.map(row => ({ ...row, score: Number(row.score) }));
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
      rating_history: await ratingHistory(employeeId),
      late_tasks: rows.filter(row => row.late_by_days !== null && row.status !== "COMPLETED"),
      completed_late_tasks: rows.filter(row => row.status === "COMPLETED" && row.on_time === false),
      in_progress_tasks: rows.filter(row => row.status === "IN_PROGRESS"),
      recent_completed: rows.filter(row => row.status === "COMPLETED").slice(0, 10)
    };
  }

  // The signed-in person's own progress: the same numbers, and the rating someone gave him.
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

  // A rating is given, not computed. Whoever may rate (a direct supervisor and above) records it
  // with an optional short note; every rating is kept so the history shows who said what and when.
  app.post("/api/tasks/ratings", { preHandler: [authenticateRequest, requirePermission("tasks.rating.give", "all")] }, async (request, reply) => {
    const parsed = z.object({
      employeeId: z.string().uuid(),
      score: z.number().int().min(1).max(5),
      note: z.string().trim().max(500).nullable().optional()
    }).safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "اختر تقييمًا من 1 إلى 5", 422);

    const result = await withTransaction(async client => {
      const employee = await client.query<{ id: string; full_name: string }>(
        "SELECT id,full_name FROM employees WHERE id=$1 AND is_active=TRUE",
        [parsed.data.employeeId]
      );
      if (!employee.rowCount) throw new AppError("EMPLOYEE_NOT_FOUND", "الموظف غير موجود أو غير نشط", 422);

      if (parsed.data.employeeId === request.user!.employeeId) {
        throw new AppError("SELF_RATING_FORBIDDEN", "لا يمكنك تقييم نفسك", 403);
      }
      // A supervisor or shift leader rates the people he leads; a manager, HR and the production
      // manager may rate anyone. Nobody gets to rate outside the people they already see.
      const access = await loadTaskAccess(client, request.user!.userId, request.user!.employeeId);
      const canRateAll = await hasPermission(client, request.user!.userId, "tasks.progress.view", "all");
      if (!canRateAll && !access.teamEmployeeIds.includes(parsed.data.employeeId)) {
        throw new AppError("RATING_FORBIDDEN", "يمكنك تقييم من تشرف عليهم فقط", 403);
      }

      const inserted = await client.query(
        `INSERT INTO employee_task_ratings(employee_id,score,note,rated_by)
         VALUES($1,$2,$3,$4)
         RETURNING id,employee_id,score,note,rated_by,created_at`,
        [parsed.data.employeeId, parsed.data.score, parsed.data.note ?? null, request.user!.userId]
      );
      await writeAudit(client, {
        actorUserId: request.user!.userId, actorEmployeeId: request.user!.employeeId,
        action: "rate_employee", module: "tasks", entityType: "employee_rating",
        entityId: inserted.rows[0].id,
        afterData: { employee_id: parsed.data.employeeId, score: parsed.data.score, note: parsed.data.note ?? null },
        ipAddress: request.ip, userAgent: request.headers["user-agent"] ?? null
      });
      return { ...inserted.rows[0], score: Number(inserted.rows[0].score), employee_name: employee.rows[0]!.full_name };
    });
    return reply.code(201).send({ data: result });
  });

  app.get("/api/tasks/ratings/employee/:employeeId", canReadProgress, async request => {
    const employeeId = (request.params as { employeeId: string }).employeeId;
    const client = await pool.connect();
    try {
      const access = await loadTaskAccess(client, request.user!.userId, request.user!.employeeId);
      progressScopeIds(access, employeeId);
      return { data: await ratingHistory(employeeId) };
    } finally { client.release(); }
  });
}
