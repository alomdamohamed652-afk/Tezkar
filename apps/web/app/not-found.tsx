import Link from "next/link";

export default function NotFound() {
  return (
    <main className="status-page">
      <div className="card status-card">
        <div className="status-icon" aria-hidden="true">⌕</div>
        <h1 className="status-title">الصفحة مش موجودة</h1>
        <p className="status-text">الرابط ده غلط أو الصفحة اتنقلت.</p>
        <div className="status-actions">
          <Link className="primary-button" href="/">الرئيسية</Link>
        </div>
      </div>
    </main>
  );
}
