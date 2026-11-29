import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pool } from "../../db/pool.js";
import { authenticateRequest } from "../auth/auth.middleware.js";
import { writeAudit } from "../audit/audit.service.js";
import { getMaintenanceState, invalidateMaintenanceCache, isMaintenanceAdmin } from "./maintenance.service.js";

const body = z.object({ enabled: z.boolean(), message: z.string().trim().max(300).optional() });

export async function maintenanceRoutes(app: FastifyInstance) {
  // Public: lets the login page and the maintenance screen show the state.
  app.get("/api/maintenance/status", async () => getMaintenanceState());

  app.put("/api/maintenance", { preHandler: [authenticateRequest] }, async (request, reply) => {
    const user = request.user!;
    if (!(await isMaintenanceAdmin(user))) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "وضع الصيانة لمدير النظام فقط" } });
    const input = body.parse(request.body);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO maintenance_mode(id,enabled,message,enabled_by,enabled_at,updated_at) VALUES (TRUE,$1,$2,$3,CASE WHEN $1 THEN now() END,now())
         ON CONFLICT (id) DO UPDATE SET enabled=EXCLUDED.enabled, message=EXCLUDED.message, enabled_by=EXCLUDED.enabled_by, enabled_at=EXCLUDED.enabled_at, updated_at=now()`,
        [input.enabled, input.message ?? null, user.userId]);
      await writeAudit(client, { actorUserId: user.userId, actorEmployeeId: user.employeeId, action: input.enabled ? "maintenance.enable" : "maintenance.disable", module: "maintenance", entityType: "maintenance_mode", requestId: request.id, ipAddress: request.ip, userAgent: request.headers["user-agent"] ?? null, metadata: { message: input.message ?? null } });
      await client.query("COMMIT");
    } catch (e) { await client.query("ROLLBACK").catch(() => undefined); throw e; } finally { client.release(); }
    invalidateMaintenanceCache();
    return getMaintenanceState();
  });
}
