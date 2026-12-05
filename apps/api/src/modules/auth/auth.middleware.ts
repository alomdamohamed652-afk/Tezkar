import { isReadOnlyReviewer, readOnlyRequestAllowed } from "./read-only-policy.js";
import type { FastifyReply, FastifyRequest } from "fastify";
import { pool, getPoolStats } from "../../db/pool.js";
import type { SessionUser } from "./auth.types.js";
import { getSessionUser } from "./session.service.js";
import { getMaintenanceState, isMaintenanceAdmin } from "../maintenance/maintenance.service.js";

declare module "fastify" {
  interface FastifyRequest {
    user: SessionUser | null;
  }
}

export async function authenticateRequest(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const token = request.cookies.tezkar_session;

  if (!token) {
    reply.code(401).send({
      error: { code: "UNAUTHENTICATED", message: "يجب تسجيل الدخول أولاً" }
    });
    return;
  }

  const client = await pool.connect().catch(error => {
    request.log.error(
      { err: error, dbPool: getPoolStats() },
      "Database pool connection acquisition failed during authentication"
    );
    throw error;
  });
  try {
    const routePath = request.url.split("?")[0] ?? request.url;
    const isDataTransferInspection = routePath.startsWith("/api/admin/data-transfer/");
    request.user = await getSessionUser(client, token, { touchLastSeen: !isDataTransferInspection });
  } finally {
    client.release();
  }

  if (!request.user) {
    reply.code(401).send({
      error: { code: "SESSION_INVALID", message: "جلسة الدخول غير صالحة أو منتهية" }
    });
    return;
  }

  if (isReadOnlyReviewer(request.user.roleCodes) && !readOnlyRequestAllowed(request.method,request.url)) {
    reply.code(403).send({error:{code:"READ_ONLY_ACCOUNT",message:"هذا الحساب للقراءة فقط؛ لا يمكن حفظ أو تغيير أي بيانات."}});
    return;
  }

  if (request.user.mustChangePassword) {
    const allowed = new Set([
      "POST /api/account/change-password",
      "GET /api/account/profile",
      "GET /api/auth/me",
      "GET /api/auth/sessions",
      "POST /api/auth/logout",
      "POST /api/auth/logout-all"
    ]);
    const path = request.url.split("?")[0];
    if (!allowed.has(`${request.method} ${path}`)) {
      reply.code(403).send({
        error: { code: "PASSWORD_CHANGE_REQUIRED", message: "يجب تغيير كلمة المرور المؤقتة قبل استخدام النظام" }
      });
      return;
    }
  }

  const maintenance = await getMaintenanceState();
  if (maintenance.enabled && !(await isMaintenanceAdmin(request.user))) {
    const path = request.url.split("?")[0];
    const allowed = new Set(["GET /api/auth/me", "POST /api/auth/logout"]);
    if (!allowed.has(`${request.method} ${path}`)) {
      reply.code(503).send({ error: { code: "MAINTENANCE", message: maintenance.message || "النظام في وضع الصيانة حاليًا. حاول مرة أخرى بعد قليل." } });
      return;
    }
  }
}
