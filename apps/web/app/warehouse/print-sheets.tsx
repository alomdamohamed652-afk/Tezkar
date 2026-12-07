"use client";

import type { ReactNode } from "react";
import { Code128Barcode, code128ModuleMm } from "../../components/code128-barcode";

export type StocktakeRow = {
  product_id: string;
  product_code: string;
  product_name: string;
  unit_name: string | null;
  barcode: string | null;
  quantity: number | string;
  minimum_stock: number | string | null;
  product_type: string | null;
};

const labelValue = (row: { code: string; barcode?: string | null }) => (String(row.barcode ?? "").trim() || row.code);
// The sheet is printed and counted by hand, so it uses Western digits like the rest of the printed documents.
const countFmt = new Intl.NumberFormat("en-US", { maximumFractionDigits: 3 });

/** A count sheet for one warehouse: every tracked product, its code under the name, the system balance and an empty
 *  column for the hand count. The quantity is printed so the counter can reconcile, not copy. */
export function StocktakeSheet({ warehouseName, rows, generatedAt }: { warehouseName: string; rows: StocktakeRow[]; generatedAt: string }) {
  return (
    <div className="print-sheet stocktake-sheet" dir="rtl">
      <style>{"@media print{@page{size:A4;margin:10mm}}"}</style>
      <header className="st-head">
        <div className="st-title">
          <h1>ورقة جرد المخزن</h1>
          <div className="st-sub">{warehouseName}</div>
        </div>
        <table className="st-meta">
          <tbody>
            <tr><th>تاريخ الطباعة</th><td>{generatedAt}</td></tr>
            <tr><th>عدد الأصناف</th><td>{rows.length}</td></tr>
          </tbody>
        </table>
      </header>
      <table className="st-table">
        <thead>
          <tr>
            <th style={{ width: "6%" }}>م</th>
            <th>الصنف</th>
            <th style={{ width: "12%" }}>الوحدة</th>
            <th style={{ width: "13%" }}>رصيد النظام</th>
            <th style={{ width: "15%" }}>العدد الفعلي</th>
            <th style={{ width: "12%" }}>الفرق</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={row.product_id}>
              <td>{index + 1}</td>
              <td className="st-name"><strong>{row.product_name}</strong><span className="st-code">{row.product_code}</span></td>
              <td>{row.unit_name ?? "—"}</td>
              <td>{countFmt.format(Number(row.quantity) || 0)}</td>
              <td className="st-blank" />
              <td className="st-blank" />
            </tr>
          ))}
          {!rows.length && <tr><td colSpan={6}>لا توجد أصناف في هذا المخزن.</td></tr>}
        </tbody>
      </table>
      <footer className="st-sign">
        <div>مسؤول المخزن: ______________________</div>
        <div>عضو لجنة الجرد: ______________________</div>
        <div>التاريخ: ____ / ____ / ________</div>
      </footer>
      <p className="st-note">عمود «رصيد النظام» هو الرصيد المسجل قبل الجرد، ويُكتب العدد الفعلي بخط اليد أثناء العدّ. أي فرق يُسجل بتسوية مخزنية بعد اعتماد اللجنة.</p>
    </div>
  );
}

/** An A4 sheet of Code 128 labels for the products of one warehouse. The printed value is the product barcode when it
 *  has one, otherwise its product code, so every item on the shelf can be scanned. */
export function BarcodeLabelSheet({ warehouseName, items }: { warehouseName: string; items: Array<{ id: string; code: string; name: string; barcode?: string | null }> }) {
  return (
    <div className="print-sheet label-sheet" dir="rtl">
      <style>{"@media print{@page{size:A4;margin:5mm}}"}</style>
      <div className="lb-head">{warehouseName} — باركودات الأصناف ({items.length})</div>
      <div className="lb-grid">
        {items.map((item) => {
          const value = labelValue(item);
          const moduleMm = code128ModuleMm(value, 54);
          return (
            <div className="lb-label" key={item.id}>
              <div className="lb-name">{item.name}</div>
              <Code128Barcode value={value} moduleMm={moduleMm} heightMm={11} />
              <div className="lb-code" dir="ltr">{value}</div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** On-screen preview of a sheet before printing: what you see here is what the printer gets. */
export function SheetPreview({ title, onPrint, onClose, children }: { title: string; onPrint: () => void; onClose: () => void; children: ReactNode }) {
  return (
    <div className="sheet-preview-overlay" role="dialog" aria-modal="true" aria-label={title}>
      <div className="sheet-preview-toolbar">
        <div className="sheet-preview-title">{title}</div>
        <div className="sheet-preview-actions">
          <button type="button" className="primary-button" onClick={onPrint}>طباعة</button>
          <button type="button" className="secondary-btn" onClick={onPrint}>تحميل PDF</button>
          <button type="button" className="secondary-btn" onClick={onClose}>إغلاق</button>
        </div>
      </div>
      <div className="sheet-preview-scroll"><div className="sheet-preview-paper">{children}</div></div>
    </div>
  );
}
