// The tasks API returns the `due_date` DATE column as an ISO timestamp
// ("2026-12-25T00:00:00.000Z") because the database driver hands it back as a Date.
// The tasks table used to append "T00:00:00" to that value and render "Invalid Date"
// in every row that had a due date. These helpers read the calendar day out of whatever
// shape the API sends, so the table always shows a real date or "بدون موعد".

// Calendar day of a value the API returned, as "YYYY-MM-DD". Empty string when there is none.
export function dueDateKey(value) {
  if (value === null || value === undefined) return "";
  const text = String(value).trim();
  if (!text) return "";
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (match) return match[1] + "-" + match[2] + "-" + match[3];
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return "";
  return localDateKey(parsed);
}

// Today in the browser's own timezone. `toISOString()` would roll back a day between
// midnight and the UTC offset (Cairo is UTC+2/+3), which marked tasks overdue a day early.
export function localDateKey(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return year + "-" + month + "-" + day;
}

// Arabic date for display, e.g. "٢٥ ديسمبر ٢٠٢٦". Empty string when there is no date.
export function formatDueDate(value, locale = "ar-EG") {
  const key = dueDateKey(value);
  if (!key) return "";
  const parts = key.split("-").map(Number);
  const [year, month, day] = parts;
  if (!year || !month || !day) return "";
  return new Date(year, month - 1, day).toLocaleDateString(locale, { day: "numeric", month: "long", year: "numeric" });
}

// A task is late only while it is still open; completed and cancelled tasks are never late.
export function isOverdue(value, status, today = localDateKey()) {
  const key = dueDateKey(value);
  if (!key) return false;
  if (status === "COMPLETED" || status === "CANCELLED") return false;
  return key < today;
}
