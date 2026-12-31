import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pool, withTransaction } from "../../db/pool.js";
import { AppError } from "../../http/errors.js";
import { authenticateRequest } from "../auth/auth.middleware.js";
import { pushStatus } from "./push.service.js";

export async function pushRoutes(app: FastifyInstance) {
  // The browser needs the public key to subscribe; when it is not configured the answer
  // says so plainly instead of returning an empty string the browser would fail on.
  app.get("/api/push/status", { preHandler: [authenticateRequest] }, async () => ({ data: pushStatus() }));

  app.post("/api/push/subscribe", { preHandler: [authenticateRequest] }, async (request, reply) => {
    const parsed = z.object({
      endpoint: z.string().url().max(2000),
      keys: z.object({ p256dh: z.string().min(10).max(400), auth: z.string().min(4).max(200) })
    }).safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "بيانات الاشتراك غير صحيحة", 422);
    const row = await withTransaction(async client => {
      const saved = await client.query(
        `INSERT INTO push_subscriptions(user_id, endpoint, p256dh, auth, user_agent, last_seen_at)
         VALUES($1,$2,$3,$4,$5,now())
         ON CONFLICT (endpoint) DO UPDATE
           SET user_id=EXCLUDED.user_id, p256dh=EXCLUDED.p256dh, auth=EXCLUDED.auth,
               user_agent=EXCLUDED.user_agent, last_seen_at=now(), revoked_at=NULL
         RETURNING id, created_at`,
        [request.user!.userId, parsed.data.endpoint, parsed.data.keys.p256dh, parsed.data.keys.auth, request.headers["user-agent"] ?? null]
      );
      return saved.rows[0];
    });
    return reply.code(201).send({ data: row });
  });

  app.post("/api/push/unsubscribe", { preHandler: [authenticateRequest] }, async request => {
    const parsed = z.object({ endpoint: z.string().url().max(2000) }).safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "بيانات الاشتراك غير صحيحة", 422);
    const result = await pool.query(
      "UPDATE push_subscriptions SET revoked_at=now() WHERE endpoint=$1 AND user_id=$2 AND revoked_at IS NULL",
      [parsed.data.endpoint, request.user!.userId]
    );
    return { data: { revoked: result.rowCount ?? 0 } };
  });

  app.get("/api/push/subscriptions", { preHandler: [authenticateRequest] }, async request => {
    const result = await pool.query(
      `SELECT id, user_agent, created_at, last_seen_at
         FROM push_subscriptions WHERE user_id=$1 AND revoked_at IS NULL ORDER BY created_at DESC`,
      [request.user!.userId]
    );
    return { data: result.rows };
  });
}
