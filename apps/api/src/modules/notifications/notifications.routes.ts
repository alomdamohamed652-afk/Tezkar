import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pool, withTransaction } from "../../db/pool.js";
import { AppError } from "../../http/errors.js";
import { authenticateRequest } from "../auth/auth.middleware.js";
import { requirePermission } from "../rbac/permission.guard.js";
import { notifyUser } from "./push.service.js";

// An audience is a union of picks: any role, any user, any responsibility tag, or everyone.
// Picking a role and a tag together reaches both groups instead of forcing one choice.
const audienceSchema = z.object({
  all: z.boolean().optional(),
  roles: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
  userIds: z.array(z.string().uuid()).max(200).optional(),
  tagIds: z.array(z.string().uuid()).max(50).optional(),
  // Single-choice fields stay accepted so an older screen keeps sending.
  kind: z.enum(["ALL", "ROLE", "USER", "TAG"]).optional(),
  roleCode: z.string().trim().max(60).optional(),
  userId: z.string().uuid().optional(),
  tagId: z.string().uuid().optional()
});

type AudienceInput = z.infer<typeof audienceSchema>;

function normalizeAudience(input: AudienceInput) {
  const roles = new Set<string>(input.roles ?? []);
  const userIds = new Set<string>(input.userIds ?? []);
  const tagIds = new Set<string>(input.tagIds ?? []);
  let all = input.all === true;
  if (input.kind === "ALL") all = true;
  if (input.kind === "ROLE" && input.roleCode) roles.add(input.roleCode);
  if (input.kind === "USER" && input.userId) userIds.add(input.userId);
  if (input.kind === "TAG" && input.tagId) tagIds.add(input.tagId);
  return { all, roles: [...roles], userIds: [...userIds], tagIds: [...tagIds] };
}

async function resolveAudience(input: AudienceInput) {
  const { all, roles, userIds, tagIds } = normalizeAudience(input);
  if (!all && !roles.length && !userIds.length && !tagIds.length) {
    throw new AppError("RECIPIENT_REQUIRED", "اختار دور أو مستخدم أو تاج أو «الكل»", 422);
  }
  const result = await pool.query(
    `WITH picked AS (
       SELECT u.id
         FROM users u
         JOIN user_roles ur ON ur.user_id=u.id
         JOIN roles r ON r.id=ur.role_id AND r.is_active=TRUE
        WHERE u.is_active=TRUE AND r.code = ANY($1::text[])
       UNION
       SELECT u.id FROM users u WHERE u.is_active=TRUE AND u.id = ANY($2::uuid[])
       UNION
       SELECT u.id
         FROM users u
         JOIN employee_tag_assignments a ON a.employee_id=u.employee_id
         JOIN employee_tags t ON t.id=a.tag_id AND t.is_active=TRUE
        WHERE u.is_active=TRUE AND a.tag_id = ANY($3::uuid[])
       UNION
       SELECT u.id FROM users u WHERE u.is_active=TRUE AND $4::boolean
     )
     SELECT id FROM picked`,
    [roles, userIds, tagIds, all]
  );
  return result.rows.map((row: { id: string }) => row.id);
}

export async function notificationRoutes(app: FastifyInstance) {
  app.get("/api/notifications/unread-count", { preHandler: [authenticateRequest] }, async request => {
    const result = await pool.query(
      "SELECT count(*)::int AS count FROM user_notifications WHERE user_id=$1 AND read_at IS NULL",
      [request.user!.userId]
    );
    return { data: { count: Number(result.rows[0]?.count ?? 0) } };
  });

  app.get("/api/notifications", { preHandler: [authenticateRequest] }, async request => {
    // The centre filters by type and by read state; both are optional.
    const query = z.object({
      type: z.string().trim().max(80).optional(),
      read: z.enum(["all", "unread", "read"]).default("all"),
      limit: z.coerce.number().int().min(1).max(300).default(100)
    }).safeParse(request.query);
    if (!query.success) throw new AppError("VALIDATION_ERROR", "بيانات البحث غير صحيحة", 422);
    const filter = query.data;
    const params: unknown[] = [request.user!.userId];
    const where = ["user_id=$1"];
    if (filter.type) { params.push(filter.type); where.push(`type=$${params.length}`); }
    if (filter.read === "unread") where.push("read_at IS NULL");
    if (filter.read === "read") where.push("read_at IS NOT NULL");
    params.push(filter.limit);
    const result = await pool.query(
      `SELECT id,type,title,message,entity_type,entity_id,created_at,read_at
         FROM user_notifications WHERE ${where.join(" AND ")}
        ORDER BY created_at DESC LIMIT $${params.length}`,
      params
    );
    const unread = await pool.query(
      "SELECT count(*)::int AS count FROM user_notifications WHERE user_id=$1 AND read_at IS NULL",
      [request.user!.userId]
    );
    return { data: result.rows, unreadCount: unread.rows[0].count };
  });

  app.patch("/api/notifications/:id/read", { preHandler: [authenticateRequest] }, async request => {
    const id = z.string().uuid().safeParse((request.params as { id: string }).id);
    if (!id.success) throw new AppError("VALIDATION_ERROR", "معرّف الإشعار غير صحيح", 422);
    const result = await pool.query(
      "UPDATE user_notifications SET read_at=COALESCE(read_at,now()) WHERE id=$1 AND user_id=$2 RETURNING id,read_at",
      [id.data, request.user!.userId]
    );
    if (!result.rowCount) throw new AppError("NOTIFICATION_NOT_FOUND", "الإشعار غير موجود", 404);
    return { data: result.rows[0] };
  });

  // Every type with this user's preference, so the centre and the settings screen are
  // built from the registry rather than from a list kept in the interface.
  app.get("/api/notifications/types", { preHandler: [authenticateRequest] }, async request => {
    const result = await pool.query(
      `SELECT t.code, t.label, t.description, t.audiences,
              COALESCE(p.enabled, t.default_enabled) AS enabled
         FROM notification_types t
         LEFT JOIN notification_preferences p ON p.type = t.code AND p.user_id = $1
        ORDER BY t.code`,
      [request.user!.userId]
    );
    return { data: result.rows };
  });

  app.get("/api/notifications/preferences", { preHandler: [authenticateRequest] }, async request => {
    const result = await pool.query(
      `SELECT t.code, t.label, COALESCE(p.enabled, t.default_enabled) AS enabled
         FROM notification_types t
         LEFT JOIN notification_preferences p ON p.type = t.code AND p.user_id = $1
        ORDER BY t.code`,
      [request.user!.userId]
    );
    return { data: result.rows };
  });

  app.put("/api/notifications/preferences", { preHandler: [authenticateRequest] }, async request => {
    const parsed = z.object({
      preferences: z.array(z.object({ type: z.string().trim().min(1).max(80), enabled: z.boolean() })).min(1).max(100)
    }).safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "بيانات التفضيلات غير صحيحة", 422);
    await withTransaction(async client => {
      for (const item of parsed.data.preferences) {
        const exists = await client.query("SELECT 1 FROM notification_types WHERE code=$1", [item.type]);
        if (!exists.rowCount) throw new AppError("NOTIFICATION_TYPE_UNKNOWN", "نوع إشعار غير معروف: " + item.type, 422);
        await client.query(
          `INSERT INTO notification_preferences(user_id, type, enabled, updated_at)
           VALUES($1,$2,$3,now())
           ON CONFLICT (user_id, type) DO UPDATE SET enabled=EXCLUDED.enabled, updated_at=now()`,
          [request.user!.userId, item.type, item.enabled]
        );
      }
    });
    return { data: { updated: parsed.data.preferences.length } };
  });

  // The administrator writes one notification and chooses who receives it.
  app.get("/api/notifications/audiences", { preHandler: [authenticateRequest, requirePermission("notifications.broadcast")] }, async () => {
    const [roles, tags] = await Promise.all([
      pool.query("SELECT code, name FROM roles WHERE is_active=TRUE ORDER BY name"),
      pool.query(
        `SELECT t.id, t.code, t.name, COUNT(a.employee_id)::int AS employee_count
           FROM employee_tags t
           LEFT JOIN employee_tag_assignments a ON a.tag_id=t.id
           LEFT JOIN employees e ON e.id=a.employee_id AND e.is_active=TRUE
          WHERE t.is_active=TRUE
          GROUP BY t.id, t.code, t.name
          ORDER BY t.name`
      )
    ]);
    return { data: { roles: roles.rows, tags: tags.rows } };
  });

  // A live estimate before sending: how many people this exact mix reaches, and who they are.
  app.get("/api/notifications/recipients", { preHandler: [authenticateRequest, requirePermission("notifications.broadcast")] }, async request => {
    const csv = (v: unknown) => typeof v === "string" && v.trim()
      ? v.split(",").map(part => part.trim()).filter(Boolean)
      : [];
    const raw = (request.query ?? {}) as Record<string, unknown>;
    const parsed = audienceSchema.safeParse({
      all: raw.all === "1" || raw.all === "true",
      roles: csv(raw.roles),
      userIds: csv(raw.userIds),
      tagIds: csv(raw.tagIds),
      kind: typeof raw.kind === "string" ? raw.kind : undefined,
      roleCode: typeof raw.roleCode === "string" ? raw.roleCode : undefined,
      userId: typeof raw.userId === "string" ? raw.userId : undefined,
      tagId: typeof raw.tagId === "string" ? raw.tagId : undefined
    });
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "بيانات الجمهور غير صحيحة", 422);
    const { all, roles, userIds, tagIds } = normalizeAudience(parsed.data);
    if (!all && !roles.length && !userIds.length && !tagIds.length) {
      return { data: { count: 0, sample: [] } };
    }
    const ids = await resolveAudience(parsed.data);
    let sample: { id: string; name: string }[] = [];
    if (ids.length) {
      const names = await pool.query(
        `SELECT u.id, COALESCE((SELECT em.full_name FROM employees em WHERE em.id=u.employee_id), u.username) AS name
           FROM users u WHERE u.id = ANY($1::uuid[]) ORDER BY name LIMIT 6`,
        [ids]
      );
      sample = names.rows;
    }
    return { data: { count: ids.length, sample } };
  });

  app.get("/api/notifications/users", { preHandler: [authenticateRequest, requirePermission("notifications.broadcast")] }, async request => {
    const parsed = z.object({ q: z.string().trim().max(80).default("") }).safeParse(request.query);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "بيانات البحث غير صحيحة", 422);
    const term = "%" + parsed.data.q + "%";
    const result = await pool.query(
      `SELECT u.id, u.username,
              COALESCE((SELECT em.full_name FROM employees em WHERE em.id=u.employee_id), u.username) AS name
         FROM users u
        WHERE u.is_active=TRUE AND (u.username ILIKE $1 OR EXISTS (SELECT 1 FROM employees em WHERE em.id=u.employee_id AND em.full_name ILIKE $1))
        ORDER BY name LIMIT 20`,
      [term]
    );
    return { data: result.rows };
  });

  app.post("/api/notifications/broadcast", { preHandler: [authenticateRequest, requirePermission("notifications.broadcast")] }, async (request, reply) => {
    const parsed = z.object({
      title: z.string().trim().min(2).max(160),
      message: z.string().trim().min(2).max(2000),
      link: z.string().trim().max(300).optional(),
      audience: audienceSchema
    }).safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "بيانات الإشعار غير صحيحة", 422);
    const input = parsed.data;
    const recipients = await resolveAudience(input.audience);
    if (!recipients.length) throw new AppError("NO_RECIPIENTS", "مفيش مستخدمين مطابقين للجمهور المحدد", 422);
    let created = 0, pushed = 0;
    for (const userId of recipients) {
      const result = await notifyUser(userId, {
        type: "admin.broadcast", title: input.title, message: input.message, link: input.link ?? null
      });
      if (result.created) created += 1;
      pushed += result.pushed;
    }
    return reply.code(201).send({ data: { recipients: recipients.length, created, pushed } });
  });

  app.post("/api/notifications/read-all", { preHandler: [authenticateRequest] }, async request => {
    const result = await pool.query(
      "UPDATE user_notifications SET read_at=now() WHERE user_id=$1 AND read_at IS NULL",
      [request.user!.userId]
    );
    return { data: { updated: result.rowCount ?? 0 } };
  });
}
