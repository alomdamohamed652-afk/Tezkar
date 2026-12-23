"use client";

import { useCallback, useEffect, useState } from "react";
import { api } from "../lib/api";
import { formatRating, ratingStars } from "../lib/task-media.mjs";
import { usePermissions } from "./session-provider";

export type ProgressTask = {
  id: string;
  code: string;
  title: string;
  status: string;
  priority: string;
  due_date: string | null;
  completed_at: string | null;
  late_by_days: number | null;
  on_time: boolean | null;
};

export type RatingRow = {
  id: string;
  score: number;
  note: string | null;
  created_at: string;
  rated_by_name: string;
  rated_by_username: string;
};

export type ProgressStats = {
  employee_id: string;
  employee_code: string;
  full_name: string;
  department_name: string | null;
  assigned: number;
  completed: number;
  in_progress: number;
  waiting: number;
  blocked: number;
  on_time: number;
  completed_late: number;
  overdue_open: number;
  late: number;
  rating: number | null;
  rating_note: string | null;
  rating_at: string | null;
  rated_by_name: string | null;
  rated_by_username: string | null;
};

export type ProgressDetail = ProgressStats & {
  rating_history: RatingRow[];
  late_tasks: ProgressTask[];
  completed_late_tasks: ProgressTask[];
  in_progress_tasks: ProgressTask[];
  recent_completed: ProgressTask[];
};

const statusLabels: Record<string, string> = {
  OPEN: "جديدة",
  IN_PROGRESS: "جاري التنفيذ",
  BLOCKED: "متوقفة",
  COMPLETED: "مكتملة",
  CANCELLED: "ملغاة"
};

function Stars({ rating }: { rating: number | null }) {
  const filled = ratingStars(rating);
  return <span className="tk-stars" aria-label={"التقييم " + formatRating(rating) + " من 5"}>
    {"★".repeat(filled)}<span className="tk-stars-empty">{"★".repeat(5 - filled)}</span>
  </span>;
}

function when(value: string | null) {
  return value ? new Date(value).toLocaleString("ar-EG") : "";
}

export function TaskStatsCard({ stats, subtitle }: { stats: ProgressDetail | ProgressStats; subtitle?: string }) {
  return <article className="card tk-stats-card">
    <div className="tk-stats-head">
      <div>
        <h2 className="card-title">{stats.full_name}</h2>
        <div className="form-hint">
          {stats.employee_code}
          {stats.department_name ? " · " + stats.department_name : ""}
          {subtitle ? " · " + subtitle : ""}
        </div>
      </div>
      <div className="tk-rating">
        {stats.rating === null
          ? <span className="tk-rating-empty">لا يوجد تقييم بعد</span>
          : <>
            <span className="tk-rating-value">{formatRating(stats.rating)}</span>
            <Stars rating={stats.rating} />
            <span className="form-hint">
              {stats.rated_by_name ? "قيّمها " + stats.rated_by_name : ""}
              {stats.rating_at ? " · " + when(stats.rating_at) : ""}
            </span>
          </>}
      </div>
    </div>
    {stats.rating_note && <p className="tk-rating-note">ملاحظة التقييم: {stats.rating_note}</p>}
    <div className="tk-stats-grid">
      <div><span className="stat-label">مهام مسندة</span><strong>{stats.assigned}</strong></div>
      <div><span className="stat-label">مكتملة</span><strong className="tk-ok">{stats.completed}</strong></div>
      <div><span className="stat-label">جاري التنفيذ</span><strong>{stats.in_progress}</strong></div>
      <div><span className="stat-label">لم تبدأ</span><strong>{stats.waiting}</strong></div>
      <div><span className="stat-label">متأخرة</span><strong className={stats.late ? "tk-late" : ""}>{stats.late}</strong></div>
      <div><span className="stat-label">مكتملة في موعدها</span><strong className="tk-ok">{stats.on_time}</strong></div>
    </div>
    <p className="form-hint tk-rating-hint">
      هذه الأرقام محسوبة من المهام: التأخير يُحسب على تاريخ استحقاق المهمة نفسه، لا على تاريخ تسجيلها.
      التقييم يضعه المسؤول ولا يُحسب من هذه الأرقام، ولا علاقة له بالمرتبات.
    </p>
  </article>;
}

function RatingForm({ employeeId, employeeName, onRated }: {
  employeeId: string;
  employeeName: string;
  onRated: () => void;
}) {
  const [score, setScore] = useState("5");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit() {
    setBusy(true);
    setError("");
    try {
      await api("/api/tasks/ratings", {
        method: "POST",
        body: JSON.stringify({ employeeId, score: Number(score), note: note.trim() || null })
      });
      setNote("");
      onRated();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "تعذر حفظ التقييم");
    } finally {
      setBusy(false);
    }
  }

  return <section className="card tk-rate-card">
    <div className="card-header"><h3 className="card-title">تقييم {employeeName}</h3></div>
    <div className="tk-rate-form">
      <label>التقييم
        <select value={score} onChange={event => setScore(event.target.value)}>
          {[5, 4, 3, 2, 1].map(value => <option key={value} value={value}>{value} من 5</option>)}
        </select>
      </label>
      <label>ملاحظة (اختياري)
        <textarea rows={2} maxLength={500} value={note} onChange={event => setNote(event.target.value)} placeholder="سبب التقييم، نقاط القوة، ما يحتاج تحسينًا..." />
      </label>
      <button type="button" className="primary-button" disabled={busy} onClick={() => void submit()}>
        {busy ? "جارٍ الحفظ..." : "حفظ التقييم"}
      </button>
      {error && <div className="alert error">{error}</div>}
      <p className="form-hint">كل تقييم يُحفظ باسم من كتبه ووقته، ويظهر آخر تقييم للشخص في صفحة تقدمه.</p>
    </div>
  </section>;
}

export function TaskProgressDetailView({ employeeId, heading }: { employeeId: string | null; heading?: string }) {
  const { has, session } = usePermissions();
  const [data, setData] = useState<ProgressDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);

  const reload = useCallback(() => setReloadKey(key => key + 1), []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    const path = employeeId ? "/api/tasks/progress/employee/" + employeeId : "/api/tasks/progress/me";
    api<{ data: ProgressDetail }>(path)
      .then(result => {
        if (!cancelled) setData(result.data);
      })
      .catch(cause => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : "تعذر تحميل تقدم المهام");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [employeeId, reloadKey]);

  if (loading) return <div className="empty">جارٍ تحميل تقدم المهام...</div>;
  if (error) return <div className="alert error">{error}</div>;
  if (!data) return null;

  const isSelf = !employeeId || (session?.employeeId ? session.employeeId === data.employee_id : false);
  const canRate = has("tasks.rating.give") && !isSelf;

  const list = (rows: ProgressTask[], empty: string, showLate: boolean) => rows.length
    ? <ul className="tk-task-list">
      {rows.map(row => <li key={row.id}>
        <div>
          <strong>{row.title}</strong>
          <span className="form-hint">{row.code} · {statusLabels[row.status] ?? row.status}{row.due_date ? " · الاستحقاق " + row.due_date : ""}</span>
        </div>
        {showLate && row.late_by_days !== null && <span className="tk-late-badge">متأخرة {row.late_by_days} يوم</span>}
      </li>)}
    </ul>
    : <div className="empty">{empty}</div>;

  return <div className="tk-detail">
    <TaskStatsCard stats={data} subtitle={heading} />
    {canRate && <RatingForm employeeId={data.employee_id} employeeName={data.full_name} onRated={reload} />}
    <section className="card">
      <div className="card-header"><h3 className="card-title">سجل التقييمات</h3><span className="count-badge">{data.rating_history.length}</span></div>
      {data.rating_history.length
        ? <ul className="tk-task-list">
          {data.rating_history.map(row => <li key={row.id}>
            <div>
              <strong>{formatRating(row.score)} من 5 <Stars rating={row.score} /></strong>
              <span className="form-hint">{row.rated_by_name} · {when(row.created_at)}</span>
              {row.note && <span className="form-hint">“{row.note}”</span>}
            </div>
          </li>)}
        </ul>
        : <div className="empty">لا يوجد تقييم مسجل بعد.</div>}
    </section>
    <section className="card">
      <div className="card-header"><h3 className="card-title">مهام متأخرة لم تُكتمل</h3><span className="count-badge">{data.late_tasks.length}</span></div>
      {list(data.late_tasks, "لا توجد مهام متأخرة.", true)}
    </section>
    <section className="card">
      <div className="card-header"><h3 className="card-title">جاري التنفيذ</h3><span className="count-badge">{data.in_progress_tasks.length}</span></div>
      {list(data.in_progress_tasks, "لا توجد مهام قيد التنفيذ.", false)}
    </section>
    <section className="card">
      <div className="card-header"><h3 className="card-title">أُكملت بعد موعدها</h3><span className="count-badge">{data.completed_late_tasks.length}</span></div>
      {list(data.completed_late_tasks, "لم تُكمل أي مهمة بعد موعدها.", true)}
    </section>
    <section className="card">
      <div className="card-header"><h3 className="card-title">آخر المهام المكتملة</h3><span className="count-badge">{data.recent_completed.length}</span></div>
      {list(data.recent_completed, "لم تُكمل أي مهمة بعد.", false)}
    </section>
  </div>;
}

export function TaskProgressTable({ rows, onSelect, selectedId }: {
  rows: ProgressStats[];
  onSelect: (employeeId: string) => void;
  selectedId?: string | null;
}) {
  if (!rows.length) return <div className="empty">لا يوجد أشخاص لعرض تقدمهم.</div>;
  return <div className="table-wrap">
    <table className="stack-mobile">
      <thead>
        <tr>
          <th>الموظف</th>
          <th>مسندة</th>
          <th>مكتملة</th>
          <th>جاري التنفيذ</th>
          <th>متأخرة</th>
          <th>في موعدها</th>
          <th>التقييم</th>
          <th>التفاصيل</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(row => <tr key={row.employee_id} className={row.employee_id === selectedId ? "tk-row-selected" : undefined}>
          <td data-label="الموظف"><div className="strong">{row.full_name}</div><div className="form-hint">{row.employee_code}{row.department_name ? " · " + row.department_name : ""}</div></td>
          <td data-label="مسندة">{row.assigned}</td>
          <td data-label="مكتملة">{row.completed}</td>
          <td data-label="جاري التنفيذ">{row.in_progress}</td>
          <td data-label="متأخرة"><span className={row.late ? "tk-late" : ""}>{row.late}</span></td>
          <td data-label="في موعدها">{row.on_time}</td>
          <td data-label="التقييم">
            {row.rating === null
              ? <span className="form-hint">بدون تقييم</span>
              : <><span className="tk-rating-inline">{formatRating(row.rating)}</span> <Stars rating={row.rating} /><div className="form-hint">{row.rated_by_name ?? ""}</div></>}
          </td>
          <td data-label="التفاصيل"><button type="button" className="secondary-btn" onClick={() => onSelect(row.employee_id)}>عرض</button></td>
        </tr>)}
      </tbody>
    </table>
  </div>;
}
