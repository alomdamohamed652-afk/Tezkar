"use client";

import { useEffect, useMemo, useState } from "react";
import { api } from "../../../lib/api";
import { Sidebar, usePermissions } from "../../../components/sidebar";
import { TaskProgressDetailView, TaskProgressTable, type ProgressDetail, type ProgressStats } from "../../../components/task-progress";

const scopeLabels: Record<string, string> = {
  ALL: "تعرض تقدم كل الموظفين",
  TEAM: "تعرض تقدم من تشرف عليهم",
  SELF: "تعرض تقدمك أنت فقط"
};

export default function TaskProgressPage() {
  const { has } = usePermissions();
  const canSeeOthers = has("tasks.progress.view") || has("tasks.progress.view_team");
  const [rows, setRows] = useState<ProgressStats[]>([]);
  const [scope, setScope] = useState<string>("SELF");
  const [mine, setMine] = useState<ProgressDetail | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    Promise.all([
      api<{ data: ProgressStats[]; scope: string }>("/api/tasks/progress/people"),
      api<{ data: ProgressDetail }>("/api/tasks/progress/me").catch(() => null)
    ])
      .then(([people, own]) => {
        if (cancelled) return;
        setRows(people.data);
        setScope(people.scope ?? "SELF");
        setMine(own?.data ?? null);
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
  }, []);

  const visible = useMemo(() => {
    const needle = search.trim().toLowerCase();
    if (!needle) return rows;
    return rows.filter(row => [row.full_name, row.employee_code, row.department_name ?? ""].join(" ").toLowerCase().includes(needle));
  }, [rows, search]);

  const selectedRow = selected ? rows.find(row => row.employee_id === selected) ?? null : null;

  return <div className="app-shell"><Sidebar active="/tasks/progress" /><main className="main">
    <header className="topbar">
      <div>
        <h1 className="page-title">تقدم المهام</h1>
        <p className="page-subtitle">المهام المسندة والمكتملة والمتأخرة لكل شخص، مع تقييم محسوب من المهام وحدها.</p>
      </div>
    </header>
    <section className="content">
      {error && <div className="alert error">{error}</div>}
      {loading && <div className="empty">جارٍ تحميل تقدم المهام...</div>}

      {!loading && mine && <section className="tk-mine">
        <TaskProgressDetailView employeeId={null} heading="أنت" />
      </section>}

      {!loading && canSeeOthers && <section className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">تقدم الأشخاص</h2>
            <div className="form-hint">{scopeLabels[scope] ?? ""}</div>
          </div>
          <span className="count-badge">{visible.length}</span>
        </div>
        <div className="toolbar">
          <input placeholder="بحث بالاسم أو الكود أو القسم..." value={search} onChange={event => setSearch(event.target.value)} />
        </div>
        <TaskProgressTable rows={visible} onSelect={setSelected} selectedId={selected} />
      </section>}

      {selectedRow && <div className="modal-backdrop" onClick={() => setSelected(null)}>
        <div className="modal-card tk-modal" onClick={event => event.stopPropagation()}>
          <div className="card-header">
            <div>
              <h2 className="card-title">تقدم {selectedRow.full_name}</h2>
              <div className="form-hint">{selectedRow.employee_code}</div>
            </div>
            <button type="button" className="secondary-btn" onClick={() => setSelected(null)}>إغلاق</button>
          </div>
          <TaskProgressDetailView employeeId={selected} />
        </div>
      </div>}
    </section>
  </main></div>;
}
