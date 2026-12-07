"use client";

import { useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../../lib/api";
import { formatMoney } from "../../lib/format";
import { ReceiptDocument, printReceipt, type ReceiptVariant } from "./receipt-document";
import { stageTotals } from "../../lib/stage-totals.mjs";

export function whatsappNumber(raw: string | null | undefined): string | null {
  let digits = String(raw ?? "").replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  else if (digits.startsWith("0") && digits.length === 11) digits = "20" + digits.slice(1);
  return digits.length >= 10 && digits.length <= 15 ? digits : null;
}

export type SettlementReceipt = {
  payment: { id: string; code: string; method: string; paidAt: string; notes: string | null; amount: number; grossAmount?: number; advanceAmount?: number };
  employee: { id: string; code: string; name: string; phone?: string | null };
  orders: Array<{
    orderId: string | null;
    orderCode: string | null;
    orderName: string | null;
    total: number;
    borneAmount: number;
    lines: Array<{
      productionId: string;
      productionCode: string;
      workDate: string;
      quantity: number | null;
      stageSequence: number | null;
      stageName: string | null;
      amount: number;
      borneAmount: number;
    }>;
  }>;
  allocatedTotal: number;
  orderBorneTotal: number;
  generalAmount: number;
  unallocatedAmount: number;
};

export function SettlementReceiptDialog({ receipt, methodLabel, onClose }: { receipt: SettlementReceipt; methodLabel?: string; onClose: () => void }) {
  const [variant, setVariant] = useState<ReceiptVariant>("a4");
  const [sharing, setSharing] = useState(false);
  const [shareError, setShareError] = useState("");
  const phone = whatsappNumber(receipt.employee.phone);
  function print(next: ReceiptVariant) {
    setVariant(next);
    // Let React render the chosen layout into the print root before the browser print dialog opens.
    setTimeout(() => printReceipt(next), 50);
  }
  async function sendWhatsapp() {
    if (!phone) return;
    setSharing(true);
    setShareError("");
    const tab = window.open("", "_blank");
    try {
      const r = await api<{ data: { token: string } }>("/api/worker-payments/" + encodeURIComponent(receipt.payment.id) + "/settlement-receipt/share", { method: "POST" });
      const link = window.location.origin + "/r/" + r.data.token;
      const text = `فاتورة تسوية ${receipt.payment.code} للعامل ${receipt.employee.name}\nإجمالي: ${formatMoney(receipt.payment.amount)} ج.م\nرابط الفاتورة: ${link}`;
      const url = "https://wa.me/" + phone + "?text=" + encodeURIComponent(text);
      if (tab) tab.location.href = url; else window.location.href = url;
    } catch (e) {
      tab?.close();
      setShareError(e instanceof Error ? e.message : "تعذر إنشاء رابط الفاتورة");
    } finally {
      setSharing(false);
    }
  }
  return (<>
    {typeof document !== "undefined" && createPortal(<div className="receipt-print-root"><ReceiptDocument receipt={receipt} variant={variant} methodLabel={methodLabel} /></div>, document.body)}
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="فاتورة التسوية" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()} style={{ padding: 18 }}>
        <h2 style={{ marginTop: 0 }}>فاتورة تسوية {receipt.payment.code}</h2>
        <div className="detail-grid" style={{ margin: "12px 0" }}>
          <div><b>العامل</b><span>{receipt.employee.name} · {receipt.employee.code}</span></div>
          <div><b>إجمالي المستحق</b><span>{formatMoney(receipt.payment.grossAmount ?? receipt.payment.amount)} ج.م</span></div>
          {(receipt.payment.advanceAmount ?? 0) > 0 && <div><b>خصم سلفة</b><span>{formatMoney(receipt.payment.advanceAmount ?? 0)} ج.م</span></div>}
          <div><b>المدفوع فعليًا</b><span>{formatMoney(receipt.payment.amount)} ج.م</span></div>
          <div><b>طريقة الصرف / التاريخ</b><span>{methodLabel || receipt.payment.method} · {new Date(receipt.payment.paidAt).toLocaleDateString("ar-EG")}</span></div>
        </div>
        <div style={{ margin: "0 0 12px", padding: "10px 14px", border: "1px solid var(--border)", borderRadius: 10, background: "var(--surface-2)", fontSize: 14 }}>
          <strong>إجمالي التسوية {formatMoney(receipt.payment.amount)} ج.م</strong>
          {" = "}موزّع على الإنتاج {formatMoney(receipt.allocatedTotal)} ج.م
          {receipt.orderBorneTotal > 0.009 ? ` + فرق زيادة محمّل على الطلبيات ${formatMoney(receipt.orderBorneTotal)} ج.م` : ""}
          {receipt.unallocatedAmount > 0.009 ? ` + غير موزع (حساب عام) ${formatMoney(receipt.unallocatedAmount)} ج.م` : ""}
        </div>
        {receipt.orders.length === 0 && (
          <div className="empty">لم تُوزّع هذه التسوية على سجلات إنتاج. المبلغ كله مسجل على حساب العامل العام.</div>
        )}
        {receipt.orders.map((order) => (
          <section key={order.orderId ?? "none"} className="card" style={{ marginBottom: 12 }}>
            <div className="card-header">
              <h3 className="card-title">{order.orderCode ? `${order.orderCode} — ${order.orderName ?? ""}` : "إنتاج غير مرتبط بطلبية"}</h3>
              <strong>إجمالي الطلبية في هذه التسوية: {formatMoney(order.total + order.borneAmount)} ج.م{order.borneAmount > 0.009 ? ` (منها ${formatMoney(order.borneAmount)} فرق زيادة)` : ""}</strong>
            </div>
            <div className="table-wrap">
              <table>
                <thead><tr><th>كود الإنتاج</th><th>التاريخ</th><th>المرحلة</th><th>الكمية</th><th>المبلغ في هذه التسوية</th></tr></thead>
                <tbody>
                  {order.lines.map((line) => (
                    <tr key={line.productionId}>
                      <td className="mono">{line.productionCode}</td>
                      <td>{line.workDate}</td>
                      <td>{line.stageName ? `${line.stageSequence ?? ""}${line.stageSequence ? ". " : ""}${line.stageName}` : "—"}</td>
                      <td>{line.quantity ?? "—"}</td>
                      <td className="money">{formatMoney(line.amount)}</td>
                    </tr>
                  ))}
                  {order.borneAmount > 0.009 && <tr><th colSpan={4}>إجمالي الإنتاج الموزّع</th><th className="money">{formatMoney(order.total)}</th></tr>}
                  {order.borneAmount > 0.009 && <tr><th colSpan={4}>فرق زيادة التسوية (موزّع على مراحل الطلبية)</th><th className="money">{formatMoney(order.borneAmount)}</th></tr>}
                  <tr><th colSpan={4}>إجمالي الطلبية{order.borneAmount > 0.009 ? " شامل الفرق" : ""}</th><th className="money">{formatMoney(order.total + order.borneAmount)}</th></tr>
                </tbody>
              </table>
            </div>
          </section>
        ))}
        {receipt.orders.length > 0 && (
          <section className="card" style={{ marginBottom: 12 }}>
            <div className="card-header"><h3 className="card-title">إجمالي كل مرحلة</h3></div>
            {receipt.orders.map((order) => (
              <div key={"st-" + (order.orderId ?? "none")} className="table-wrap">
                <table>
                  <thead><tr><th>{order.orderCode ? `${order.orderCode} — ${order.orderName ?? ""}` : "إنتاج غير مرتبط بطلبية"}</th><th>الموزّع على المرحلة</th>{order.borneAmount > 0.009 && <th>فرق زيادة التسوية</th>}<th>الإجمالي</th></tr></thead>
                  <tbody>
                    {stageTotals(order.lines).map((st) => <tr key={st.key}><td>{st.label}</td><td className="money">{formatMoney(st.total)}</td>{order.borneAmount > 0.009 && <td className="money">{st.borne > 0.009 ? formatMoney(st.borne) : "—"}</td>}<td className="money">{formatMoney(st.total + st.borne)}</td></tr>)}
                    <tr><th colSpan={order.borneAmount > 0.009 ? 3 : 2}>إجمالي الطلبية</th><th className="money">{formatMoney(order.total + order.borneAmount)}</th></tr>
                  </tbody>
                </table>
              </div>
            ))}
          </section>
        )}
        {receipt.orderBorneTotal > 0.009 && (
          <p><strong>فرق زيادة التسوية المحمّل على الطلبيات: {formatMoney(receipt.orderBorneTotal)} ج.م</strong> (موزّع على الطلبيات ومراحلها أعلاه، ونفس التوزيع مسجل في المصروفات)</p>
        )}
        {receipt.unallocatedAmount > 0.009 && (
          <p className="form-hint">مبلغ غير موزع على إنتاج (حساب عام): {formatMoney(receipt.unallocatedAmount)} ج.م</p>
        )}
        <p><strong>إجمالي ما وُزّع على الإنتاج: {formatMoney(receipt.allocatedTotal)} ج.م</strong></p>
        {shareError && <div className="alert error">{shareError}</div>}
        <div className="modal-actions" style={{ padding: 0, gap: 8, flexWrap: "wrap" }}>
          <button type="button" className="primary-button" onClick={() => print("a4")}>فاتورة رسمية (طباعة / PDF)</button>
          <button type="button" className="secondary-btn" onClick={() => print("thermal")}>إيصال طابعة صغيرة</button>
          {phone
            ? <button type="button" className="secondary-btn" disabled={sharing} onClick={() => void sendWhatsapp()}>{sharing ? "جارٍ التجهيز..." : "إرسال الرابط على واتساب"}</button>
            : <span className="form-hint">لا يوجد رقم هاتف مسجل للعامل لإرسال الفاتورة على واتساب.</span>}
          <button type="button" className="secondary-btn" onClick={onClose}>إغلاق</button>
        </div>
      </div>
    </div>
  </>);
}
