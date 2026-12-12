// An account holds a set of roles. Toggling one role never disturbs the others,
// so a user can be, for example, shift leader and accountant at the same time.
export function toggleRoleCode(codes, code) {
  const list = Array.isArray(codes) ? codes.filter(Boolean) : [];
  if (!code) return list;
  return list.includes(code) ? list.filter(existing => existing !== code) : [...list, code];
}

// Selected roles as names for the confirm dialog, falling back to the raw code
// when a role disappeared from the list.
export function roleSelectionSummary(codes, roles) {
  const list = Array.isArray(codes) ? codes.filter(Boolean) : [];
  const known = Array.isArray(roles) ? roles : [];
  return list
    .map(code => {
      const role = known.find(candidate => candidate.code === code);
      return role ? role.name : code;
    })
    .join("، ");
}

// The role list an update should send: sorted so an unchanged set compares equal
// and never triggers a pointless save.
export function normalizedRoleCodes(codes) {
  const list = Array.isArray(codes) ? codes.filter(Boolean) : [];
  return [...new Set(list)].sort();
}
