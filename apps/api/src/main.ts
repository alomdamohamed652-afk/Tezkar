import Fastify from "fastify";
import type { SessionUser } from "./modules/auth/auth.types.js";
import { pool, getPoolStats } from "./db/pool.js";
import { maintenanceRoutes } from "./modules/maintenance/maintenance.routes.js";
import { writeAudit } from "./modules/audit/audit.service.js";
import { auditRoutes } from "./modules/audit/audit.routes.js";
import { previewAuditCleanup, runAuditCleanup } from "./modules/audit/audit-retention.js";
import cors from "@fastify/cors";
import cookie from "@fastify/cookie";
import { env } from "./config.js";
import { securityRoutes } from "./modules/security/security.routes.js";
import { securityOnRequest } from "./modules/security/security.service.js";
import { healthRoutes } from "./modules/health/health.routes.js";
import { recordServerError } from "./modules/health/admin-health.service.js";
import { employeeRoutes } from "./modules/employees/employees.routes.js";
import { authRoutes } from "./modules/auth/auth.routes.js";
import { registrationRoutes } from "./modules/auth/registration.routes.js";
import { passwordResetRoutes } from "./modules/auth/password-reset.routes.js";
import { emailOtpRoutes } from "./modules/auth/email-otp.routes.js";
import { accountRoutes } from "./modules/auth/account.routes.js";
import { payoutAccountRoutes } from "./modules/auth/payout-accounts.routes.js";
import { masterDataRoutes } from "./modules/master-data/master-data.routes.js";
import { userRoutes } from "./modules/users/users.routes.js";
import { operationsMasterRoutes } from "./modules/operations-master/operations-master.routes.js";
import { productionRoutes } from "./modules/production/production.routes.js";
import { machineProductionCancellationRoutes } from "./modules/production/machine-production.routes.js";
import { laserDesignRoutes } from "./modules/production/laser-design.routes.js";
import { laserMachineOperationsRoutes } from "./modules/production/laser-machine-operations.routes.js";
import { laserScrapReasonRoutes } from "./modules/production/laser-scrap-reasons.routes.js";
import { productionScrapRoutes } from "./modules/production/production-scrap.routes.js";
import { paymentsRoutes } from "./modules/payments/payments.routes.js";
import { settlementsLedgerRoutes } from "./modules/payments/settlements-ledger.routes.js";
import { historicalProductionSettlementRoutes } from "./modules/payments/historical-production-settlements.routes.js";
import { earningsRoutes } from "./modules/earnings/earnings.routes.js";
import { warehouseRoutes } from "./modules/warehouse/warehouse.routes.js";
import { stockCountRoutes } from "./modules/warehouse/stock-count.routes.js";
import { shiftWithdrawalRoutes } from "./modules/warehouse/shift-withdrawals.routes.js";
import { advanceRoutes } from "./modules/advances/advances.routes.js";
import { advanceDuesRepaymentRoutes } from "./modules/advances/dues-repayment.routes.js";
import { dashboardRoutes } from "./modules/dashboard/dashboard.routes.js";
import { cartonDeliveryRoutes } from "./modules/warehouse/cartons-deliveries.routes.js";
import { reportsRoutes } from "./modules/reports/reports.routes.js";
import { orderRoutes } from "./modules/orders/orders.routes.js";
import { custodyRoutes } from "./modules/custody/custody.routes.js";
import { receiptRoutes } from "./modules/warehouse/receipts.routes.js";
import { stockReturnRoutes } from "./modules/warehouse/returns.routes.js";
import { codingRoutes } from "./modules/coding/coding.routes.js";
import { reverseCodingRoutes } from "./modules/reverse-coding/reverse-coding.routes.js";
import { accountingRoutes } from "./modules/accounting/accounting.routes.js";
import { taskRoutes } from "./modules/tasks/tasks.routes.js";
import { taskMediaRoutes } from "./modules/tasks/task-media.routes.js";
import { taskProgressRoutes } from "./modules/tasks/task-progress.routes.js";
import { customerPortalRoutes } from "./modules/customer-portal/customer-portal.routes.js";
import { sampleRoutes } from "./modules/samples/samples.routes.js";
import { payrollRoutes } from "./modules/payroll/payroll.routes.js";
import { globalSearchRoutes } from "./modules/search/global-search.routes.js";
import { notificationRoutes } from "./modules/notifications/notifications.routes.js";
import { pushRoutes } from "./modules/notifications/push.routes.js";
import { adhkarRoutes } from "./modules/notifications/adhkar.routes.js";
import { systemResetRoutes } from "./modules/system-reset/system-reset.routes.js";
import { attendanceRoutes } from "./modules/attendance/attendance.routes.js";
import { selfServiceRoutes } from "./modules/self-service/self-service.routes.js";
import { runMaturedWorkerPaymentDifferenceJob } from "./modules/payments/worker-payment-differences.service.js";
import { accountHealthRoutes } from "./modules/account-health/account-health.routes.js";
import { administrativeSettlementRoutes } from "./modules/account-health/administrative-settlement.routes.js";
import { productionBonusRuleRoutes } from "./modules/production/bonus-rules.routes.js";
import { backupRoutes } from "./modules/backup/backup.routes.js";
import { adminGateRoutes } from "./modules/backup/admin-gate.routes.js";
import { backupSystemRoutes, startBackupScheduler } from "./modules/backup/backup-system.routes.js";
import { dataTransferRoutes } from "./modules/data-transfer/data-transfer.routes.js";

// Behind Railway the socket peer is a private proxy address. Trusting private ranges makes
// request.ip the first public address in X-Forwarded-For. TRUSTED_PROXIES (comma list of CIDRs) overrides it.
const trustedProxies = (process.env.TRUSTED_PROXIES ?? "").split(",").map(x => x.trim()).filter(Boolean);
const app = Fastify({
  trustProxy: trustedProxies.length ? trustedProxies : ["loopback", "linklocal", "uniquelocal", "100.64.0.0/10"],
  logger: {
    level: "info",
    redact: { paths: ["req.headers.x-backup-password"], censor: "[REDACTED]" }
  }
});

await app.register(cors, {
  origin: env.WEB_ORIGIN,
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]
});
await app.register(cookie, { secret: env.SESSION_SECRET });


app.addHook("onResponse", async (request, reply) => {
  const route = request.routeOptions.url ?? request.url.split("?")[0] ?? request.url;
  // These inspection GETs must never create audit_log writes.
  if (route.startsWith("/api/admin/data-transfer/")) return;
  // Login/logout write their own auth audit rows; the generic row would be a duplicate.
  if (route === "/api/auth/login" || route === "/api/auth/logout") return;
  // Backup endpoints write their own domain-specific audit records; avoid a duplicate generic entry.
  if (route.startsWith("/api/system-backups/")) return;
  const isRead = ["GET", "HEAD", "OPTIONS"].includes(request.method);
  const sensitiveRead = request.method === "GET" && (route.startsWith("/api/admin/security") || route === "/api/account/profile" || route === "/api/auth/sessions");
  if (isRead && (!sensitiveRead || reply.statusCode >= 400)) return;
  const actor = (request as typeof request & { user?: SessionUser | null }).user ?? null;
  const moduleName = route.split("/").filter(Boolean)[1] ?? "api";
  const client = await pool.connect().catch(error => {
    app.log.error(
      { err: error, route, method: request.method, dbPool: getPoolStats() },
      "Unable to acquire database pool connection for audit"
    );
    return null;
  });
  if (!client) {
    return;
  }
  try {
    await writeAudit(client, {
      actorUserId: actor?.userId ?? null,
      actorEmployeeId: actor?.employeeId ?? null,
      action: request.method.toLowerCase() + " " + route,
      module: moduleName,
      entityType: "api_request",
      requestId: request.id,
      ipAddress: request.ip,
      userAgent: request.headers["user-agent"] ?? null,
      metadata: { statusCode: reply.statusCode, failed: reply.statusCode >= 400 }
    });
  } catch (error) {
    app.log.error({ err: error, route, method: request.method }, "Failed to write mutation audit log");
  } finally {
    client.release();
  }
});

app.setErrorHandler((error, request, reply) => {
  const statusCode = typeof error === "object" && error !== null && "statusCode" in error
    ? (error as { statusCode?: unknown }).statusCode
    : undefined;

  if (typeof statusCode === "number" && statusCode < 500) {
    const code = typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code)
      : "REQUEST_ERROR";
    const message = error instanceof Error ? error.message : "حدث خطأ في الطلب";
    return reply.code(statusCode).send({ error: { code, message } });
  }

  recordServerError({
    route: request.routeOptions?.url ?? request.url ?? "unknown",
    method: request.method ?? "unknown",
    name: error instanceof Error ? error.name : "Error"
  });
  app.log.error(error);
  return reply.code(500).send({
    error: { code: "INTERNAL_ERROR", message: "حدث خطأ داخلي غير متوقع" }
  });
});

await app.register(backupRoutes);
await app.register(adminGateRoutes);
await app.register(backupSystemRoutes);
startBackupScheduler();
await app.register(maintenanceRoutes);
await app.register(accountHealthRoutes);
await app.register(administrativeSettlementRoutes);
await app.register(productionBonusRuleRoutes);
await app.register(dataTransferRoutes);
app.addHook("onRequest", securityOnRequest);
await app.register(healthRoutes);
await app.register(securityRoutes);
await app.register(authRoutes);
await app.register(registrationRoutes);
await app.register(passwordResetRoutes);
await app.register(emailOtpRoutes);
await app.register(accountRoutes);
await app.register(payoutAccountRoutes);
await app.register(employeeRoutes);
await app.register(attendanceRoutes);
await app.register(selfServiceRoutes);
await app.register(masterDataRoutes);
await app.register(userRoutes);
await app.register(operationsMasterRoutes);
await app.register(productionRoutes);
await app.register(machineProductionCancellationRoutes);
await app.register(laserDesignRoutes);
await app.register(laserMachineOperationsRoutes);
await app.register(laserScrapReasonRoutes);
await app.register(productionScrapRoutes);
await app.register(paymentsRoutes);
await app.register(settlementsLedgerRoutes);
await app.register(historicalProductionSettlementRoutes);
await app.register(earningsRoutes);
await app.register(warehouseRoutes);
await app.register(stockCountRoutes);
await app.register(auditRoutes);
  await app.register(shiftWithdrawalRoutes);
await app.register(advanceRoutes);
await app.register(advanceDuesRepaymentRoutes);
await app.register(dashboardRoutes);
await app.register(cartonDeliveryRoutes);
await app.register(reportsRoutes);
await app.register(orderRoutes);
await app.register(custodyRoutes);
await app.register(receiptRoutes);
await app.register(stockReturnRoutes);
await app.register(codingRoutes);
await app.register(reverseCodingRoutes);
await app.register(accountingRoutes);
await app.register(taskRoutes);
await app.register(taskMediaRoutes);
await app.register(taskProgressRoutes);
await app.register(customerPortalRoutes);
await app.register(sampleRoutes);
await app.register(payrollRoutes);
await app.register(globalSearchRoutes);
await app.register(notificationRoutes);
await app.register(pushRoutes);
await app.register(adhkarRoutes);
await app.register(systemResetRoutes);

await app.listen({ host: "0.0.0.0", port: env.API_PORT });

// A small daily sweep moves only matured, fully reconciled worker settlement
// differences. The PostgreSQL advisory lock prevents duplicate work across replicas.
const workerDifferenceSweep = async () => {
  try {
    const transferred = await runMaturedWorkerPaymentDifferenceJob();
    if (transferred > 0) app.log.info({ transferred }, "Processed matured worker settlement differences");
  } catch (error) {
    app.log.error({ err: error }, "Failed to process matured worker settlement differences");
  }
};
const workerDifferenceSweepTimer = setInterval(() => { void workerDifferenceSweep();

// Weekly audit retention. OFF by default: set AUDIT_CLEANUP_ENABLED=true to delete. Otherwise it only logs what it would remove.
const auditCleanupJob = async () => {
  try {
    if (process.env.AUDIT_CLEANUP_ENABLED === "true") {
      const removed = await runAuditCleanup(pool);
      app.log.info({ removed }, "Audit cleanup removed technical rows");
    } else {
      app.log.info({ preview: await previewAuditCleanup(pool) }, "Audit cleanup is disabled (dry run only)");
    }
  } catch (error) {
    app.log.error({ err: error }, "Audit cleanup failed");
  }
};
const auditCleanupTimer = setInterval(() => { void auditCleanupJob(); }, 7 * 24 * 60 * 60 * 1000);
// The daily operations report lands at 21:00 Cairo, and on Monday it also carries the week.
// A Postgres advisory lock keeps one replica from sending it twice.
const dailyReportJob = async () => {
  try {
    const locked = await pool.query("SELECT pg_try_advisory_lock(hashtextextended('daily-report',0)) AS ok");
    if (!locked.rows[0]?.ok) return;
    try {
      const { runDailyReport, runWeeklyReport, cairoDate } = await import("./modules/notifications/daily-report.service.js");
      const daily = await runDailyReport();
      app.log.info({ notified: daily.notified }, "Daily report sent");
      const weekday = new Intl.DateTimeFormat("en-US", { timeZone: "Africa/Cairo", weekday: "short" }).format(new Date());
      if (weekday === "Mon") {
        const weekly = await runWeeklyReport(cairoDate(-1));
        app.log.info({ notified: weekly.notified }, "Weekly summary sent");
      }
    } finally {
      await pool.query("SELECT pg_advisory_unlock(hashtextextended('daily-report',0))");
    }
  } catch (error) {
    app.log.error({ err: error }, "Daily report failed");
  }
};
// Fire once a day at 21:00 Cairo time, whatever the server's own timezone is.
const msUntilNextReport = () => {
  const now = new Date();
  const cairoNow = new Date(now.toLocaleString("en-US", { timeZone: "Africa/Cairo" }));
  const target = new Date(cairoNow);
  target.setHours(21, 0, 0, 0);
  if (target.getTime() <= cairoNow.getTime()) target.setDate(target.getDate() + 1);
  return target.getTime() - cairoNow.getTime();
};
// Adhkar: the service decides whether it is due (enabled, inside the Cairo window, interval
// passed), so the timer only has to look every ten minutes. The advisory lock keeps a second
// replica from sending the same dhikr twice.
const adhkarJob = async () => {
  try {
    const locked = await pool.query("SELECT pg_try_advisory_lock(hashtextextended('adhkar',0)) AS ok");
    if (!locked.rows[0]?.ok) return;
    try {
      const { runAdhkar } = await import("./modules/notifications/adhkar.service.js");
      const result = await runAdhkar();
      if (result.sent) app.log.info({ index: result.index, notified: result.notified }, "Adhkar sent");
    } finally {
      await pool.query("SELECT pg_advisory_unlock(hashtextextended('adhkar',0))");
    }
  } catch (error) {
    app.log.error({ err: error }, "Adhkar job failed");
  }
};
const adhkarTimer = setInterval(() => { void adhkarJob(); }, 10 * 60 * 1000);
adhkarTimer.unref();
setTimeout(() => { void adhkarJob(); }, 60 * 1000).unref();

const dailyReportTimer = setTimeout(() => {
  void dailyReportJob();
  setInterval(() => { void dailyReportJob(); }, 24 * 60 * 60 * 1000).unref();
}, msUntilNextReport());
dailyReportTimer.unref();

auditCleanupTimer.unref(); }, 24 * 60 * 60 * 1000);
workerDifferenceSweepTimer.unref();
void workerDifferenceSweep();
