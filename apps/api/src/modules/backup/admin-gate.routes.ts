import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { pool } from "../../db/pool.js";
import { env } from "../../config.js";
import { AppError } from "../../http/errors.js";
import { authenticateRequest } from "../auth/auth.middleware.js";
import { requireAnyPermission } from "../rbac/permission.guard.js";
import { hasPermission } from "../rbac/rbac.service.js";
import { writeAudit } from "../audit/audit.service.js";
import { checkPinOnly } from "./backup-pin.service.js";
import { GATE_COOKIE, GATE_IDLE_MS, clearGateFailures, gateIsOpen, gateLockedUntil, recordGateFailure, signGate } from "./admin-gate.service.js";

function setGateCookie(reply: FastifyReply, userId: string): number {
  const { value, expiresAt } = signGate(userId);
  reply.setCookie(GATE_COOKIE, value, {
    httpOnly: true,
    secure: env.NODE_ENV === "production" || env.SESSION_COOKIE_SAMESITE === "none",
    sameSite: env.SESSION_COOKIE_SAMESITE,
    path: "/",
    maxAge: Math.floor(GATE_IDLE_MS / 1000)
  });
  return expiresAt;
}

// Use after authenticateRequest. Every gated request that passes extends the idle window.
// Only accounts that can hold the backup PIN (backup export or restore permission) are gated; others can never unlock it.
async function canHoldPin(userId: string): Promise<boolean> {
  const client = await pool.connect();
  try {
    return (await hasPermission(client, userId, "system.backup.restore", "all")) || (await hasPermission(client, userId, "system.backup.export", "all"));
  } finally { client.release(); }
}

export async function requireAdminGate(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const userId = request.user!.userId;
  if (!(await canHoldPin(userId))) return;
  if (!gateIsOpen(request.cookies[GATE_COOKIE], userId)) {
    throw new AppError("ADMIN_GATE_LOCKED", "هذه الصفحة مقفولة. اكتب رمز النسخ الاحتياطي لفتحها.", 423);
  }
  setGateCookie(reply, userId);
}

export async function adminGateRoutes(app: FastifyInstance): Promise<void> {
  const pre = [authenticateRequest, requireAnyPermission(["system.backup.restore", "all"], ["system.backup.export", "all"])];

  app.get("/api/admin-gate/status", { preHandler: pre }, async (request, reply) => {
    const userId = request.user!.userId;
    const has = await pool.query("SELECT 1 FROM backup_pins WHERE user_id=$1", [userId]);
    const open = gateIsOpen(request.cookies[GATE_COOKIE], userId);
    if (open) setGateCookie(reply, userId);
    const lockedUntil = gateLockedUntil(userId);
    return { data: { hasPin: Boolean(has.rowCount), unlocked: open, lockedUntil: lockedUntil ? new Date(lockedUntil).toISOString() : null, idleMinutes: GATE_IDLE_MS / 60000 } };
  });

  app.post("/api/admin-gate/unlock", { preHandler: pre }, async (request, reply) => {
    const userId = request.user!.userId;
    const body = z.object({ pin: z.string().max(32) }).safeParse(request.body);
    if (!body.success) throw new AppError("VALIDATION_ERROR", "اكتب الرمز", 422);
    const locked = gateLockedUntil(userId);
    if (locked) throw new AppError("ADMIN_GATE_WAIT", "محاولات خاطئة كثيرة. انتظر قبل المحاولة مرة أخرى.", 429);
    const result = await checkPinOnly(pool, userId, body.data.pin);
    if (!result.ok) {
      if (result.code === "NO_PIN" || result.code === "LOCKED") throw new AppError("ADMIN_GATE_" + result.code, result.message, result.code === "LOCKED" ? 423 : 409);
      const state = recordGateFailure(userId);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await writeAudit(client, { actorUserId: userId, actorEmployeeId: request.user!.employeeId, action: state.locked ? "admin_gate_locked" : "admin_gate_failed", module: "system", entityType: "admin_gate", ipAddress: request.ip, userAgent: request.headers["user-agent"] ?? null, metadata: { remaining: state.remaining } });
        await client.query("COMMIT");
      } catch { await client.query("ROLLBACK").catch(() => undefined); } finally { client.release(); }
      if (state.locked) throw new AppError("ADMIN_GATE_WAIT", "محاولات خاطئة كثيرة. انتظر 15 دقيقة قبل المحاولة مرة أخرى.", 429);
      throw new AppError("ADMIN_GATE_BAD_PIN", "الرمز غير صحيح. متبقي " + state.remaining + " محاولات.", 403);
    }
    clearGateFailures(userId);
    const expiresAt = setGateCookie(reply, userId);
    return { data: { unlocked: true, expiresAt: new Date(expiresAt).toISOString() } };
  });

  app.post("/api/admin-gate/lock", { preHandler: pre }, async (_request, reply) => {
    reply.clearCookie(GATE_COOKIE, { path: "/" });
    return { data: { unlocked: false } };
  });
}
