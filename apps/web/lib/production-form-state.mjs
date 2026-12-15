// The production form remembers the worker, shift and production type that were
// used last. Those saved preferences belong to the page opening, not to every
// record reload: applying them again after a save would put the previous worker
// back on top of the choice the user just made.
//
// planPreferenceApplication answers one question: which fields may the current
// load still fill in? A field the user already touched is never overwritten, and
// once the preferences have been applied they are never applied a second time.
export function planPreferenceApplication({ applied, touched, preferences, fallbackProductionTypeId }) {
  if (applied) return { applied: true, patch: {} };
  const used = touched || {};
  const saved = preferences || {};
  const patch = {};
  if (!used.employeeId) patch.employeeId = saved.employeeId || "";
  if (!used.shiftId) patch.shiftId = saved.shiftId || "";
  if (!used.productionTypeId) patch.productionTypeId = saved.productionTypeId || fallbackProductionTypeId || "";
  return { applied: true, patch };
}
