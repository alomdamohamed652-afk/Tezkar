import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pool } from "../../db/pool.js";
import { authenticateRequest } from "../auth/auth.middleware.js";
import { requirePermission } from "../rbac/permission.guard.js";

// "دفتر التسويات": one read-only, append-only view over everything that settles a worker's account:
// cash/transfer payments, standalone earnings settlements and administrative settlements.
// Linked payment + earnings-settlement records are one event, represented by the payment.
// It only reads. Nothing here updates or deletes, and the underlying rows are never touched by retention jobs.
export const LEDGER_KINDS = ["PAYMENT", "EARNINGS_SETTLEMENT", "ADMIN_SETTLEMENT"] as const;
const query = z.object({
  employeeId: z.string().uuid().optional(),
  kind: z.enum(LEDGER_KINDS).optional(),
  from: z.string().date().optional(),
  to: z.string().date().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0)
});

const KIND_LABEL: Record<string, string> = { PAYMENT: "دفعة للعامل", EARNINGS_SETTLEMENT: "تسوية مستحقات", ADMIN_SETTLEMENT: "تسوية إدارية" };
const METHOD_LABEL: Record<string, string> = { CASH: "نقدي", VODAFONE_CASH: "فودافون كاش", INSTAPAY: "إنستاباي", BANK: "تحويل بنكي" };

const LEDGER_SQL = `
WITH l AS (
  SELECT 'PAYMENT'::text AS kind, p.id::text AS ref_id, p.code AS code, p.employee_id, p.paid_at AS at, p.gross_amount::numeric AS amount,
         'OUT'::text AS direction, p.method AS method, p.notes AS note, p.paid_by AS actor_id,
         p.amount::numeric AS cash_amount, p.advance_repayment_amount::numeric AS advance_amount,
         s.id::text AS settlement_id
    FROM worker_payments p LEFT JOIN employee_earnings_settlements s ON s.worker_payment_id=p.id
  UNION ALL
  SELECT 'EARNINGS_SETTLEMENT', s.id::text, 'SET-' || upper(substr(replace(s.id::text,'-',''),1,8)), s.employee_id, s.created_at, s.gross_amount::numeric,
         'OUT', NULL, s.notes, s.created_by, s.cash_paid_amount::numeric, s.advance_repayment_amount::numeric, s.id::text
    FROM employee_earnings_settlements s WHERE s.worker_payment_id IS NULL
  UNION ALL
  SELECT 'ADMIN_SETTLEMENT', a.id::text, a.code, a.employee_id, a.created_at, a.amount::numeric,
         CASE WHEN a.direction='CREDIT' THEN 'IN' ELSE 'OUT' END, NULL, a.reason, a.created_by, NULL, NULL, NULL::text
    FROM employee_administrative_settlements a
)
SELECT l.kind, l.ref_id, l.code, l.employee_id, e.code AS employee_code, e.full_name AS employee_name, l.at, l.amount, l.direction, l.method,
       l.note, l.actor_id, u.username AS actor_username, l.cash_amount, l.advance_amount, l.settlement_id, count(*) OVER () AS total
  FROM l JOIN employees e ON e.id=l.employee_id LEFT JOIN users u ON u.id=l.actor_id
 WHERE ($1::uuid IS NULL OR l.employee_id=$1) AND ($2::text IS NULL OR l.kind=$2)
   AND ($3::date IS NULL OR l.at >= $3::date) AND ($4::date IS NULL OR l.at < ($4::date + 1))
 ORDER BY l.at DESC, l.ref_id DESC LIMIT $5 OFFSET $6`;

export async function settlementsLedgerRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/settlements-ledger", { preHandler: [authenticateRequest, requirePermission("worker_payments.view")] }, async request => {
    const q = query.parse(request.query);
    const r = await pool.query(LEDGER_SQL, [q.employeeId ?? null, q.kind ?? null, q.from ?? null, q.to ?? null, q.limit, q.offset]);
    const rows = r.rows.map(x => ({
      settlementId: x.settlement_id, settlementCode: x.settlement_id ? "SET-" + x.settlement_id.replaceAll("-", "").slice(0, 8).toUpperCase() : null,
      kind: x.kind, kindLabel: KIND_LABEL[x.kind], id: x.ref_id, code: x.code,
      employee: { id: x.employee_id, code: x.employee_code, name: x.employee_name },
      at: x.at, amount: Number(x.amount), direction: x.direction,
      method: x.method, methodLabel: x.method ? (METHOD_LABEL[x.method] ?? x.method) : null,
      cashAmount: x.cash_amount === null ? null : Number(x.cash_amount), advanceAmount: x.advance_amount === null ? null : Number(x.advance_amount),
      note: x.note, by: x.actor_username
    }));
    return { data: rows, total: r.rows[0] ? Number(r.rows[0].total) : 0 };
  });
}
