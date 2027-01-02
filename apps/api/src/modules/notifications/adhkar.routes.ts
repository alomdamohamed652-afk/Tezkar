import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { AppError } from "../../http/errors.js";
import { authenticateRequest } from "../auth/auth.middleware.js";
import { requirePermission } from "../rbac/permission.guard.js";
import { getAdhkarSettings, listAdhkar, runAdhkar, saveAdhkarSettings } from "./adhkar.service.js";

export async function adhkarRoutes(app: FastifyInstance) {
  // The web keeps this answer in the browser cache and rotates the card from it, so a normal
  // page open costs nothing after the first time.
  app.get("/api/adhkar", { preHandler: [authenticateRequest] }, async () => {
    const [items, settings] = await Promise.all([listAdhkar(), getAdhkarSettings()]);
    return { data: { items, settings } };
  });

  app.put("/api/adhkar/settings", { preHandler: [authenticateRequest, requirePermission("notifications.broadcast")] }, async (request) => {
    const parsed = z.object({
      enabled: z.boolean().optional(),
      intervalHours: z.number().int().min(1).max(12).optional(),
      windowStartHour: z.number().int().min(0).max(23).optional(),
      windowEndHour: z.number().int().min(1).max(24).optional()
    }).safeParse(request.body);
    if (!parsed.success) throw new AppError("VALIDATION_ERROR", "إعدادات الأذكار غير صحيحة", 422);
    const current = await getAdhkarSettings();
    const start = parsed.data.windowStartHour ?? current.windowStartHour;
    const end = parsed.data.windowEndHour ?? current.windowEndHour;
    if (start >= end) throw new AppError("INVALID_WINDOW", "بداية الفترة لازم تكون قبل نهايتها", 422);
    const saved = await saveAdhkarSettings(parsed.data, request.user!.userId);
    return { data: saved };
  });

  // A forced send for a live check: it ignores the window and the interval on purpose.
  app.post("/api/adhkar/send-now", { preHandler: [authenticateRequest, requirePermission("notifications.broadcast")] }, async (_request, reply) => {
    const result = await runAdhkar({ force: true });
    if (!result.sent) throw new AppError("ADHKAR_NOT_SENT", result.reason === "empty" ? "قايمة الأذكار فاضية" : "تعذر إرسال الذكر", 422);
    return reply.code(201).send({ data: result });
  });
}
