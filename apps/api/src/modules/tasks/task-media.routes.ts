import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pool, withTransaction } from "../../db/pool.js";
import { compressImage } from "../media/image-compress.service.js";
import { AppError } from "../../http/errors.js";
import { writeAudit } from "../audit/audit.service.js";
import { authenticateRequest } from "../auth/auth.middleware.js";
import { requireAnyPermission } from "../rbac/permission.guard.js";
import { assertTaskVisible, loadTaskAccess } from "./task-access.js";

// Photos arrive already resized and compressed by the browser; a voice note is a short Opus clip.
// 1.5 MB of decoded bytes covers both and keeps a task's media inside a free database plan.
const MAX_ATTACHMENT_BYTES = 1_500_000;
// Base64 grows the payload by a third, so the route needs a body limit above the decoded cap.
const UPLOAD_BODY_LIMIT = 2_600_000;
const MAX_ATTACHMENTS_PER_REQUEST = 6;

const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
const VOICE_TYPES = ["audio/webm", "audio/ogg", "audio/mp4", "audio/mpeg"] as const;

const attachmentInput = z.object({
  kind: z.enum(["PHOTO", "VOICE"]),
  mimeType: z.string().trim().min(3).max(80),
  dataBase64: z.string().min(16),
  durationSeconds: z.number().min(0.2).max(900).nullish(),
  width: z.number().int().min(1).max(20_000).nullish(),
  height: z.number().int().min(1).max(20_000).nullish()
});
type AttachmentInput = z.infer<typeof attachmentInput>;

type StoredAttachment = {
  id: string;
  kind: "PHOTO" | "VOICE";
  mime_type: string;
  byte_size: number;
  duration_seconds: number | null;
  width: number | null;
  height: number | null;
  created_at: string;
};

// A declared content type is not proof of the bytes. The first bytes of every allowed format are
// checked, and a file whose bytes do not match what it claims to be is refused.
function sniffMime(buffer: Buffer): string | null {
  const startsWith = (bytes: number[]) => bytes.every((byte, index) => buffer[index] === byte);
  if (startsWith([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (buffer.length > 12 && buffer.subarray(0, 4).toString("latin1") === "RIFF" && buffer.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  if (startsWith([0x1a, 0x45, 0xdf, 0xa3])) return "audio/webm";
  if (buffer.subarray(0, 4).toString("latin1") === "OggS") return "audio/ogg";
  if (buffer.length > 12 && buffer.subarray(4, 8).toString("latin1") === "ftyp") return "audio/mp4";
  if (buffer.subarray(0, 3).toString("latin1") === "ID3") return "audio/mpeg";
  if (buffer.length > 1 && buffer[0] === 0xff && ((buffer[1] ?? 0) & 0xe0) === 0xe0) return "audio/mpeg";
  return null;
}

function decodeAttachment(input: AttachmentInput): {
  mimeType: string;
  content: Buffer;
  durationSeconds: number | null;
} {
  const mimeType = (input.mimeType.split(";")[0] ?? "").trim().toLowerCase();
  const allowed = input.kind === "PHOTO" ? PHOTO_TYPES : VOICE_TYPES;
  if (!(allowed as readonly string[]).includes(mimeType)) {
    throw new AppError(
      "ATTACHMENT_TYPE_NOT_ALLOWED",
      input.kind === "PHOTO" ? "نوع الصورة غير مدعوم؛ استخدم JPG أو PNG أو WebP" : "نوع التسجيل الصوتي غير مدعوم",
      415
    );
  }
  let content: Buffer;
  try {
    content = Buffer.from(input.dataBase64, "base64");
  } catch {
    throw new AppError("ATTACHMENT_INVALID", "تعذر قراءة الملف المرسل", 422);
  }
  if (!content.length) throw new AppError("ATTACHMENT_INVALID", "الملف المرسل فارغ", 422);
  if (content.length > MAX_ATTACHMENT_BYTES) {
    throw new AppError("ATTACHMENT_TOO_LARGE", "حجم الملف أكبر من الحد المسموح (1.5 ميجابايت)", 413);
  }
  const detected = sniffMime(content);
  if (detected !== mimeType) {
    throw new AppError("ATTACHMENT_INVALID", "محتوى الملف لا يطابق نوعه", 422);
  }
  let durationSeconds: number | null = null;
  if (input.kind === "VOICE") {
    durationSeconds = input.durationSeconds ?? null;
    if (durationSeconds === null || durationSeconds <= 0) {
      throw new AppError("ATTACHMENT_INVALID", "مدة التسجيل الصوتي مطلوبة", 422);
    }
  }
  return { mimeType, content, durationSeconds };
}

function attachmentPayload(row: Record<string, unknown>): StoredAttachment & Record<string, unknown> {
  return {
    ...row,
    byte_size: Number(row.byte_size ?? 0),
    duration_seconds: row.duration_seconds === null || row.duration_seconds === undefined ? null : Number(row.duration_seconds)
  } as StoredAttachment & Record<string, unknown>;
}

const attachmentColumns = `a.id,a.task_id,a.comment_id,a.surface,a.kind,a.mime_type,a.byte_size,
  a.duration_seconds,a.width,a.height,a.created_by,a.created_at`;

async function insertAttachment(
  client: import("pg").PoolClient,
  taskId: string,
  commentId: string | null,
  surface: "TASK" | "CHAT",
  input: AttachmentInput,
  userId: string
) {
  const decoded = decodeAttachment(input);
  // Every photo is re-encoded before storage; voice notes pass through untouched.
  const stored = input.kind === "PHOTO"
    ? await compressImage({ content: decoded.content, mimeType: decoded.mimeType })
    : { content: decoded.content, mimeType: decoded.mimeType, width: null, height: null, originalBytes: decoded.content.length, compressed: false };
  const inserted = await client.query(
    `INSERT INTO task_attachments(task_id,comment_id,surface,kind,mime_type,byte_size,duration_seconds,width,height,created_by)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     RETURNING ${attachmentColumns.replaceAll("a.", "")}`,
    [
      taskId, commentId, surface, input.kind, stored.mimeType, stored.content.length,
      decoded.durationSeconds, input.kind === "PHOTO" ? stored.width ?? input.width ?? null : null,
      input.kind === "PHOTO" ? stored.height ?? input.height ?? null : null, userId
    ]
  );
  const row = inserted.rows[0];
  await client.query("INSERT INTO task_attachment_data(attachment_id,content) VALUES($1,$2)", [row.id, stored.content]);
  return attachmentPayload(row);
}

export async function taskMediaRoutes(app: FastifyInstance) {
  const canReadTask = { preHandler: [authenticateRequest, requireAnyPermission(["tasks.view", "all"], ["tasks.view_own", "own"], ["tasks.progress.view_team", "own"])] };

  // Photos and voice notes attached to the task itself (the gallery and the recordings list).
  app.post("/api/tasks/:id/media", {
    preHandler: [authenticateRequest, requireAnyPermission(["tasks.media.upload", "own"])],
    bodyLimit: UPLOAD_BODY_LIMIT
  }, async (request, reply) => {
    const taskId = (request.params as { id: string }).id;
    const parsed = z.object({ attachments: z.array(attachmentInput).min(1).max(MAX_ATTACHMENTS_PER_REQUEST) }).safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "بيانات المرفق غير صحيحة", 422);
    const saved = await withTransaction(async client => {
      const access = await loadTaskAccess(client, request.user!.userId, request.user!.employeeId);
      await assertTaskVisible(client, access, taskId);
      const rows = [];
      for (const input of parsed.data.attachments) {
        rows.push(await insertAttachment(client, taskId, null, "TASK", input, request.user!.userId));
      }
      await writeAudit(client, {
        actorUserId: request.user!.userId, actorEmployeeId: request.user!.employeeId,
        action: "attach_media", module: "tasks", entityType: "task", entityId: taskId,
        afterData: { attachments: rows.map(row => ({ id: row.id, kind: row.kind, byte_size: row.byte_size })) },
        ipAddress: request.ip, userAgent: request.headers["user-agent"] ?? null
      });
      return rows;
    });
    return reply.code(201).send({ data: saved });
  });

  app.get("/api/tasks/:id/media", canReadTask, async request => {
    const taskId = (request.params as { id: string }).id;
    const client = await pool.connect();
    try {
      const access = await loadTaskAccess(client, request.user!.userId, request.user!.employeeId);
      await assertTaskVisible(client, access, taskId);
      const result = await client.query(
        `SELECT ${attachmentColumns},u.username AS author_username,
                COALESCE((SELECT em.full_name FROM employees em WHERE em.id=u.employee_id),
                     (SELECT em.full_name FROM employees em WHERE upper(em.code)=upper(u.username)),
                     u.username) AS author_name
           FROM task_attachments a
           JOIN users u ON u.id=a.created_by
           LEFT JOIN employees e ON e.id=u.employee_id
          WHERE a.task_id=$1 AND a.surface='TASK'
          ORDER BY a.created_at`,
        [taskId]
      );
      return { data: result.rows.map(attachmentPayload) };
    } finally { client.release(); }
  });

  // The chat: text comments plus the photos and voice notes sent with them.
  app.get("/api/tasks/:id/chat", canReadTask, async request => {
    const taskId = (request.params as { id: string }).id;
    const client = await pool.connect();
    try {
      const access = await loadTaskAccess(client, request.user!.userId, request.user!.employeeId);
      await assertTaskVisible(client, access, taskId);
      const comments = await client.query(
        `SELECT 'COMMENT'::text AS item_type,c.id,c.body AS text,c.created_at,c.author_user_id,
                u.username AS author_username,COALESCE((SELECT em.full_name FROM employees em WHERE em.id=u.employee_id),
                     (SELECT em.full_name FROM employees em WHERE upper(em.code)=upper(u.username)),
                     u.username) AS author_name,
                COALESCE((SELECT jsonb_agg(jsonb_build_object(
                            'id',a.id,'kind',a.kind,'mime_type',a.mime_type,'byte_size',a.byte_size,
                            'duration_seconds',a.duration_seconds,'width',a.width,'height',a.height,
                            'created_at',a.created_at) ORDER BY a.created_at)
                          FROM task_attachments a WHERE a.comment_id=c.id),'[]'::jsonb) AS attachments
           FROM task_comments c
           JOIN users u ON u.id=c.author_user_id
           LEFT JOIN employees e ON e.id=u.employee_id
          WHERE c.task_id=$1
          ORDER BY c.created_at`,
        [taskId]
      );
      const mediaOnly = await client.query(
        `SELECT 'MEDIA'::text AS item_type,a.id,NULL::text AS text,a.created_at,a.created_by AS author_user_id,
                u.username AS author_username,COALESCE((SELECT em.full_name FROM employees em WHERE em.id=u.employee_id),
                     (SELECT em.full_name FROM employees em WHERE upper(em.code)=upper(u.username)),
                     u.username) AS author_name,
                jsonb_build_array(jsonb_build_object(
                  'id',a.id,'kind',a.kind,'mime_type',a.mime_type,'byte_size',a.byte_size,
                  'duration_seconds',a.duration_seconds,'width',a.width,'height',a.height,
                  'created_at',a.created_at)) AS attachments
           FROM task_attachments a
           JOIN users u ON u.id=a.created_by
           LEFT JOIN employees e ON e.id=u.employee_id
          WHERE a.task_id=$1 AND a.comment_id IS NULL AND a.surface='CHAT'
          ORDER BY a.created_at`,
        [taskId]
      );
      const items = [...comments.rows, ...mediaOnly.rows].sort((left, right) => {
        const leftTime = new Date(left.created_at as string).getTime();
        const rightTime = new Date(right.created_at as string).getTime();
        return leftTime - rightTime || String(left.id).localeCompare(String(right.id));
      });
      return { data: items };
    } finally { client.release(); }
  });

  app.post("/api/tasks/:id/chat", {
    preHandler: [authenticateRequest, requireAnyPermission(["tasks.comment", "own"], ["tasks.media.upload", "own"])],
    bodyLimit: UPLOAD_BODY_LIMIT
  }, async (request, reply) => {
    const taskId = (request.params as { id: string }).id;
    const parsed = z.object({
      text: z.string().max(4000).optional(),
      attachments: z.array(attachmentInput).max(MAX_ATTACHMENTS_PER_REQUEST).optional()
    }).safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "بيانات الرسالة غير صحيحة", 422);
    const text = (parsed.data.text ?? "").trim();
    const attachments = parsed.data.attachments ?? [];
    if (!text && !attachments.length) throw new AppError("VALIDATION_ERROR", "اكتب رسالة أو أرفق صورة أو تسجيلًا", 422);

    const saved = await withTransaction(async client => {
      const access = await loadTaskAccess(client, request.user!.userId, request.user!.employeeId);
      const task = await assertTaskVisible(client, access, taskId);
      if (task.status === "CANCELLED") throw new AppError("TASK_NOT_FOUND", "المهمة ملغاة", 409);
      // Every attachment is validated before anything is written, so a rejected file leaves no
      // half-saved message behind.
      for (const input of attachments) decodeAttachment(input);
      let commentId: string | null = null;
      if (text) {
        const comment = await client.query<{ id: string }>(
          "INSERT INTO task_comments(task_id,author_user_id,body) VALUES($1,$2,$3) RETURNING id",
          [taskId, request.user!.userId, text]
        );
        commentId = comment.rows[0]!.id;
      }
      const rows = [];
      for (const input of attachments) {
        rows.push(await insertAttachment(client, taskId, commentId, "CHAT", input, request.user!.userId));
      }
      await writeAudit(client, {
        actorUserId: request.user!.userId, actorEmployeeId: request.user!.employeeId,
        action: "send_chat_message", module: "tasks", entityType: "task", entityId: taskId,
        afterData: { comment_id: commentId, text_length: text.length, attachments: rows.map(row => ({ id: row.id, kind: row.kind })) },
        ipAddress: request.ip, userAgent: request.headers["user-agent"] ?? null
      });
      return { commentId, text, attachments: rows };
    });
    return reply.code(201).send({ data: saved });
  });

  // The bytes. Same-origin only: the session cookie decides who may read them.
  app.get("/api/tasks/attachments/:attachmentId/content", canReadTask, async (request, reply) => {
    const attachmentId = (request.params as { attachmentId: string }).attachmentId;
    const client = await pool.connect();
    try {
      const found = await client.query<{ task_id: string; mime_type: string; byte_size: number; kind: string }>(
        "SELECT task_id,mime_type,byte_size,kind FROM task_attachments WHERE id=$1",
        [attachmentId]
      );
      const row = found.rows[0];
      if (!row) throw new AppError("ATTACHMENT_NOT_FOUND", "المرفق غير موجود", 404);
      const access = await loadTaskAccess(client, request.user!.userId, request.user!.employeeId);
      await assertTaskVisible(client, access, row.task_id);
      const data = await client.query<{ content: Buffer }>("SELECT content FROM task_attachment_data WHERE attachment_id=$1", [attachmentId]);
      const content = data.rows[0]?.content;
      if (!content) throw new AppError("ATTACHMENT_NOT_FOUND", "المرفق غير موجود", 404);
      const extension = row.mime_type === "image/png" ? "png" : row.mime_type === "image/webp" ? "webp"
        : row.mime_type === "image/jpeg" ? "jpg" : row.mime_type === "audio/ogg" ? "ogg"
        : row.mime_type === "audio/mp4" ? "m4a" : row.mime_type === "audio/mpeg" ? "mp3" : "webm";
      return reply
        .header("Content-Type", row.mime_type)
        .header("Content-Length", String(row.byte_size))
        .header("Content-Disposition", `inline; filename="task-${row.kind.toLowerCase()}-${attachmentId}.${extension}"`)
        .header("Cache-Control", "private, max-age=600")
        .header("X-Content-Type-Options", "nosniff")
        .send(content);
    } finally { client.release(); }
  });

  // A wrong photo in a chat has to be removable. Only the person who added it, or an account that
  // may edit every task, can remove it, and the removal is audited.
  app.delete("/api/tasks/attachments/:attachmentId", { preHandler: [authenticateRequest] }, async request => {
    const attachmentId = (request.params as { attachmentId: string }).attachmentId;
    return withTransaction(async client => {
      const found = await client.query<{ id: string; task_id: string; created_by: string; kind: string; byte_size: number }>(
        "SELECT id,task_id,created_by,kind,byte_size FROM task_attachments WHERE id=$1 FOR UPDATE",
        [attachmentId]
      );
      const row = found.rows[0];
      if (!row) throw new AppError("ATTACHMENT_NOT_FOUND", "المرفق غير موجود", 404);
      const access = await loadTaskAccess(client, request.user!.userId, request.user!.employeeId);
      await assertTaskVisible(client, access, row.task_id);
      const canEditAll = await client.query(
        `SELECT EXISTS(
           SELECT 1 FROM user_roles ur
             JOIN role_permissions rp ON rp.role_id=ur.role_id
             JOIN permissions p ON p.id=rp.permission_id
             JOIN roles r ON r.id=ur.role_id
            WHERE ur.user_id=$1 AND p.code='tasks.edit' AND (p.scope IS NULL OR p.scope='all') AND r.is_active=TRUE
         ) AS allowed`,
        [request.user!.userId]
      );
      if (row.created_by !== request.user!.userId && !canEditAll.rows[0]?.allowed) {
        throw new AppError("TASK_FORBIDDEN", "يمكنك حذف المرفقات التي أضفتها أنت فقط", 403);
      }
      await client.query("DELETE FROM task_attachment_data WHERE attachment_id=$1", [attachmentId]);
      await client.query("DELETE FROM task_attachments WHERE id=$1", [attachmentId]);
      await writeAudit(client, {
        actorUserId: request.user!.userId, actorEmployeeId: request.user!.employeeId,
        action: "delete_media", module: "tasks", entityType: "task", entityId: row.task_id,
        beforeData: { attachment_id: row.id, kind: row.kind, byte_size: row.byte_size },
        ipAddress: request.ip, userAgent: request.headers["user-agent"] ?? null
      });
      return { data: { id: attachmentId, deleted: true } };
    });
  });
}
