// Safety guard for the backup database connection. Every backup write must pass this first.
export type DbIdentity = { host: string; port: string; database: string; user: string };

export function parseDbUrl(url: string): DbIdentity {
  let u: URL;
  try { u = new URL(url); } catch { throw new Error("رابط قاعدة البيانات غير صالح"); }
  if (u.protocol !== "postgres:" && u.protocol !== "postgresql:") throw new Error("الرابط لازم يكون PostgreSQL");
  return { host: u.hostname.toLowerCase(), port: u.port || "5432", database: decodeURIComponent(u.pathname.replace(/^\//, "")) || "postgres", user: decodeURIComponent(u.username) };
}

// Supabase pooler hosts are shared between projects, so the project is identified by the user suffix (postgres.<ref>).
function projectKey(i: DbIdentity): string {
  const ref = i.user.includes(".") ? i.user.split(".").slice(1).join(".") : "";
  return [i.host, ref, i.database].join("|");
}

export function assertSafeBackupTarget(primaryUrl: string | undefined, backupUrl: string | undefined): DbIdentity {
  if (!backupUrl) throw new Error("BACKUP_DATABASE_URL غير مُعدّ");
  if (!primaryUrl) throw new Error("DATABASE_URL غير مُعدّ");
  const p = parseDbUrl(primaryUrl), b = parseDbUrl(backupUrl);
  if (projectKey(p) === projectKey(b)) throw new Error("قاعدة الباكاب هي نفس قاعدة الإنتاج. تم رفض أي كتابة.");
  const direct = (i: DbIdentity) => i.host.replace(/^db\./, "");
  const refOf = (i: DbIdentity) => (i.user.includes(".") ? i.user.split(".")[1] : direct(i).split(".")[0]);
  if (refOf(p) && refOf(p) === refOf(b)) throw new Error("قاعدة الباكاب تبدو من نفس مشروع Supabase الأساسي. تم رفض أي كتابة.");
  return b;
}

export function maskedTarget(i: DbIdentity): string {
  const h = i.host.length > 12 ? i.host.slice(0, 6) + "…" + i.host.slice(-8) : i.host;
  return h + ":" + i.port + "/" + i.database;
}
