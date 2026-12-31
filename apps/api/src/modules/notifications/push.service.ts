import { pool } from "../../db/pool.js";

/**
 * Web push.
 *
 * The notification itself always lands in the notification centre; the push is the second
 * channel. When the VAPID keys are absent the service reports that once and keeps working
 * in "centre only" mode, so the rest of the system never depends on the keys existing.
 */
const PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY ?? "";
const PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY ?? "";
const SUBJECT = process.env.VAPID_SUBJECT ?? "mailto:admin@tezkar.local";

let warned = false;

export function pushStatus() {
  const configured = Boolean(PUBLIC_KEY && PRIVATE_KEY);
  if (!configured && !warned) {
    warned = true;
    console.warn("[push] VAPID keys are not set: notifications are saved and shown in the centre, push is off.");
  }
  return { configured, publicKey: configured ? PUBLIC_KEY : null, subject: SUBJECT };
}

type Subscriber = { id: string; endpoint: string; p256dh: string; auth: string };

/** Send one notification to every browser the user subscribed, recording each outcome. */
export async function sendPushToUser(userId: string, notification: {
  id: string; type: string; title: string; message: string; entity_type?: string | null; entity_id?: string | null; link?: string | null;
}) {
  const status = pushStatus();
  if (!status.configured) return { sent: 0, skipped: true };
  const subscriptions = await pool.query<Subscriber>(
    "SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id=$1 AND revoked_at IS NULL",
    [userId]
  );
  if (!subscriptions.rowCount) return { sent: 0, skipped: false };

  // Resolved at run time on purpose: the package is optional, and the build must not
  // depend on it being installed before push is switched on.
  const moduleName = "web-push";
  const webpush = await import(moduleName).catch(() => null);
  if (!webpush) {
    console.warn("[push] the web-push package is not installed: push stays off until it is added.");
    return { sent: 0, skipped: true };
  }
  const client = (webpush as { default?: unknown }).default ?? webpush;
  (client as { setVapidDetails: (s: string, p: string, k: string) => void }).setVapidDetails(SUBJECT, PUBLIC_KEY, PRIVATE_KEY);

  const payload = JSON.stringify({
    title: notification.title,
    body: notification.message,
    type: notification.type,
    url: (notification as { link?: string | null }).link || linkFor(notification.entity_type, notification.entity_id)
  });

  let sent = 0;
  for (const subscription of subscriptions.rows) {
    try {
      await (client as { sendNotification: (s: unknown, p: string) => Promise<unknown> }).sendNotification(
        { endpoint: subscription.endpoint, keys: { p256dh: subscription.p256dh, auth: subscription.auth } },
        payload
      );
      sent += 1;
      await pool.query("INSERT INTO push_deliveries(subscription_id, notification_id, status) VALUES($1,$2,'SENT')", [subscription.id, notification.id]);
    } catch (error) {
      const code = (error as { statusCode?: number }).statusCode;
      const gone = code === 404 || code === 410;
      await pool.query("INSERT INTO push_deliveries(subscription_id, notification_id, status, error) VALUES($1,$2,$3,$4)", [
        subscription.id, notification.id, gone ? "GONE" : "FAILED", String((error as Error).message ?? error).slice(0, 500)
      ]);
      if (gone) await pool.query("UPDATE push_subscriptions SET revoked_at=now() WHERE id=$1", [subscription.id]);
    }
  }
  return { sent, skipped: false };
}

function linkFor(entityType?: string | null, entityId?: string | null) {
  if (!entityType) return "/notifications";
  const base: Record<string, string> = {
    order: "/orders/", delivery: "/deliveries", sample: "/samples", advance: "/advances",
    payment_request: "/payments", custody: "/custody", receipt: "/receipts", settlement: "/settlements-ledger"
  };
  const path = base[entityType];
  if (!path) return "/notifications";
  return entityId && path.endsWith("/") ? path + entityId : path;
}

/**
 * Create a notification for one user, honouring their preference for that type, and push it.
 * Every event in the system that should reach a person goes through here.
 */
export async function notifyUser(userId: string, input: {
  type: string; title: string; message: string; entityType?: string | null; entityId?: string | null; link?: string | null;
}) {
  const allowed = await pool.query(
    `SELECT COALESCE(p.enabled, t.default_enabled) AS enabled
       FROM notification_types t
       LEFT JOIN notification_preferences p ON p.type = t.code AND p.user_id = $2
      WHERE t.code = $1`,
    [input.type, userId]
  );
  if (!allowed.rowCount) throw new Error("unknown notification type: " + input.type);
  if (allowed.rows[0].enabled === false) return { created: false, pushed: 0 };
  const created = await pool.query(
    `INSERT INTO user_notifications(user_id, type, title, message, entity_type, entity_id, link)
     VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id, type, title, message, entity_type, entity_id, link`,
    [userId, input.type, input.title, input.message, input.entityType ?? null, input.entityId ?? null, input.link ?? null]
  );
  const push = await sendPushToUser(userId, created.rows[0]);
  return { created: true, notificationId: created.rows[0].id, pushed: push.sent };
}
