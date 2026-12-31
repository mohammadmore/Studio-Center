import webpush from "web-push";
import { colleagues, push_subscriptions } from "../store/state.js";
import { saveDatabase, withStorageLock } from "../store/db.js";
import { isAdmin } from "./authUtils.js";
import { nextId } from "./helpers.js";
import { getIntegrationConfig } from "./notifiers.js";
import { decryptSecret, encryptSecret } from "./secrets.js";
import { config } from "../config.js";

/**
 * Notifications on the phone and the desktop, also while the site is closed (Web Push).
 * Each browser that switched them on is one row; the messages go through the browser
 * maker's push service (Google, Mozilla, Apple, Microsoft).
 */

const MAX_DEVICES = 10;
const TIMEOUT_MS = 10_000;

// The server posts to the address a browser gave it, so only the real push services are accepted.
const PUSH_HOSTS = /^(fcm\.googleapis\.com|android\.googleapis\.com|([a-z0-9-]+\.)*push\.services\.mozilla\.com|([a-z0-9-]+\.)*push\.apple\.com|([a-z0-9-]+\.)*notify\.windows\.com)$/i;

export function validSubscription(s: any) {
  if (!s || typeof s.endpoint !== "string" || s.endpoint.length > 2000) return false;
  if (typeof s.keys?.p256dh !== "string" || typeof s.keys?.auth !== "string" || s.keys.p256dh.length > 200 || s.keys.auth.length > 100) return false;
  try {
    const url = new URL(s.endpoint);
    return url.protocol === "https:" && !url.port && PUSH_HOSTS.test(url.hostname);
  } catch {
    return false;
  }
}

/** The key pair this studio signs its messages with; made once, kept with the other channel secrets. */
export function vapidKeys(): { publicKey: string; privateKey: string } | null {
  const stored = getIntegrationConfig().vapid;
  const privateKey = stored ? decryptSecret(stored.private_key) : "";
  return stored?.public_key && privateKey ? { publicKey: stored.public_key, privateKey } : null;
}

export async function ensureVapidKeys() {
  const have = vapidKeys();
  if (have) return have;
  return withStorageLock(() => {
    const again = vapidKeys();
    if (again) return again;
    const fresh = webpush.generateVAPIDKeys();
    getIntegrationConfig().vapid = { public_key: fresh.publicKey, private_key: encryptSecret(fresh.privateKey) };
    // Devices were registered with the old key, if there ever was one.
    push_subscriptions.length = 0;
    saveDatabase();
    return fresh;
  });
}

export function saveSubscription(owner: string, sub: any, device: string) {
  const row = push_subscriptions.find((s) => s.endpoint === sub.endpoint);
  const fields = { owner, endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }, device: device.slice(0, 200) };
  if (row) Object.assign(row, fields);
  else push_subscriptions.push({ id: nextId(push_subscriptions), ...fields, created_at: new Date().toISOString() });
  const mine = push_subscriptions.filter((s) => s.owner === owner);
  for (const old of mine.slice(0, Math.max(0, mine.length - MAX_DEVICES))) push_subscriptions.splice(push_subscriptions.indexOf(old), 1);
}

/** Whose devices a notification goes to. */
export function pushOwners(n: any): string[] {
  const active = (c: any) => c.is_active !== 0 && c.is_active !== false;
  if (n.role_target === "admin") return colleagues.filter((c) => active(c) && isAdmin(c)).map((c) => `user:${c.id}`);
  if (n.role_target === "colleague") {
    return colleagues.filter((c) => active(c) && (n.user_id == null || c.id == n.user_id)).map((c) => `user:${c.id}`);
  }
  if (n.role_target === "client" && n.user_id != null) return [`org:${n.user_id}`];
  return [];
}

type Sender = (sub: any, payload: string) => Promise<unknown>;
let sender: Sender | null = null;
/** Tests replace the network call. */
export function setPushSender(fn: Sender | null) {
  sender = fn;
}

function defaultSender(): Sender | null {
  const keys = vapidKeys();
  if (!keys) return null;
  const base = String(getIntegrationConfig().base_url || "");
  // The push services want a contact for the sender: the site's own address, nothing personal.
  const subject = /^https:\/\//.test(base) ? base : "https://localhost";
  return (sub, payload) =>
    webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, payload, {
      vapidDetails: { subject, publicKey: keys.publicKey, privateKey: keys.privateKey },
      TTL: 2 * 86400,
      timeout: TIMEOUT_MS,
    });
}

/** Sends to the given owners' devices; devices that are gone are forgotten. */
export async function sendPush(owners: string[], message: { title: string; body: string; link?: string; tag?: string }) {
  const devices = push_subscriptions.filter((s) => owners.includes(s.owner));
  const send = devices.length ? sender || defaultSender() : null;
  if (!send) return { sent: 0, failed: 0, error: "" };
  const link = String(message.link || "/notifications");
  const payload = JSON.stringify({
    title: String(message.title || "").slice(0, 120),
    body: String(message.body || "").slice(0, 400),
    url: config.basePath + (link.startsWith("/") ? link : "/" + link),
    tag: message.tag,
  });
  let sent = 0;
  let error = "";
  const gone: string[] = [];
  await Promise.all(
    devices.map(async (d) => {
      try {
        await send(d, payload);
        sent++;
      } catch (e: any) {
        if (e?.statusCode === 404 || e?.statusCode === 410) gone.push(d.endpoint);
        error = String(e?.body || e?.message || e).slice(0, 200);
      }
    }),
  );
  if (gone.length) {
    await withStorageLock(() => {
      for (const endpoint of gone) {
        const i = push_subscriptions.findIndex((s) => s.endpoint === endpoint);
        if (i !== -1) push_subscriptions.splice(i, 1);
      }
      saveDatabase();
    });
  }
  return { sent, failed: devices.length - sent, error };
}

/** Called for every in-app notification, after it was stored. */
export function dispatchPush(n: any) {
  const owners = pushOwners(n);
  if (!push_subscriptions.some((s) => owners.includes(s.owner))) return;
  sendPush(owners, { title: n.title, body: n.description, link: n.link, tag: n.type && n.target_id ? `${n.type}-${n.target_id}` : undefined }).catch((e) =>
    console.error("Push failed:", e?.message || e),
  );
}
