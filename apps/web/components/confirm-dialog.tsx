"use client";

import { useEffect, useState } from "react";

type ConfirmRequest = {
  message: string;
  confirmLabel: string;
  danger: boolean;
  resolve: (ok: boolean) => void;
};

let listener: ((req: ConfirmRequest) => void) | null = null;

/**
 * The unified confirmation dialog for destructive or financial actions.
 * Replaces window.confirm with the app's own styling. Do not add new
 * confirmations with this — it only unifies the ones that already exist.
 */
export function confirmAction(message: string, opts?: { confirmLabel?: string; danger?: boolean }): Promise<boolean> {
  if (typeof window === "undefined" || !listener) return Promise.resolve(false);
  return new Promise((resolve) => {
    listener!({ message, confirmLabel: opts?.confirmLabel ?? "تأكيد", danger: opts?.danger ?? true, resolve });
  });
}

export function ConfirmHost() {
  const [req, setReq] = useState<ConfirmRequest | null>(null);

  useEffect(() => {
    listener = (r) => setReq(r);
    return () => { listener = null; };
  }, []);

  useEffect(() => {
    if (!req) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [req]);

  function close(ok: boolean) {
    req?.resolve(ok);
    setReq(null);
  }

  if (!req) return null;
  return (
    <div className="modal-backdrop" style={{ zIndex: 5000 }} onClick={() => close(false)} role="presentation">
      <div className="card" role="alertdialog" aria-modal="true" aria-label="تأكيد العملية" onClick={(e) => e.stopPropagation()} style={{ width: "min(440px,94vw)" }}>
        <div className="card-header"><div><h2 className="card-title">تأكيد العملية</h2></div></div>
        <p style={{ margin: "4px 18px 0", lineHeight: 1.9, whiteSpace: "pre-line", color: "var(--ink,#172033)" }}>{req.message}</p>
        <div className="form-actions">
          <button type="button" className={req.danger ? "danger-button" : "primary-button"} autoFocus onClick={() => close(true)}>{req.confirmLabel}</button>
          <button type="button" className="secondary-btn" onClick={() => close(false)}>إلغاء</button>
        </div>
      </div>
    </div>
  );
}
