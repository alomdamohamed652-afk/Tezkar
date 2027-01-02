import { pool } from "../../db/pool.js";
import { notifyUser } from "./push.service.js";

/**
 * Turns business events into notifications.
 *
 * Every function here is fire-and-forget: an event that fails to notify must never fail the
 * action that produced it, so each call is wrapped and only logged. The audience of each
 * type comes from notification_types, so the routing lives in one place (the registry) and
 * not spread across the modules.
 */
type EventInput = { title: string; message: string; entityType?: string | null; entityId?: string | null; link?: string | null };

const ROLE_TOKENS: Record<string, string[]> = {
  GM: ["general_manager"],
  PRODUCTION_MANAGER: ["production_manager"],
  ACCOUNTANT: ["accountant"],
  WAREHOUSE: ["warehouse_manager", "warehouse_staff"],
  ADMIN: ["admin", "manager"]
};

async function usersForToken(token: string): Promise<string[]> {
  if (ROLE_TOKENS[token]) {
    const rows = await pool.query(
      `SELECT DISTINCT u.id FROM users u
         JOIN user_roles ur ON ur.user_id = u.id
         JOIN roles r ON r.id = ur.role_id
        WHERE r.code = ANY($1::text[]) AND u.is_active = TRUE`,
      [ROLE_TOKENS[token]]
    );
    return rows.rows.map((row: { id: string }) => row.id);
  }
  if (token === "DELIVERIES") return usersWithPermission("deliveries.view");
  // «ALL» reaches every active account. Only the types that carry it use it (the admin
  // broadcast resolves its own audience, and adhkar is for everyone).
  if (token === "ALL") {
    const rows = await pool.query("SELECT id FROM users WHERE is_active=TRUE");
    return rows.rows.map((row: { id: string }) => row.id);
  }
  if (token === "APPROVER") return [];
  return [];
}

async function usersWithPermission(code: string): Promise<string[]> {
  const rows = await pool.query(
    `SELECT DISTINCT u.id FROM users u
       JOIN user_roles ur ON ur.user_id = u.id
       JOIN role_permissions rp ON rp.role_id = ur.role_id
       JOIN permissions p ON p.id = rp.permission_id
      WHERE p.code = $1 AND u.is_active = TRUE`,
    [code]
  );
  return rows.rows.map((row: { id: string }) => row.id);
}

async function userForEmployee(employeeId: string | null): Promise<string | null> {
  if (!employeeId) return null;
  const rows = await pool.query("SELECT id FROM users WHERE employee_id=$1 AND is_active=TRUE ORDER BY created_at LIMIT 1", [employeeId]);
  return (rows.rows[0]?.id as string | undefined) ?? null;
}

/** Everyone the registry says should hear about this type. */
export async function notifyType(type: string, input: EventInput, extraUserIds: string[] = []) {
  try {
    const meta = await pool.query("SELECT audiences FROM notification_types WHERE code=$1", [type]);
    if (!meta.rowCount) {
      console.warn("[notify] unknown type " + type);
      return { notified: 0 };
    }
    const audiences: string[] = meta.rows[0].audiences ?? [];
    const recipients = new Set<string>(extraUserIds.filter(Boolean));
    for (const token of audiences) {
      for (const userId of await usersForToken(token)) recipients.add(userId);
    }
    let notified = 0;
    for (const userId of recipients) {
      const result = await notifyUser(userId, { type, ...input });
      if (result.created) notified += 1;
    }
    return { notified };
  } catch (error) {
    console.error("[notify] failed for " + type + ": " + (error as Error).message);
    return { notified: 0 };
  }
}

/** The worker's own account, when the event is about him. */
export async function notifyWorker(employeeId: string | null, type: string, input: EventInput, extraUserIds: string[] = []) {
  const userId = await userForEmployee(employeeId);
  return notifyType(type, input, userId ? [userId, ...extraUserIds] : extraUserIds);
}

export async function notifyProductionRecorded(entry: { id: string; employee_id: string; quantity: number | string; stage_id?: string | null; order_id?: string | null }) {
  return notifyWorker(entry.employee_id, "production.recorded", {
    title: "اتسجل لك إنتاج",
    message: `اتسجل لك ${Number(entry.quantity)} في سجل الإنتاج، ومستني المراجعة.`,
    entityType: "production", entityId: entry.id, link: "/my-production"
  });
}

export async function notifyProductionApproved(entry: { id: string; employee_id: string; quantity: number | string }) {
  return notifyWorker(entry.employee_id, "production.approved", {
    title: "إنتاجك اتعتمد",
    message: `اتعمد ${Number(entry.quantity)} ليك، وظهر في مستحقاتك.`,
    entityType: "production", entityId: entry.id, link: "/my-production"
  });
}

export async function notifyProductionRejected(entry: { id: string; employee_id: string; rejection_reason?: string | null }) {
  return notifyWorker(entry.employee_id, "production.rejected", {
    title: "سجل إنتاجك اترفض",
    message: entry.rejection_reason ? `السبب: ${entry.rejection_reason}` : "راجع سجل الإنتاج بتاعك.",
    entityType: "production", entityId: entry.id, link: "/my-production"
  });
}

export async function notifySampleCreated(sample: { id: string; code: string; customer_name?: string | null; quantity: number | string }) {
  return notifyType("sample.created", {
    title: "عينة جديدة",
    message: `${sample.code} — ${sample.customer_name ?? "عميل"} — كمية ${Number(sample.quantity)}.`,
    entityType: "sample", entityId: sample.id, link: "/samples"
  });
}

export async function notifySampleCredited(line: { sample_id: string; employee_id: string | null; amount: number }) {
  if (!line.employee_id) return { notified: 0 };
  return notifyWorker(line.employee_id, "sample.credited", {
    title: "اتعتمد لك سطر عينة",
    message: `اتضاف ${line.amount} لمستحقاتك من عينة.`,
    entityType: "sample", entityId: line.sample_id, link: "/samples"
  });
}
