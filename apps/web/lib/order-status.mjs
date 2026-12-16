// The order screen has to offer only the statuses the API will accept. The server keeps the
// authoritative table in apps/api/src/modules/orders/orders.routes.ts (the `allowed` map inside
// PATCH /api/orders/:id); this copy mirrors it so the picker cannot propose a transition the
// server rejects with ORDER_STATUS_TRANSITION_INVALID.
export const ORDER_STATUS_TRANSITIONS = {
  DRAFT: ["PLANNED", "IN_PROGRESS", "CANCELLED"],
  PLANNED: ["DRAFT", "IN_PROGRESS", "COMPLETED", "CANCELLED"],
  IN_PROGRESS: ["COMPLETED", "PLANNED", "CANCELLED"],
  COMPLETED: ["IN_PROGRESS"],
  CANCELLED: []
};

// Statuses the orders table may offer for a row. Cancellation is removed because the table
// exposes cancellation through its own delete flow, not through this picker.
export function allowedStatusTargets(status) {
  return (ORDER_STATUS_TRANSITIONS[status] ?? []).filter(target => target !== "CANCELLED");
}

// A row whose status has no allowed next value (cancelled, or an unknown status coming from
// an older record) shows the status as plain text instead of an empty picker.
export function canChangeStatus(status) {
  return allowedStatusTargets(status).length > 0;
}

// The status picker shows every status the order screen supports, not only the ones the API will
// accept right now: a picker with two entries reads as a broken screen. Targets the API refuses are
// listed but disabled, so the set of statuses is visible and an impossible pick cannot be made.
export const ORDER_STATUS_OPTIONS = [
  { value: "DRAFT", label: "مسودة" },
  { value: "PLANNED", label: "مخططة" },
  { value: "IN_PROGRESS", label: "قيد التنفيذ" },
  { value: "COMPLETED", label: "مكتملة" }
];

export function statusOptionsFor(status) {
  const allowed = allowedStatusTargets(status);
  return ORDER_STATUS_OPTIONS.map(option => ({
    ...option,
    disabled: option.value !== status && !allowed.includes(option.value)
  }));
}
