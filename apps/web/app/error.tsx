"use client";

import { useEffect } from "react";

// Shown when a page crashes while rendering. No technical details are shown to the user.
export default function RouteError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    if (process.env.NODE_ENV !== "production") console.error(error);
  }, [error]);
  return (
    <main className="status-page" role="alert">
      <div className="card status-card">
        <div className="status-icon" aria-hidden="true">⚠</div>
        <h1 className="status-title">حصلت مشكلة في الصفحة</h1>
        <p className="status-text">مفيش بيانات اتأثرت. جرّب تحمّل الصفحة تاني، ولو المشكلة فضلت ارجع للرئيسية وبلّغ الإدارة.</p>
        {error.digest ? <p className="status-code" dir="ltr">كود: {error.digest}</p> : null}
        <div className="status-actions">
          <button type="button" className="primary-button" onClick={() => reset()}>إعادة المحاولة</button>
          <a className="secondary-btn" href="/">الرئيسية</a>
        </div>
      </div>
    </main>
  );
}
