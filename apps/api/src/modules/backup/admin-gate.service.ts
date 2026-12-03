import { createHmac, timingSafeEqual } from "node:crypto";

// Page gate for the backup and sensitive admin pages. It reuses the manager's backup PIN but keeps its own
// unlock window (sliding 15 minutes of idle time) and its own wrong-PIN counter (5 tries, then 15 minutes wait).
// The counter lives in API memory: a restart clears it, which only loosens the wait. The permanent 2-strike lock
// of the dangerous backup operations is untouched.
export const GATE_COOKIE = "tezkar_admin_gate";
export const GATE_IDLE_MS = 15 * 60 * 1000;
export const GATE_MAX_FAILS = 5;
export const GATE_LOCK_MS = 15 * 60 * 1000;

type Attempt = { fails: number; lockedUntil: number };
const attempts = new Map<string, Attempt>();

function secret(): string {
  return process.env.SESSION_SECRET ?? "tezkar-gate-dev-secret";
}

function mac(userId: string, exp: number): string {
  return createHmac("sha256", secret()).update("admin-gate:" + userId + ":" + exp).digest("hex");
}

export function signGate(userId: string, now = Date.now()): { value: string; expiresAt: number } {
  const expiresAt = now + GATE_IDLE_MS;
  return { value: expiresAt + "." + mac(userId, expiresAt), expiresAt };
}

export function gateIsOpen(value: string | undefined, userId: string, now = Date.now()): boolean {
  if (!value) return false;
  const [expRaw, sig] = value.split(".");
  const exp = Number(expRaw);
  if (!sig || !Number.isFinite(exp) || exp <= now) return false;
  const expected = Buffer.from(mac(userId, exp), "hex");
  const given = Buffer.from(sig, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function gateLockedUntil(userId: string, now = Date.now()): number | null {
  const a = attempts.get(userId);
  return a && a.lockedUntil > now ? a.lockedUntil : null;
}

export function recordGateFailure(userId: string, now = Date.now()): { locked: boolean; lockedUntil: number | null; remaining: number } {
  const a = attempts.get(userId) ?? { fails: 0, lockedUntil: 0 };
  if (a.lockedUntil && a.lockedUntil <= now) { a.fails = 0; a.lockedUntil = 0; }
  a.fails += 1;
  if (a.fails >= GATE_MAX_FAILS) { a.lockedUntil = now + GATE_LOCK_MS; a.fails = 0; }
  attempts.set(userId, a);
  return { locked: a.lockedUntil > now, lockedUntil: a.lockedUntil > now ? a.lockedUntil : null, remaining: Math.max(0, GATE_MAX_FAILS - a.fails) };
}

export function clearGateFailures(userId: string): void {
  attempts.delete(userId);
}

export function resetGateStateForTests(): void {
  attempts.clear();
}
