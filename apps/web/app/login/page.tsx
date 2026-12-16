"use client";

import { FormEvent, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";

import { API_BASE as API } from "../../lib/api-base";
import { notifyApiSessionChanged } from "../../lib/api";

function getDeviceId() {
  const key = "tezkar_device_id";
  let value = window.localStorage.getItem(key);
  if (!value) {
    value = typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `device-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    window.localStorage.setItem(key, value);
  }
  return value;
}

export default function LoginPage() {
  const router = useRouter();
  const [username,setUsername]=useState("");
  const [password,setPassword]=useState("");
  const [showPassword,setShowPassword]=useState(false);
  const [error,setError]=useState("");
  const [loading,setLoading]=useState(false);

  async function submit(e:FormEvent) {
    e.preventDefault();
    if(loading)return;
    setError("");
    setLoading(true);
    try {
      const res=await fetch(`${API}/api/auth/login`,{
        method:"POST",
        headers:{"content-type":"application/json","x-tezkar-device-id":getDeviceId()},
        credentials:"include",
        body:JSON.stringify({username:username.trim(),password})
      });
      const body=await res.json().catch(()=>null);
      if(!res.ok) throw new Error(body?.error?.message ?? "تعذر تسجيل الدخول");
      notifyApiSessionChanged("login");
      if(body?.newDevice) window.dispatchEvent(new CustomEvent("tezkar:mutation-success",{detail:{title:"تم التعرف على جهاز جديد",message:"تم حفظ هذا الجهاز في سجل أمان حسابك."}}));
      const requested = new URLSearchParams(window.location.search).get("next");
      const isCustomer = Array.isArray(body?.data?.roleCodes) && body.data.roleCodes.some((code: string) => String(code).toLowerCase() === "customer");
      const fallback = isCustomer ? "/customer" : "/";
      const safeNext = requested && requested.startsWith("/") && !requested.startsWith("//") && !requested.startsWith("/\\") ? requested : fallback;
      router.replace(body?.requiresSetup ? "/setup" : body?.data?.mustChangePassword ? "/account" : safeNext);
    } catch(err) {
      setError(err instanceof Error ? err.message : "تعذر تسجيل الدخول");
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="auth-page" dir="rtl">
      <div className="auth-shell">
        <section className="auth-showcase" aria-label="نظام تذكار">
          <div className="auth-showcase-top">
            <div className="auth-logo-mark"><img src="/tezkar-logo.png" alt="شعار تذكار" /></div>
            <div>
              <strong>تذكار</strong>
              <span>إدارة المصنع</span>
            </div>
          </div>

          <div className="auth-showcase-content">
            <span className="auth-kicker">نظام إدارة متكامل</span>
            <h2>كل عمليات المصنع<br/><em>في مكان واحد.</em></h2>
            <p>الإنتاج، الطلبات، المخزون، التسليمات والمالية — بمتابعة واضحة وسجل دقيق لكل حركة.</p>
            <div className="auth-feature-list">
              <div><b>01</b><span>متابعة الإنتاج والتكاليف</span></div>
              <div><b>02</b><span>حركة مخزون مرتبطة بالتكلفة</span></div>
              <div><b>03</b><span>مالية وتقارير لحظية</span></div>
            </div>
          </div>

          <div className="auth-showcase-footer">TEZKAR ERP <span>•</span> Factory Management</div>
        </section>

        <section className="auth-card" aria-labelledby="login-title">
          <div className="auth-mobile-brand">
            <div className="auth-logo-mark"><img src="/tezkar-logo.png" alt="شعار تذكار" /></div>
            <div><strong>تذكار</strong><span>إدارة المصنع</span></div>
          </div>

          <div className="auth-heading">
            <span className="auth-small-label">مرحباً بعودتك</span>
            <h1 id="login-title">تسجيل الدخول</h1>
            <p>سجّل دخولك للوصول إلى لوحة إدارة المصنع.</p>
          </div>

          <form className="auth-form" onSubmit={submit}>
            <label className="auth-field">
              <span>اسم المستخدم أو رقم الموبايل</span>
              <div className="auth-input-wrap">
                <span className="auth-input-icon" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="8" r="4"/><path d="M4 20c1.5-3.5 4.5-5 8-5s6.5 1.5 8 5"/></svg></span>
                <input
                  value={username}
                  onChange={e=>setUsername(e.target.value)}
                  autoComplete="username"
                  placeholder="اسم المستخدم أو رقم الموبايل المسجل"
                  autoFocus
                  required
                />
              </div>
            </label>

            <label className="auth-field">
              <span>كلمة المرور</span>
              <div className="auth-input-wrap">
                <span className="auth-input-icon" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="4" y="10" width="16" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg></span>
                <input
                  value={password}
                  onChange={e=>setPassword(e.target.value)}
                  type={showPassword ? "text" : "password"}
                  autoComplete="current-password"
                  placeholder="اكتب كلمة المرور"
                  required
                />
                <button
                  type="button"
                  className="auth-password-toggle"
                  onClick={()=>setShowPassword(v=>!v)}
                  aria-label={showPassword ? "إخفاء كلمة المرور" : "إظهار كلمة المرور"}
                >
                  {showPassword ? "إخفاء" : "إظهار"}
                </button>
              </div>
            </label>

            {error ? (
              <div className="auth-error" role="alert">
                <span className="auth-error-icon">!</span>
                <span>{error}</span>
              </div>
            ) : null}

            <button className="auth-submit" disabled={loading}>
              <span>{loading ? "جاري التحقق..." : "دخول إلى النظام"}</span>
              {!loading && <span className="auth-submit-arrow">←</span>}
            </button>
          </form>

          <div className="auth-links"><Link href="/forgot-password">نسيت كلمة المرور؟</Link><span>محتاج حساب جديد؟ <Link href="/register" style={{fontWeight:800}}>إنشاء حساب جديد</Link></span></div>

          <div className="auth-security">
            <span className="auth-lock">●</span>
            <span>اتصال آمن — بيانات حسابك لا تظهر في الصفحة</span>
          </div>

        </section>
      </div>
    </main>
  );
}
