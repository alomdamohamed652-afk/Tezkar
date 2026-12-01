"use client";

// Last-resort screen when the root layout itself fails. It must not depend on the app styles.
export default function GlobalError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <html lang="ar" dir="rtl">
      <body style={{ margin: 0, minHeight: "100vh", display: "grid", placeItems: "center", background: "#0b1426", color: "#e8eefc", fontFamily: "Tahoma, Arial, sans-serif" }}>
        <div role="alert" style={{ textAlign: "center", padding: 24, maxWidth: 420 }}>
          <div style={{ fontSize: 40 }} aria-hidden="true">⚠</div>
          <h1 style={{ fontSize: 22, margin: "8px 0" }}>النظام مش قادر يفتح حاليًا</h1>
          <p style={{ opacity: 0.8, lineHeight: 1.8 }}>حاول تاني بعد لحظات. بياناتك محفوظة ومفيش حاجة اتأثرت.</p>
          <button type="button" onClick={() => reset()} style={{ marginTop: 12, padding: "10px 22px", borderRadius: 10, border: 0, background: "#3b82f6", color: "#fff", fontSize: 16, cursor: "pointer" }}>إعادة المحاولة</button>
        </div>
      </body>
    </html>
  );
}
