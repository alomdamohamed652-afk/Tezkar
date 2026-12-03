// Sequential "pay all" for payroll. Pure logic: the caller injects fetchItems and payItem.
// Safety rules: settled rows are skipped, one run at a time, deterministic idempotency keys.

const EPS = 0.0001;

export async function payloadKey(parts) {
  const text = parts.map((p) => String(p ?? "")).join("|");
  const bytes = new globalThis.TextEncoder().encode(text);
  const hash = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
  const h = Array.from(hash.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
  // Shape as a v4-style UUID so the API's uuid check accepts it.
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function classifyItems(items, periodStatus) {
  const toPay = [];
  const skipped = [];
  for (const it of items) {
    const ps = periodStatus ?? it.period_status;
    const approved = it.approval_status ? it.approval_status === "APPROVED" : ps === "APPROVED" || ps === "CLOSED";
    if (!approved) {
      skipped.push({ id: it.id, name: it.employee_name, reason: "لم يُجهّز راتبه بعد" });
      continue;
    }
    const remaining = Math.round(Number(it.remaining_amount) * 100) / 100;
    if (!(remaining > EPS)) {
      const net = Number(it.net_amount);
      skipped.push({ id: it.id, name: it.employee_name, reason: net <= EPS ? "الصافي صفر أو أقل" : "مصروف بالكامل" });
    } else toPay.push({ id: it.id, name: it.employee_name, amount: remaining });
  }
  return { toPay, skipped };
}

let running = false;

export function isBulkPayRunning() {
  return running;
}

/**
 * opts: { paymentDate, paymentMethod, settlementSource, custodyEmployeeId, reference, notes }
 * fetchItems(): Promise<items[]>  (fresh server state, so settled rows are skipped on retry)
 * payItem(itemId, body): Promise<{ replayed?: boolean }>
 */
export async function runBulkPay({ fetchItems, payItem, opts }) {
  if (running) return { busy: true, paid: [], skipped: [], failed: [] };
  running = true;
  try {
    const items = await fetchItems();
    const { toPay, skipped } = classifyItems(items);
    const paid = [];
    const failed = [];
    const fromCustody = opts.paymentMethod === "CASH" && opts.settlementSource === "CURRENT_CUSTODY";
    for (const row of toPay) {
      const key = await payloadKey(["payroll-bulk", row.id, row.amount.toFixed(2), opts.paymentDate, opts.paymentMethod, opts.settlementSource, fromCustody ? opts.custodyEmployeeId : ""]);
      try {
        const res = await payItem(row.id, {
          idempotencyKey: key,
          amount: row.amount,
          paymentDate: opts.paymentDate,
          paymentMethod: opts.paymentMethod,
          reference: opts.reference || null,
          notes: opts.notes || null,
          fromCustody,
          custodyEmployeeId: fromCustody ? opts.custodyEmployeeId : null,
          settlementSource: opts.paymentMethod === "CASH" ? opts.settlementSource : "CURRENT_CUSTODY",
        });
        if (res && res.replayed) skipped.push({ id: row.id, name: row.name, reason: "تم صرفه سابقًا (نفس العملية)" });
        else paid.push({ id: row.id, name: row.name, amount: row.amount });
      } catch (e) {
        failed.push({ id: row.id, name: row.name, amount: row.amount, reason: e instanceof Error ? e.message : "فشل غير معروف" });
      }
    }
    return { busy: false, paid, skipped, failed };
  } finally {
    running = false;
  }
}
