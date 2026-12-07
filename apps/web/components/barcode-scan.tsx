"use client";

import { useRef, useState } from "react";

export type ScannableProduct = { id: string; code: string; name: string; barcode?: string | null };

/**
 * One field that takes a printed barcode (a USB/Bluetooth scanner types the code then Enter) or a hand-typed
 * product code, finds the product, and hands it back to the caller. It never posts anything by itself.
 */
export function BarcodeScanInput({ products, onScan, disabled, hint }: {
  products: ScannableProduct[];
  onScan: (product: ScannableProduct) => void;
  disabled?: boolean;
  hint?: string;
}) {
  const [value, setValue] = useState("");
  const [error, setError] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  function lookup(raw: string) {
    const needle = raw.trim().toLowerCase();
    if (!needle) return;
    const product = products.find((item) => String(item.barcode ?? "").trim().toLowerCase() === needle)
      ?? products.find((item) => item.code.trim().toLowerCase() === needle);
    if (!product) {
      setError(`مفيش صنف بالباركود أو الكود «${raw.trim()}»`);
      return;
    }
    setError("");
    setValue("");
    onScan(product);
    inputRef.current?.focus();
  }
  return (
    <div className="barcode-scan">
      <span className="field-caption">مسح باركود الصنف</span>
      <div className="barcode-scan-row">
        <input
          ref={inputRef}
          value={value}
          disabled={disabled}
          placeholder="امسح الباركود أو اكتب كود الصنف ثم Enter"
          onChange={(event) => { setValue(event.target.value); setError(""); }}
          onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); lookup(value); } }}
          autoComplete="off"
          aria-label="مسح باركود الصنف"
        />
        <button type="button" className="secondary-btn" disabled={disabled} onClick={() => lookup(value)}>تحديد الصنف</button>
      </div>
      {error ? <span className="form-hint barcode-scan-error">{error}</span> : hint ? <span className="form-hint">{hint}</span> : null}
    </div>
  );
}
