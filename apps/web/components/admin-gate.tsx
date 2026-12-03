"use client";

import React, {useCallback, useEffect, useRef, useState} from "react";
import {api, ApiError} from "../lib/api";
import {GlassOtp} from "./glass-otp";
import {Sidebar, usePermissions} from "./sidebar";

type GateStatus = {hasPin: boolean; unlocked: boolean; lockedUntil: string | null; idleMinutes: number};

const IDLE_MS = 15 * 60 * 1000;
const TOUCH_MS = 60 * 1000;

function minutesLeft(until: string | null): number {
  if (!until) return 0;
  return Math.max(1, Math.ceil((new Date(until).getTime() - Date.now()) / 60000));
}

// Locks the whole settings area behind the manager's backup PIN. Server routes enforce the same gate,
// so this screen is only the door; hiding it never exposes data.
export function AdminGate({active, children}: {active: string; children: React.ReactNode}) {
  const {has, permissions} = usePermissions();
  const holder = has("system.backup.restore") || has("system.backup.export");
  const [status, setStatus] = useState<GateStatus | null>(null);
  const [pin, setPin] = useState("");
  const [firstPin, setFirstPin] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [waitUntil, setWaitUntil] = useState<string | null>(null);
  const lastActivity = useRef(Date.now());
  const lastTouch = useRef(0);

  const refresh = useCallback(async () => {
    try {
      const r = await api<{data: GateStatus}>("/api/admin-gate/status?t=" + Date.now());
      setStatus(r.data);
      setWaitUntil(r.data.lockedUntil);
      if (r.data.unlocked) { lastActivity.current = Date.now(); lastTouch.current = Date.now(); }
    } catch (e) {
      setError(e instanceof Error ? e.message : "تعذر قراءة حالة القفل");
    }
  }, []);

  useEffect(() => { if (holder) void refresh(); }, [holder, refresh]);

  const lockNow = useCallback(async () => {
    try { await api("/api/admin-gate/lock", {method: "POST"}); } catch { /* the cookie also expires on its own */ }
    setStatus(s => s ? {...s, unlocked: false} : s);
    setPin(""); setFirstPin(""); setError("");
  }, []);

  useEffect(() => {
    if (!holder || !status?.unlocked) return;
    const mark = () => { lastActivity.current = Date.now(); };
    const events: Array<keyof WindowEventMap> = ["pointerdown", "keydown", "scroll", "touchstart"];
    events.forEach(ev => window.addEventListener(ev, mark, {passive: true}));
    const onLocked = () => { setStatus(s => s ? {...s, unlocked: false} : s); };
    window.addEventListener("tezkar:admin-gate-locked", onLocked);
    const timer = window.setInterval(() => {
      const idle = Date.now() - lastActivity.current;
      if (idle >= IDLE_MS) { void lockNow(); return; }
      // Keep the server window alive while the person is still working.
      if (idle < TOUCH_MS * 2 && Date.now() - lastTouch.current >= TOUCH_MS) {
        lastTouch.current = Date.now();
        void api("/api/admin-gate/status?t=" + Date.now()).catch(() => undefined);
      }
    }, 15000);
    return () => {
      events.forEach(ev => window.removeEventListener(ev, mark));
      window.removeEventListener("tezkar:admin-gate-locked", onLocked);
      window.clearInterval(timer);
    };
  }, [holder, status?.unlocked, lockNow]);

  async function unlock(value: string) {
    setBusy(true); setError("");
    try {
      await api("/api/admin-gate/unlock", {method: "POST", body: JSON.stringify({pin: value})});
      lastActivity.current = Date.now(); lastTouch.current = Date.now();
      setPin("");
      await refresh();
    } catch (e) {
      setPin("");
      setError(e instanceof Error ? e.message : "تعذر فتح الصفحة");
      if (e instanceof ApiError && e.code === "ADMIN_GATE_WAIT") setWaitUntil(new Date(Date.now() + 15 * 60000).toISOString());
    } finally { setBusy(false); }
  }

  async function savePin(value: string) {
    setBusy(true); setError("");
    try {
      await api("/api/backup-system/pin", {method: "POST", body: JSON.stringify({pin: value})});
      setFirstPin(""); setPin("");
      await unlock(value);
    } catch (e) {
      setFirstPin(""); setPin("");
      setError(e instanceof Error ? e.message : "تعذر حفظ الرمز");
    } finally { setBusy(false); }
  }

  if (permissions === null) return <div className="app-shell"><Sidebar active={active} /><main className="main"><div className="empty">جارٍ التحميل...</div></main></div>;
  if (!holder || status?.unlocked) return <>{children}</>;

  const waiting = waitUntil && new Date(waitUntil).getTime() > Date.now();
  const setup = status ? !status.hasPin : false;
  return <div className="app-shell"><Sidebar active={active} /><main className="main">
    <section className="admin-gate-card" aria-live="polite">
      <div className="admin-gate-icon" aria-hidden="true">🔒</div>
      <h1 className="admin-gate-title">{setup ? "عيّن رمز الحماية" : "هذه المنطقة مقفولة"}</h1>
      <p className="admin-gate-sub">
        {!status ? "جارٍ التحقق..." : setup
          ? (firstPin ? "اكتب الرمز مرة ثانية للتأكيد" : "اختر رمزًا من 6 أرقام لحماية الإعدادات والنسخ الاحتياطي")
          : "اكتب رمز النسخ الاحتياطي لفتح الإعدادات. تقفل تلقائيًا بعد 15 دقيقة بدون نشاط."}
      </p>
      {status && !waiting && <div className="admin-gate-otp">
        <GlassOtp
          key={setup ? (firstPin ? "confirm" : "first") : "unlock"}
          value={pin}
          onChange={v => {
            setPin(v);
            if (v.length !== 6 || busy) return;
            if (!setup) { void unlock(v); return; }
            if (!firstPin) { setFirstPin(v); setPin(""); return; }
            if (v !== firstPin) { setFirstPin(""); setPin(""); setError("الرمزان غير متطابقين. ابدأ من جديد."); return; }
            void savePin(v);
          }}
          length={6}
          mask
          disabled={busy}
          error={Boolean(error)}
          autoFocus
        />
      </div>}
      {waiting && <div className="alert">محاولات خاطئة كثيرة. انتظر {minutesLeft(waitUntil)} دقيقة ثم حاول مرة أخرى.</div>}
      {error && !waiting && <div className="alert">{error}</div>}
    </section>
  </main></div>;
}
