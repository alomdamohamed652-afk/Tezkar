"use client";
import { useEffect, useState } from "react";
import { api } from "../lib/api";

/**
 * Push is on from the first day: the browser is asked for permission the first time the
 * system opens, and the subscription is registered silently afterwards.
 *
 * When something stops it, a small dismissible card appears instead of a permanent bar. The
 * card stays away for a while after it is closed, and a browser that already refused the
 * notifications is not asked again on every visit — that decision belongs to the browser
 * settings, so the card only reminds rarely.
 */
const OFF_KEY = "tezkar.pushOff";
const SNOOZE_KEY = "tezkar.pushCardSnooze";
const HOUR = 60 * 60 * 1000;
const SNOOZE_DEFAULT = 5 * HOUR;
const SNOOZE_DENIED = 24 * HOUR;

type Blocked = null | "denied" | "keys" | "failed";

function keyToBytes(base64: string) {
  const padded = (base64 + "=".repeat((4 - (base64.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/");
  const raw = window.atob(padded);
  const bytes = new Uint8Array(raw.length);
  for (let index = 0; index < raw.length; index += 1) bytes[index] = raw.charCodeAt(index);
  return bytes;
}

async function publicKey() {
  const status = await api<{ data: { configured: boolean; publicKey: string | null } }>("/api/push/status").catch(() => null);
  return process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY || status?.data.publicKey || "";
}

function snoozedUntil(): number {
  try {
    const raw = Number(window.localStorage.getItem(SNOOZE_KEY) ?? 0);
    return Number.isFinite(raw) ? raw : 0;
  } catch {
    return 0;
  }
}

export function PushAutoSubscribe() {
  const [blocked, setBlocked] = useState<Blocked>(null);
  const [busy, setBusy] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [visible, setVisible] = useState(false);

  async function attempt() {
    if (typeof window === "undefined") return;
    if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) return;
    if (window.localStorage.getItem(OFF_KEY) === "1") return;
    setBusy(true);
    try {
      const registration = await navigator.serviceWorker.register("/sw.js");
      const existing = await registration.pushManager.getSubscription();
      if (existing) { setBlocked(null); return; }
      // A browser that already refused will not show the question again, so there is nothing
      // to ask for here: the card explains the browser-settings route instead.
      if (Notification.permission === "denied") { setBlocked("denied"); return; }
      if (Notification.permission === "default") {
        const permission = await Notification.requestPermission();
        if (permission !== "granted") { setBlocked(permission === "denied" ? "denied" : null); return; }
      }
      const key = await publicKey();
      if (!key) { setBlocked("keys"); return; }
      const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyToBytes(key) });
      const json = subscription.toJSON() as { endpoint: string; keys: { p256dh: string; auth: string } };
      const saved = await api("/api/push/subscribe", { method: "POST", body: JSON.stringify({ endpoint: json.endpoint, keys: json.keys }) }).catch(() => null);
      setBlocked(saved ? null : "failed");
    } catch {
      setBlocked("failed");
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => { void attempt(); }, []);

  // The card is a short visit, not a permanent fixture: it slides in a moment after the page
  // opens, and stays hidden while the snooze is running.
  useEffect(() => {
    if (!blocked || hidden) return;
    if (Date.now() < snoozedUntil()) return;
    const timer = setTimeout(() => setVisible(true), 2500);
    return () => clearTimeout(timer);
  }, [blocked, hidden]);

  function dismiss() {
    setVisible(false);
    setHidden(true);
    try {
      const window_ = blocked === "denied" ? SNOOZE_DENIED : SNOOZE_DEFAULT;
      window.localStorage.setItem(SNOOZE_KEY, String(Date.now() + window_));
    } catch {
      /* private mode: the card simply comes back next visit */
    }
  }

  if (!blocked || hidden || !visible) return null;

  const text = blocked === "denied"
    ? "إشعارات المتصفح مرفوضة على الجهاز ده. لو حبيت تفعّلها: إعدادات الموقع في المتصفح → الإشعارات → السماح."
    : blocked === "keys"
      ? "الإشعارات بتتسجل في المركز بس، والـpush هيتفعّل تلقائيًا أول ما المفاتيح تتظبط على السيرفر."
      : "تعذر تفعيل إشعارات المتصفح على الجهاز ده.";

  return (
    <aside className="push-card" role="status" aria-live="polite">
      <div className="push-card-head">
        <strong className="push-card-title">إشعارات المتصفح</strong>
        <button type="button" className="push-card-x" aria-label="إغلاق" onClick={dismiss}>×</button>
      </div>
      <p className="push-card-text">{text}</p>
      {blocked !== "denied" && blocked !== "keys" && (
        <div className="push-card-actions">
          <button type="button" className="secondary-btn" disabled={busy} onClick={() => void attempt()}>{busy ? "جارٍ المحاولة..." : "حاول تاني"}</button>
          <button type="button" className="push-card-later" onClick={dismiss}>بعدين</button>
        </div>
      )}
    </aside>
  );
}
