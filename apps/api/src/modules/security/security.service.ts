import { createHash } from "node:crypto";
import { isIP } from "node:net";
import type { FastifyRequest } from "fastify";
import { pool } from "../../db/pool.js";
import { AppError } from "../../http/errors.js";

// All limits live here so they are easy to review and change.
export const SECURITY_LIMITS = {
  loginAccountDevice: { max: 5, windowMs: 15 * 60_000 },
  loginAccount: { max: 10, windowMs: 15 * 60_000 },
  loginAdminAccount: { max: 60, windowMs: 60 * 60_000 },
  resetPerLoginHour: { max: 3, windowMs: 60 * 60_000 },
  resetPerLoginDay: { max: 5, windowMs: 24 * 60 * 60_000 },
  resetPerDeviceHour: { max: 5, windowMs: 60 * 60_000 },
  registerPerDeviceDay: { max: 3, windowMs: 24 * 60 * 60_000 },
  otpResendCooldown: { max: 1, windowMs: 10 * 60_000 },
  floodAnonymousPerIpMinute: 300,
  floodSessionPerIpMinute: 6000,
  floodAuthPostPerIpMinute: 120
} as const;

// Lock length per repeat inside 24 hours: 15 minutes, 1 hour, 24 hours.
export const LOCK_LEVEL_MINUTES = [15, 60, 1440] as const;
const LEVEL_RESET_MS = 24 * 60 * 60_000;

export type BlockKind = "account_device" | "account" | "device";

export function isPrivateIp(ip: string | null | undefined): boolean {
  if (!ip) return true;
  const v = ip.replace(/^::ffff:/i, "");
  if (isIP(v) === 4) {
    const [a, b] = v.split(".").map(Number) as [number, number];
    return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254);
  }
  if (isIP(v) === 6) {
    const l = v.toLowerCase();
    return l === "::1" || l.startsWith("fc") || l.startsWith("fd") || l.startsWith("fe80");
  }
  return true;
}

function allowlist(): Set<string> {
  return new Set((process.env.SECURITY_ALLOWLIST_IPS ?? "").split(",").map(s => s.trim()).filter(Boolean));
}

// An address we must not rate-limit or block: the factory allowlist, or a private address
// (which means the proxy chain is not exposing the real client address).
export function ipExempt(ip: string | null | undefined): boolean {
  if (!ip) return true;
  return allowlist().has(ip) || isPrivateIp(ip);
}

export function deviceIdOf(request: Pick<FastifyRequest, "headers">): string {
  const raw = request.headers["x-tezkar-device-id"];
  const id = (Array.isArray(raw) ? raw[0] : raw)?.trim().slice(0, 128);
  if (id) return id;
  const ua = request.headers["user-agent"];
  return "ua:" + createHash("sha256").update(String(ua ?? "")).digest("hex").slice(0, 16);
}

const keyOf = (scope: string, id: string) => createHash("sha256").update(`sec:${scope}:${id.trim().toLowerCase()}`).digest("hex");

export function nextLevel(prevLevel: number, prevUpdatedAt: Date | string | null, now = Date.now()): number {
  if (!prevUpdatedAt || now - new Date(prevUpdatedAt).getTime() > LEVEL_RESET_MS) return 1;
  return Math.min(Math.max(prevLevel, 0) + 1, LOCK_LEVEL_MINUTES.length);
}

async function bump(scope: string, id: string, windowMs: number): Promise<{ count: number; lockLevel: number; levelUpdatedAt: Date | null }> {
  const r = await pool.query(
    `INSERT INTO auth_login_attempts (attempt_key, username_key, ip_address, failure_count, window_started_at, updated_at)
     VALUES ($1,$2,NULL,1,now(),now())
     ON CONFLICT (attempt_key) DO UPDATE SET
       failure_count = CASE WHEN auth_login_attempts.window_started_at <= now() - ($3 || ' milliseconds')::interval THEN 1 ELSE auth_login_attempts.failure_count + 1 END,
       window_started_at = CASE WHEN auth_login_attempts.window_started_at <= now() - ($3 || ' milliseconds')::interval THEN now() ELSE auth_login_attempts.window_started_at END,
       updated_at = now()
     RETURNING failure_count, lock_level, level_updated_at`,
    [keyOf(scope, id), `${scope}:${id.slice(0, 60)}`, String(windowMs)]
  );
  const row = r.rows[0];
  return { count: Number(row.failure_count), lockLevel: Number(row.lock_level), levelUpdatedAt: row.level_updated_at };
}

export async function clearCounter(scope: string, id: string): Promise<void> {
  await pool.query("DELETE FROM auth_login_attempts WHERE attempt_key = $1", [keyOf(scope, id)]).catch(() => {});
}

export async function writeSecurityAudit(action: string, input: { actorUserId?: string | null; ip?: string | null; userAgent?: string | null; entityId?: string | null; metadata?: Record<string, unknown> }) {
  try {
    await pool.query(
      "INSERT INTO audit_log (actor_user_id, actor_employee_id, action, module, entity_type, entity_id, ip_address, user_agent, metadata) VALUES ($1, NULL, $2, 'security', 'security_block', $3, $4, $5, $6)",
      [input.actorUserId ?? null, action, input.entityId ?? null, input.ip && isIP(input.ip) ? input.ip : null, input.userAgent ?? null, input.metadata ?? {}]
    );
  } catch { /* audit storage must never break the request */ }
}

export type BlockTarget = { username?: string | null; deviceId?: string | null; ip?: string | null };

export async function createBlock(kind: BlockKind, target: BlockTarget, reason: string, opts: { level?: number; minutes?: number; source: "auto" | "manual"; createdBy?: string | null; userAgent?: string | null }) {
  const level = opts.level ?? 1;
  const minutes = opts.minutes ?? LOCK_LEVEL_MINUTES[Math.min(level, LOCK_LEVEL_MINUTES.length) - 1]!;
  const r = await pool.query(
    `INSERT INTO security_blocks (kind, username, device_id, ip_address, reason, source, level, created_by, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now() + ($9 || ' minutes')::interval) RETURNING id, expires_at`,
    [kind, target.username?.toLowerCase() ?? null, target.deviceId ?? null, target.ip && isIP(target.ip) ? target.ip : null, reason, opts.source, level, opts.createdBy ?? null, String(minutes)]
  );
  invalidateBlockCache();
  await writeSecurityAudit("security_block_created", {
    actorUserId: opts.createdBy ?? null, ip: target.ip ?? null, userAgent: opts.userAgent ?? null, entityId: r.rows[0].id,
    metadata: { kind, username: target.username ?? null, deviceId: target.deviceId ?? null, blockedIp: target.ip ?? null, reason, source: opts.source, level, minutes }
  });
  return r.rows[0] as { id: string; expires_at: string };
}

// Counts an attempt and, when the threshold is reached, writes a block with a growing duration.
async function bumpAndMaybeBlock(scope: string, id: string, rule: { max: number; windowMs: number }, kind: BlockKind, target: BlockTarget, reason: string, userAgent: string | null) {
  const b = await bump(scope, id, rule.windowMs);
  if (b.count !== rule.max) return;
  const level = nextLevel(b.lockLevel, b.levelUpdatedAt);
  await pool.query("UPDATE auth_login_attempts SET lock_level=$2, level_updated_at=now() WHERE attempt_key=$1", [keyOf(scope, id), level]);
  await createBlock(kind, target, reason, { level, source: "auto", userAgent });
}

function minutesLeft(until: string | Date) {
  return Math.max(1, Math.ceil((new Date(until).getTime() - Date.now()) / 60_000));
}
function durationText(min: number) {
  if (min >= 120) return `${Math.ceil(min / 60)} ساعة`;
  if (min === 60) return "ساعة";
  return `${min} دقيقة`;
}

export function blockedError(until: string | Date): AppError {
  return new AppError(
    "ACCOUNT_DEVICE_BLOCKED",
    `تم إيقاف تسجيل الدخول مؤقتًا بسبب محاولات متكررة. المدة المتبقية حوالي ${durationText(minutesLeft(until))}. للمساعدة أو لفك الإيقاف تواصل مع مسؤول النظام.`,
    429
  );
}

export async function isKnownDevice(username: string, deviceId: string): Promise<boolean> {
  const r = await pool.query(
    "SELECT 1 FROM user_sessions s JOIN users u ON u.id=s.user_id WHERE lower(u.username)=lower($1) AND s.device_id=$2 LIMIT 1",
    [username, deviceId]
  );
  return Boolean(r.rowCount);
}

// Called before checking the password. Fails open if the security tables are unavailable.
export async function assertLoginNotBlocked(request: FastifyRequest, username: string): Promise<void> {
  try {
    const deviceId = deviceIdOf(request);
    const r = await pool.query(
      `SELECT kind, expires_at FROM security_blocks
       WHERE released_at IS NULL AND expires_at > now() AND (
         (kind='device' AND device_id = $1)
         OR (kind='account' AND username = lower($2))
         OR (kind='account_device' AND username = lower($2) AND device_id = $1))
       ORDER BY expires_at DESC`,
      [deviceId, username]
    );
    if (!r.rowCount) return;
    // An account-wide lock must not lock out the owner on a device that already logged in successfully.
    const onlyAccount = r.rows.every(row => row.kind === "account");
    if (onlyAccount && await isKnownDevice(username, deviceId)) return;
    const row = onlyAccount ? r.rows.find(x => x.kind === "account") : r.rows[0];
    throw blockedError(row.expires_at);
  } catch (error) {
    if (error instanceof AppError) throw error;
    request.log.error({ err: error }, "security block check failed; allowing request");
  }
}

async function isAdminUsername(username: string): Promise<boolean> {
  const r = await pool.query(
    `SELECT EXISTS (SELECT 1 FROM users u JOIN user_roles ur ON ur.user_id=u.id JOIN roles ro ON ro.id=ur.role_id
       WHERE lower(u.username)=lower($1) AND ro.code IN ('admin','manager','owner')) AS admin,
     EXISTS (SELECT 1 FROM users WHERE lower(username)=lower($1)) AS exists`,
    [username]
  );
  return r.rows[0]?.admin ? true : false;
}

async function userExists(username: string): Promise<boolean> {
  const r = await pool.query("SELECT 1 FROM users WHERE lower(username)=lower($1) LIMIT 1", [username]);
  return Boolean(r.rowCount);
}

export async function recordLoginFailure(request: FastifyRequest, username: string): Promise<void> {
  try {
    const u = username.trim().toLowerCase();
    const deviceId = deviceIdOf(request);
    const ua = String(request.headers["user-agent"] ?? "") || null;
    const L = SECURITY_LIMITS;
    await bumpAndMaybeBlock("login-ad", `${u}|${deviceId}`, L.loginAccountDevice, "account_device", { username: u, deviceId, ip: request.ip }, "محاولات دخول فاشلة متكررة من نفس الجهاز على نفس الحساب", ua);
    if (await userExists(u)) {
      const admin = await isAdminUsername(u);
      await bumpAndMaybeBlock(admin ? "login-acct-admin" : "login-acct", u, admin ? L.loginAdminAccount : L.loginAccount, "account", { username: u, ip: request.ip }, admin ? "محاولات دخول فاشلة كثيرة على حساب إدارة من أجهزة مختلفة" : "محاولات دخول فاشلة كثيرة على الحساب من أجهزة مختلفة", ua);
    }
  } catch (error) {
    request.log.error({ err: error }, "failed to record login failure");
  }
}

export async function recordLoginSuccess(request: FastifyRequest, username: string): Promise<void> {
  const u = username.trim().toLowerCase();
  await clearCounter("login-ad", `${u}|${deviceIdOf(request)}`);
}

// Plain counter for non-login endpoints. Returns true when the attempt is over the limit.
export async function overLimit(request: FastifyRequest, scope: string, id: string, rule: { max: number; windowMs: number }): Promise<boolean> {
  try {
    const b = await bump(scope, id, rule.windowMs);
    if (b.count === rule.max + 1) {
      await writeSecurityAudit("security_limit_hit", { ip: request.ip, userAgent: String(request.headers["user-agent"] ?? "") || null, metadata: { scope, max: rule.max, windowMinutes: Math.round(rule.windowMs / 60_000) } });
    }
    return b.count > rule.max;
  } catch (error) {
    request.log.error({ err: error }, "limit counter failed; allowing request");
    return false;
  }
}

// ---- Global block cache + flood limiter (per instance, in memory) ----
type CachedBlock = { deviceId: string | null; expiresAt: number };
let blockCache: CachedBlock[] = [];
let blockCacheAt = 0;
let blockCacheLoading: Promise<void> | null = null;
export function invalidateBlockCache() { blockCacheAt = 0; }

async function refreshBlocks() {
  if (Date.now() - blockCacheAt < 10_000) return;
  if (!blockCacheLoading) {
    blockCacheLoading = (async () => {
      try {
        const r = await pool.query("SELECT kind, host(ip_address) AS ip, device_id, source, expires_at FROM security_blocks WHERE released_at IS NULL AND expires_at > now() AND kind = 'device'");
        blockCache = r.rows.map(x => ({ deviceId: x.device_id, expiresAt: new Date(x.expires_at).getTime() }));
      } catch { /* keep the previous cache */ }
      blockCacheAt = Date.now();
      blockCacheLoading = null;
    })();
  }
  await blockCacheLoading;
}

const flood = new Map<string, { count: number; resetAt: number; audited: boolean }>();
function floodHit(key: string, limit: number): { over: boolean; first: boolean; retryAfter: number } {
  const now = Date.now();
  if (flood.size > 20_000) for (const [k, v] of flood) if (v.resetAt <= now) flood.delete(k);
  let e = flood.get(key);
  if (!e || e.resetAt <= now) { e = { count: 0, resetAt: now + 60_000, audited: false }; flood.set(key, e); }
  e.count += 1;
  const over = e.count > limit;
  const first = over && !e.audited;
  if (first) e.audited = true;
  return { over, first, retryAfter: Math.max(1, Math.ceil((e.resetAt - now) / 1000)) };
}

export function isAuthEntry(method: string, path: string): boolean {
  return method === "POST" && (path.startsWith("/api/auth/") || path === "/api/password-reset-requests");
}

// onRequest hook. Flood limits are per IP and in memory; they never block an exempt address.
// Signed-in browsers (session cookie present) get a much higher ceiling so bulk buttons that send
// many requests at once keep working. The cookie is not verified here, so forging one only buys
// that higher ceiling, and the request still fails authentication.
export async function securityOnRequest(request: FastifyRequest, reply: { code(n: number): { header(k: string, v: string): { send(b: unknown): unknown } } }) {
  const path = request.url.split("?")[0] ?? request.url;
  if (!path.startsWith("/api/")) return;
  const ip = request.ip;
  const exempt = ipExempt(ip);
  const authPost = isAuthEntry(request.method, path);
  if (!exempt) {
    const hasSession = Boolean(request.headers.cookie?.includes("tezkar_session="));
    const h = floodHit(`all:${hasSession ? "s" : "a"}:${ip}`, hasSession ? SECURITY_LIMITS.floodSessionPerIpMinute : SECURITY_LIMITS.floodAnonymousPerIpMinute);
    const h2 = authPost ? floodHit(`auth:${ip}`, SECURITY_LIMITS.floodAuthPostPerIpMinute) : null;
    const hit = h.over ? h : h2?.over ? h2 : null;
    if (hit) {
      if (h.first || h2?.first) await writeSecurityAudit("security_limit_hit", { ip, userAgent: String(request.headers["user-agent"] ?? "") || null, metadata: { scope: h.over ? "flood-all" : "flood-auth", path } });
      return reply.code(429).header("Retry-After", String(hit.retryAfter)).send({ error: { code: "RATE_LIMITED", message: "طلبات كثيرة جدًا في وقت قصير. انتظر دقيقة ثم حاول مرة أخرى." } });
    }
  }
  await refreshBlocks();
  const now = Date.now();
  const deviceRaw = request.headers["x-tezkar-device-id"];
  const device = (Array.isArray(deviceRaw) ? deviceRaw[0] : deviceRaw)?.trim().slice(0, 128) ?? null;
  if (!device) return;
  for (const b of blockCache) {
    if (b.expiresAt <= now || b.deviceId !== device) continue;
    const mins = Math.max(1, Math.ceil((b.expiresAt - now) / 60_000));
    return reply.code(403).header("Retry-After", String(mins * 60)).send({ error: { code: "DEVICE_BLOCKED", message: `تم إيقاف هذا الجهاز مؤقتًا. المدة المتبقية حوالي ${durationText(mins)}. تواصل مع مسؤول النظام لفك الإيقاف.` } });
  }
}

let lastPrune = 0;
export async function pruneSecurityData() {
  if (Date.now() - lastPrune < 60 * 60_000) return;
  lastPrune = Date.now();
  await pool.query("DELETE FROM auth_login_attempts WHERE updated_at < now() - interval '2 days'").catch(() => {});
}
