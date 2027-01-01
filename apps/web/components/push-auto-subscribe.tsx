"use client";
import { useEffect, useState } from "react";
import { api } from "../lib/api";

/**
 * Push is on from the first day, so the browser is asked for permission every time the
 * system opens until a subscription is actually registered. Once the browser has refused,
 * it will not show the question again: the in-app banner stays on every visit until the
 * subscription exists, and explains how to allow it from the browser settings. The switch in
 * the notifications preferences is the only way to turn push off on purpose.
 */
const OFF_KEY = "tezkar.pushOff";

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

export function PushAutoSubscribe() {
  const [blocked, setBlocked] = useState<null | "denied" | "keys" | "failed">(null);
  const [busy, setBusy] = useState(false);

  async function attempt() {
    if (typeof window === "undefined") return;
    if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) return;
    if (window.localStorage.getItem(OFF_KEY) === "1") return;
    setBusy(true);
    try {
      const registration = await navigator.serviceWorker.register("/sw.js");
      const existing = await registration.pushManager.getSubscription();
      if (existing) { setBlocked(null); return; }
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

  if (!blocked) return null;
  const text = blocked === "denied"
    ? "إشعارات المتصفح مرفوضة على الجهاز ده. فعّلها من إعدادات الموقع في المتصفح (الإشعارات → السماح) وبعدها اضغط «حاول تاني»."
    : blocked === "keys"
      ? "السيرفر لسه مظبطش مفاتيح VAPID، فالإشعارات بتتسجل في المركز بس. أول ما المفاتيح تتظبط هيتفعّل تلقائيًا."
      : "تعذر تفعيل الإشعارات على الجهاز ده. جرّب تاني، ولو استمرت المشكلة فعّلها من إعدادات المتصفح.";
  return <div role="status" style={{position:"fixed",insetInline:0,bottom:0,zIndex:60,background:"#7f1d1d",color:"#fff",padding:"10px 16px",display:"flex",gap:12,alignItems:"center",justifyContent:"center",flexWrap:"wrap",fontSize:13,boxShadow:"0 -6px 18px rgba(0,0,0,.18)"}}>
   <span>{text}</span>
   {blocked !== "keys" && <button type="button" className="secondary-btn" disabled={busy} onClick={() => void attempt()}>{busy ? "جارٍ المحاولة..." : "حاول تاني"}</button>}
  </div>;
}
