"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../../lib/api";
import { Sidebar, usePermissions } from "../../components/sidebar";
import { formatQuantity } from "../../lib/format";

type ReturnRow = {
  id: string;
  code: string;
  note_type: "DELIVERY" | "RECEIPT";
  status: "PENDING" | "APPROVED" | "REJECTED" | "CANCELLED";
  reason_code: string;
  reason_note: string | null;
  created_at: string;
  note_code: string;
  customer_name: string | null;
  created_by_username: string;
  created_by_name: string | null;
  created_by_code: string | null;
  decided_by_username: string | null;
  decided_by_name: string | null;
  decided_by_code: string | null;
  decided_at: string | null;
  decision_note: string | null;
  line_count: number;
  total_quantity: string;
};

type NoteOption = { id: string; code: string; label: string | null; customer_name?: string | null };
type NoteLine = {
  product_id: string;
  product_name: string;
  warehouse_id: string;
  warehouse_name: string;
  location_id: string;
  location_name: string;
  unit_id: string;
  unit_name: string;
  note_quantity: number;
  returned_quantity: number;
  remaining_quantity: number;
};
type Warehouse = { id: string; name: string };
type Location = { id: string; warehouse_id: string; name: string };
type Product = { id: string; name: string };

const statusLabels: Record<string, string> = {
  PENDING: "بانتظار الاعتماد",
  APPROVED: "معتمد",
  REJECTED: "مرفوض",
  CANCELLED: "ملغى"
};
const statusClass: Record<string, string> = {
  PENDING: "warning",
  APPROVED: "success",
  REJECTED: "danger",
  CANCELLED: "muted"
};
const stamp = (value: string | null | undefined) =>
  value
    ? new Date(value).toLocaleString("ar-EG", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" })
    : "";
const personName = (name: string | null, username: string | null) => name || username || "";
const reasonLabels: Record<string, string> = {
  WRONG_CUSTOMER: "عميل خطأ",
  QUALITY: "الجودة غير المطلوبة",
  DAMAGED: "تالف",
  WRONG_ITEM: "صنف خطأ",
  WRONG_SUPPLIER: "مورد أو طلبية خطأ"
};
const dispositionLabels: Record<string, string> = {
  RESTOCK: "يرجع للمخزن",
  SUPPLIER: "يرجع للمورد",
  SCRAP: "هالك"
};

export default function ReturnsPage() {
  const { has } = usePermissions();
  const canRaise = has("deliveries.return.create") || has("warehouse.receipt.return.create");
  const canApprove = has("deliveries.return.approve") || has("warehouse.receipt.return.approve");

  const [rows, setRows] = useState<ReturnRow[]>([]);
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [locations, setLocations] = useState<Location[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const [noteType, setNoteType] = useState<"DELIVERY" | "RECEIPT">("DELIVERY");
  const [statusFilter, setStatusFilter] = useState("");
  const [search, setSearch] = useState("");

  const [showForm, setShowForm] = useState(false);
  const [noteSearch, setNoteSearch] = useState("");
  const [noteOptions, setNoteOptions] = useState<NoteOption[]>([]);
  const [note, setNote] = useState<NoteOption | null>(null);
  const [noteLines, setNoteLines] = useState<NoteLine[]>([]);
  const [reasonCode, setReasonCode] = useState("QUALITY");
  const [reasonNote, setReasonNote] = useState("");
  const [lineProductId, setLineProductId] = useState("");
  const [quantity, setQuantity] = useState("");
  const [disposition, setDisposition] = useState<"RESTOCK" | "SUPPLIER" | "SCRAP">("RESTOCK");
  const [scrapWarehouseId, setScrapWarehouseId] = useState("");
  const [scrapLocationId, setScrapLocationId] = useState("");
  const [replacementProductId, setReplacementProductId] = useState("");
  const [replacementQuantity, setReplacementQuantity] = useState("");
  const [replacementWarehouseId, setReplacementWarehouseId] = useState("");
  const [replacementLocationId, setReplacementLocationId] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const params = new URLSearchParams();
      if (statusFilter) params.set("status", statusFilter);
      if (search.trim()) params.set("search", search.trim());
      const [list, warehouseList, locationList, productList] = await Promise.all([
        api<{ data: ReturnRow[] }>("/api/stock-returns" + (params.toString() ? "?" + params.toString() : "")),
        api<{ data: Warehouse[] }>("/api/warehouses").catch(() => ({ data: [] as Warehouse[] })),
        api<{ data: Location[] }>("/api/warehouse/locations").catch(() => ({ data: [] as Location[] })),
        api<{ data: Product[] }>("/api/products").catch(() => ({ data: [] as Product[] }))
      ]);
      setRows(list.data);
      setWarehouses(warehouseList.data);
      setLocations(locationList.data);
      setProducts(productList.data);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "تعذر تحميل المرتجعات");
    } finally {
      setLoading(false);
    }
  }, [statusFilter, search]);

  useEffect(() => {
    void load();
  }, [load]);

  // A link from the note screen arrives as ?noteType=RECEIPT&noteId=...&noteCode=...
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const type = params.get("noteType");
    const noteId = params.get("noteId");
    if (type === "DELIVERY" || type === "RECEIPT") setNoteType(type);
    if (type && noteId && canRaise) {
      setShowForm(true);
      const code = params.get("noteCode") ?? "";
      setNote({ id: noteId, code, label: null });
      void api<{ data: NoteLine[] }>(`/api/stock-returns/note-lines/${type}/${noteId}`)
        .then(result => {
          setNoteLines(result.data);
          const first = result.data[0];
          if (first) {
            setLineProductId(first.product_id);
            setDisposition(type === "DELIVERY" ? "RESTOCK" : "SUPPLIER");
          }
        })
        .catch(cause => setError(cause instanceof Error ? cause.message : "تعذر تحميل أصناف الإذن"));
    }
  }, [canRaise]);

  const visible = useMemo(
    () => rows.filter(row => !noteType || row.note_type === noteType),
    [rows, noteType]
  );

  const scrapLocations = locations.filter(item => item.warehouse_id === scrapWarehouseId);
  const replacementLocations = locations.filter(item => item.warehouse_id === replacementWarehouseId);
  const selectedLine = noteLines.find(line => line.product_id === lineProductId) ?? null;

  async function searchNotes() {
    setError("");
    try {
      const result = await api<{ data: NoteOption[] }>(
        `/api/stock-returns/notes?noteType=${noteType}&search=${encodeURIComponent(noteSearch)}`
      );
      setNoteOptions(result.data);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "تعذر البحث عن الأذونات");
    }
  }

  async function pickNote(option: NoteOption) {
    setNote(option);
    setError("");
    try {
      const result = await api<{ data: NoteLine[] }>(`/api/stock-returns/note-lines/${noteType}/${option.id}`);
      setNoteLines(result.data);
      const first = result.data[0];
      setLineProductId(first ? first.product_id : "");
      setDisposition(noteType === "DELIVERY" ? "RESTOCK" : "SUPPLIER");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "تعذر تحميل أصناف الإذن");
    }
  }

  async function raise() {
    if (!note || !lineProductId || !quantity) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await api("/api/stock-returns", {
        method: "POST",
        body: JSON.stringify({
          noteType,
          noteId: note.id,
          reasonCode,
          reasonNote: reasonNote.trim() || null,
          lines: [{
            productId: lineProductId,
            quantity: Number(quantity),
            disposition,
            scrapWarehouseId: disposition === "SCRAP" ? scrapWarehouseId || null : null,
            scrapLocationId: disposition === "SCRAP" ? scrapLocationId || null : null,
            replacementProductId: replacementProductId || null,
            replacementQuantity: replacementProductId ? Number(replacementQuantity) : null,
            replacementWarehouseId: replacementProductId ? replacementWarehouseId || null : null,
            replacementLocationId: replacementProductId ? replacementLocationId || null : null
          }]
        })
      });
      setNotice("تم تسجيل المرتجع وهو بانتظار الاعتماد. لن يتحرك المخزون قبل الاعتماد.");
      setQuantity("");
      setReasonNote("");
      setReplacementProductId("");
      setReplacementQuantity("");
      await load();
      if (note) await pickNote(note);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "تعذر تسجيل المرتجع");
    } finally {
      setBusy(false);
    }
  }

  async function decide(row: ReturnRow, action: "approve" | "reject" | "cancel") {
    setError("");
    setNotice("");
    try {
      if (action === "reject") {
        const reason = window.prompt("سبب رفض المرتجع");
        if (!reason || reason.trim().length < 2) return;
        await api(`/api/stock-returns/${row.id}/reject`, { method: "POST", body: JSON.stringify({ note: reason.trim() }) });
      } else if (action === "approve") {
        if (!window.confirm(`اعتماد المرتجع ${row.code}؟ سيتم تحريك المخزون الآن.`)) return;
        await api(`/api/stock-returns/${row.id}/approve`, { method: "POST", body: JSON.stringify({}) });
        setNotice("تم اعتماد المرتجع وتحريك المخزون.");
      } else {
        await api(`/api/stock-returns/${row.id}/cancel`, { method: "POST", body: JSON.stringify({}) });
        setNotice("تم إلغاء المرتجع.");
      }
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "تعذر تنفيذ الإجراء");
    }
  }

  return <div className="app-shell"><Sidebar active="/returns" /><main className="main">
    <header className="topbar">
      <div>
        <h1 className="page-title">مرتجعات التسليم والاستلام</h1>
        <p className="page-subtitle">مرتجع بكمية فقط: الصنف والكمية والسبب ووجهة الصنف، مع اعتماد قبل تحريك المخزون.</p>
      </div>
      {canRaise && <button className="primary-button" onClick={() => { setShowForm(value => !value); setNote(null); setNoteLines([]); }}>{showForm ? "إلغاء" : "＋ مرتجع جديد"}</button>}
    </header>
    <section className="content">
      {error && <div className="alert error">{error}</div>}
      {notice && <div className="alert success">{notice}</div>}

      {showForm && canRaise && <section className="card form-card">
        <div className="card-header"><h2 className="card-title">تسجيل مرتجع</h2></div>
        <div className="form-grid">
          <label>نوع الإذن
            <select value={noteType} onChange={event => { setNoteType(event.target.value as "DELIVERY" | "RECEIPT"); setNote(null); setNoteLines([]); setNoteOptions([]); }}>
              <option value="DELIVERY">إذن تسليم</option>
              <option value="RECEIPT">إذن استلام</option>
            </select>
          </label>
          <label>ابحث عن الإذن
            <span style={{ display: "flex", gap: 8 }}>
              <input value={noteSearch} onChange={event => setNoteSearch(event.target.value)} placeholder="كود الإذن أو الجهة" />
              <button type="button" className="secondary-btn" onClick={() => void searchNotes()}>بحث</button>
            </span>
          </label>
          <label>الإذن
            <select value={note?.id ?? ""} onChange={event => { const found = noteOptions.find(option => option.id === event.target.value); if (found) void pickNote(found); }}>
              <option value="">اختر الإذن</option>
              {note && !noteOptions.some(option => option.id === note.id) && <option value={note.id}>{note.code || "الإذن المحدد"}</option>}
              {noteOptions.map(option => <option key={option.id} value={option.id}>{option.code} · {option.label ?? ""}{option.customer_name ? " · " + option.customer_name : ""}</option>)}
            </select>
          </label>
          <label>الصنف
            <select value={lineProductId} onChange={event => setLineProductId(event.target.value)}>
              <option value="">اختر الصنف</option>
              {noteLines.map(line => <option key={line.product_id} value={line.product_id} disabled={line.remaining_quantity <= 0}>
                {line.product_name} · متبقي {line.remaining_quantity} {line.unit_name}
              </option>)}
            </select>
          </label>
          <label>الكمية المرتجعة
            <input type="number" min="0" step="any" value={quantity} onChange={event => setQuantity(event.target.value)} />
          </label>
          <label>السبب
            <select value={reasonCode} onChange={event => setReasonCode(event.target.value)}>
              <option value="QUALITY">الجودة غير المطلوبة</option>
              <option value="DAMAGED">تالف</option>
              <option value="WRONG_ITEM">صنف خطأ</option>
              {noteType === "DELIVERY" ? <option value="WRONG_CUSTOMER">عميل خطأ</option> : <option value="WRONG_SUPPLIER">مورد أو طلبية خطأ</option>}
            </select>
          </label>
          <label>وجهة الصنف
            <select value={disposition} onChange={event => setDisposition(event.target.value as "RESTOCK" | "SUPPLIER" | "SCRAP")}>
              {noteType === "DELIVERY" && <option value="RESTOCK">يرجع للمخزن</option>}
              {noteType === "RECEIPT" && <option value="SUPPLIER">يرجع للمورد</option>}
              <option value="SCRAP">هالك</option>
            </select>
          </label>
          {disposition === "SCRAP" && <>
            <label>مخزن الهالك
              <select value={scrapWarehouseId} onChange={event => { setScrapWarehouseId(event.target.value); setScrapLocationId(""); }}>
                <option value="">اختر المخزن</option>
                {warehouses.map(warehouse => <option key={warehouse.id} value={warehouse.id}>{warehouse.name}</option>)}
              </select>
            </label>
            <label>مكان الهالك
              <select value={scrapLocationId} onChange={event => setScrapLocationId(event.target.value)}>
                <option value="">اختر المكان</option>
                {scrapLocations.map(location => <option key={location.id} value={location.id}>{location.name}</option>)}
              </select>
            </label>
          </>}
          <label style={{ gridColumn: "1 / -1" }}>ملاحظة
            <textarea rows={2} maxLength={1000} value={reasonNote} onChange={event => setReasonNote(event.target.value)} placeholder="تفاصيل مختصرة عن سبب الإرجاع" />
          </label>
        </div>
        <div className="form-actions">
          <button type="button" className="primary-button" disabled={busy || !note || !lineProductId || !quantity || (disposition === "SCRAP" && (!scrapWarehouseId || !scrapLocationId))} onClick={() => void raise()}>
            {busy ? "جارٍ الحفظ..." : "تسجيل المرتجع"}
          </button>
          <p className="form-hint">لا يوجد سعر في المرتجع. المخزون لا يتحرك إلا بعد الاعتماد.</p>
        </div>
        {selectedLine && <p className="form-hint">المتبقي القابل للإرجاع من هذا الصنف: {selectedLine.remaining_quantity} {selectedLine.unit_name} من {selectedLine.note_quantity}.</p>}
      </section>}

      <section className="card">
        <div className="card-header">
          <h2 className="card-title">سجل المرتجعات</h2>
          <span className="count-badge">{visible.length}</span>
        </div>
        <div className="toolbar">
          <select value={noteType} onChange={event => setNoteType(event.target.value as "DELIVERY" | "RECEIPT")}>
            <option value="DELIVERY">مرتجعات التسليم</option>
            <option value="RECEIPT">مرتجعات الاستلام</option>
          </select>
          <select value={statusFilter} onChange={event => setStatusFilter(event.target.value)}>
            <option value="">كل الحالات</option>
            {Object.entries(statusLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
          <input placeholder="بحث بالكود أو الإذن أو العميل..." value={search} onChange={event => setSearch(event.target.value)} />
        </div>
        {loading ? <div className="empty">جارٍ تحميل المرتجعات...</div>
          : !visible.length ? <div className="empty">لا توجد مرتجعات مسجلة.</div>
            : <div className="table-wrap"><table className="stack-mobile returns-table">
              <colgroup><col style={{width:"16%"}}/><col style={{width:"14%"}}/><col style={{width:"15%"}}/><col style={{width:"7%"}}/><col style={{width:"10%"}}/><col style={{width:"27%"}}/><col style={{width:"11%"}}/></colgroup>
              <thead><tr><th>المرتجع</th><th>الإذن</th><th>السبب</th><th>الكمية</th><th>الحالة</th><th>من / اعتماد</th><th>إجراء</th></tr></thead>
              <tbody>{visible.map(row => <tr key={row.id}>
                <td data-label="المرتجع"><div className="strong">{row.code}</div><div className="form-hint returns-stamp">{stamp(row.created_at)}</div></td>
                <td data-label="الإذن"><div className="strong">{row.note_code}</div><div className="form-hint">{row.customer_name ?? ""}</div></td>
                <td data-label="السبب">{reasonLabels[row.reason_code] ?? row.reason_code}{row.reason_note ? <div className="form-hint">{row.reason_note}</div> : null}</td>
                <td data-label="الكمية" className="returns-qty">{formatQuantity(row.total_quantity)}</td>
                <td data-label="الحالة"><span className={"status " + (statusClass[row.status] ?? "muted")}>{statusLabels[row.status] ?? row.status}</span></td>
                <td data-label="من / اعتماد"><div className="returns-person">
                  <span className="strong">{personName(row.created_by_name, row.created_by_username)}</span>
                  <span className="form-hint returns-stamp">{row.created_by_code ? row.created_by_code + " · أنشأ" : "أنشأ المرتجع"}</span>
                </div>{row.decided_by_username && <div className="returns-person">
                  <span className="strong">{personName(row.decided_by_name, row.decided_by_username)}</span>
                  <span className="form-hint returns-stamp">{(row.decided_by_code ? row.decided_by_code + " · " : "") + "اعتمد" + (row.decided_at ? " · " + stamp(row.decided_at) : "")}</span>
                </div>}{row.decision_note && <div className="form-hint returns-note">{row.decision_note}</div>}</td>
                <td data-label="إجراء">{row.status === "PENDING" && (canApprove
                  ? <span style={{ display: "flex", gap: 6 }}>
                    <button type="button" className="primary-button" onClick={() => void decide(row, "approve")}>اعتماد</button>
                    <button type="button" className="secondary-btn" onClick={() => void decide(row, "reject")}>رفض</button>
                  </span>
                  : <button type="button" className="secondary-btn" onClick={() => void decide(row, "cancel")}>إلغاء</button>)}
                  {row.status !== "PENDING" && "—"}</td>
              </tr>)}</tbody>
            </table></div>}
      </section>
    </section>
  </main></div>;
}
