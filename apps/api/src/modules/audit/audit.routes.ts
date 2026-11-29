import type { FastifyInstance } from "fastify";
import { pool } from "../../db/pool.js";
import { authenticateRequest } from "../auth/auth.middleware.js";
import { requirePermission } from "../rbac/permission.guard.js";
import { previewAuditCleanup } from "./audit-retention.js";

export async function auditRoutes(app: FastifyInstance) {
  // Read-only: how many technical audit rows the weekly cleanup would remove. Never deletes.
  app.get("/api/audit/cleanup-preview", { preHandler: [authenticateRequest, requirePermission("audit.view")] }, async () => {
    return { data: await previewAuditCleanup(pool) };
  });
}
