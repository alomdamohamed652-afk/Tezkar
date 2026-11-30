// Reserved reviewer roles are a deny-write boundary, even if another role grants writes.
// Session creation/termination and server security logs remain normal authentication behavior.
export function isReadOnlyReviewer(roleCodes: string[]): boolean {
  return roleCodes.some(code => ["instinct_viewer"].includes(code.toLowerCase()));
}
export function readOnlyRequestAllowed(method: string, url: string): boolean {
  if (["GET", "HEAD", "OPTIONS"].includes(method)) return true;
  const path=url.split("?")[0];
  return method==="POST" && ["/api/auth/logout", "/api/auth/logout-all"].includes(path!);
}
