import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pool } from "../../db/pool.js";
import { AppError } from "../../http/errors.js";
import { authenticateRequest } from "../auth/auth.middleware.js";
import { clearCounter, createBlock, invalidateBlockCache, ipExempt, SECURITY_LIMITS, writeSecurityAudit } from "./security.service.js";

async function assertSystemManager(userId: string) {
  const r = await pool.query(
    `SELECT EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id
       WHERE ur.user_id = $1 AND r.code = 'manager' AND r.is_system = TRUE AND r.is_active = TRUE) AS allowed`,
    [userId]
  );
  if (!r.rows[0]?.allowed) throw new AppError("HEALTH_ADMIN_REQUIRED", "إدارة الحظر متاحة لمدير النظام فقط", 403);
}

const ROWS = `SELECT b.id, b.kind, b.username, b.device_id, host(b.ip_address) AS ip_address, b.reason, b.source, b.level,
  b.created_at, b.expires_at, b.released_at, cu.username AS created_by_username, ru.username AS released_by_username
  FROM security_blocks b LEFT JOIN users cu ON cu.id=b.created_by LEFT JOIN users ru ON ru.id=b.released_by`;

export async function securityRoutes(app: FastifyInstance) {
  app.get("/api/admin/security/blocks", { preHandler: [authenticateRequest] }, async request => {
    await assertSystemManager(request.user!.userId);
    const active = await pool.query(`${ROWS} WHERE b.released_at IS NULL AND b.expires_at > now() ORDER BY b.created_at DESC LIMIT 200`);
    const recent = await pool.query(`${ROWS} WHERE b.released_at IS NOT NULL OR b.expires_at <= now() ORDER BY b.created_at DESC LIMIT 30`);
    return {
      data: {
        active: active.rows,
        recent: recent.rows,
        limits: SECURITY_LIMITS,
        yourIp: { address: request.ip, usable: !ipExempt(request.ip) }
      }
    };
  });

  app.post("/api/admin/security/blocks", { preHandler: [authenticateRequest] }, async request => {
    await assertSystemManager(request.user!.userId);
    const body = z.object({
      kind: z.enum(["device", "account", "account_device"]),
      username: z.string().trim().max(100).optional(),
      deviceId: z.string().trim().max(128).optional(),
      minutes: z.coerce.number().int().min(5).max(10080).default(1440),
      reason: z.string().trim().min(3).max(300)
    }).parse(request.body);
    if ((body.kind !== "device" && !body.username) || (body.kind !== "account" && !body.deviceId)) {
      throw new AppError("VALIDATION_ERROR", "اكتب اسم المستخدم و/أو رقم الجهاز المطلوب لنوع الحظر", 422);
    }
    if (body.username && body.username.toLowerCase() === request.user!.username?.toLowerCase()) {
      throw new AppError("VALIDATION_ERROR", "لا يمكنك حظر حسابك أنت", 422);
    }
    const created = await createBlock(body.kind, { username: body.username ?? null, deviceId: body.deviceId ?? null }, body.reason, {
      minutes: body.minutes, source: "manual", createdBy: request.user!.userId, userAgent: String(request.headers["user-agent"] ?? "") || null
    });
    return { data: created };
  });

  app.post("/api/admin/security/blocks/:id/release", { preHandler: [authenticateRequest] }, async request => {
    await assertSystemManager(request.user!.userId);
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const r = await pool.query(
      "UPDATE security_blocks SET released_at=now(), released_by=$2 WHERE id=$1 AND released_at IS NULL RETURNING kind, username, device_id",
      [id, request.user!.userId]
    );
    const row = r.rows[0];
    if (!row) throw new AppError("NOT_FOUND", "الحظر غير موجود أو تم فكه بالفعل", 404);
    // Reset the matching counters so the person gets a clean start.
    if (row.kind === "account_device") await clearCounter("login-ad", `${row.username}|${row.device_id}`);
    if (row.kind === "account") { await clearCounter("login-acct", row.username); await clearCounter("login-acct-admin", row.username); }
    invalidateBlockCache();
    await writeSecurityAudit("security_block_released", {
      actorUserId: request.user!.userId, ip: request.ip, userAgent: String(request.headers["user-agent"] ?? "") || null, entityId: id,
      metadata: { kind: row.kind, username: row.username, deviceId: row.device_id }
    });
    return { data: { released: true } };
  });
}
