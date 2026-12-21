// Helpers for the "assigned employees" picker: Arabic-friendly search matching
// and multi-select toggling that leaves the other selected employees alone.

const ARABIC_MARKS = /[\u064B-\u0652\u0640]/g;

// Ignore tashkeel and tatweel, and treat alef/ya/ta-marbuta variants as the same
// letter, so "احمد" finds "أحمد" and "مصطفي" finds "مصطفى".
export function normalizeEmployeeSearch(text) {
  return String(text ?? "")
    .toLocaleLowerCase("ar-EG")
    .replace(ARABIC_MARKS, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه");
}

// Search by name or by employee code (EMP-000003), ignoring letter variants,
// tashkeel and letter case.
export function filterEmployees(employees, query) {
  const list = Array.isArray(employees) ? employees.filter(Boolean) : [];
  const needle = normalizeEmployeeSearch(query).trim();
  if (!needle) return list;
  return list.filter(employee =>
    normalizeEmployeeSearch(`${employee.full_name ?? ""} ${employee.code ?? ""}`).includes(needle)
  );
}

export function toggleEmployeeId(ids, id) {
  const list = Array.isArray(ids) ? ids.filter(Boolean) : [];
  if (!id) return list;
  return list.includes(id) ? list.filter(existing => existing !== id) : [...list, id];
}
