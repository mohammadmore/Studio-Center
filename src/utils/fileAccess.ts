import crypto from "crypto";
import { config } from "../config.js";
import { colleagues, organizations, settings, smartEventsBank, tables } from "../store/state.js";

/**
 * Who may open an uploaded file (/uploads/...):
 * - anyone with a share link that has not expired (made on purpose, for people without an account);
 * - anyone for the studio's own logo and branding (shown on the login page and in emails);
 * - every signed-in colleague;
 * - a brand only for files that belong to its own records (cards, invoices, requests, ...).
 */

const SHARE_DAYS = 7;

function signature(filename: string, expires: number) {
  return crypto.createHmac("sha256", config.sessionSecret).update(`share:${filename}:${expires}`).digest("base64url").slice(0, 32);
}

/** A link to one uploaded file that opens without an account until it expires. */
export function shareLink(filename: string, days = SHARE_DAYS) {
  const expires = Math.floor(Date.now() / 1000) + days * 86400;
  return { url: `/uploads/${filename}?s=${expires}.${signature(filename, expires)}`, expires: new Date(expires * 1000).toISOString() };
}

export function validShare(filename: string, token: unknown) {
  const m = /^(\d{9,11})\.([A-Za-z0-9_-]{32})$/.exec(String(token || ""));
  if (!m) return false;
  const expires = Number(m[1]);
  if (expires * 1000 < Date.now()) return false;
  const expected = Buffer.from(signature(filename, expires));
  const given = Buffer.from(m[2]);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

// Files a brand just uploaded (before they are saved into a request or a comment).
const recentUploads = new Map<string, { org: string; at: number }>();
const RECENT_MS = 24 * 3600 * 1000;

export function rememberClientUpload(orgId: unknown, filename: string) {
  const now = Date.now();
  for (const [k, v] of recentUploads) if (now - v.at > RECENT_MS) recentUploads.delete(k);
  recentUploads.set(filename, { org: String(orgId), at: now });
}

// The text of everything a brand can see, rebuilt at most every few seconds.
const SKIP_FOR_BRANDS = new Set([
  "roles", "colleagues", "audit_logs", "recycle_bin", "batch_operations", "tokens", "templatesData",
  "contentTemplates", "templateSuggestions", "expenses", "time_entries", "equipment", "outbox", "integrations",
  "id_counters", "tasks", "team_messages", "payouts", "push_subscriptions",
]);
const brandText = new Map<string, { at: number; text: string }>();

function textFor(orgId: string) {
  const cached = brandText.get(orgId);
  if (cached && Date.now() - cached.at < 5000) return cached.text;
  const parts: string[] = [JSON.stringify(organizations.find((o) => String(o.id) === orgId) || {})];
  for (const [name, rows] of Object.entries(tables)) {
    if (SKIP_FOR_BRANDS.has(name) || name === "organizations") continue;
    for (const row of rows) if (row && String(row.org_id) === orgId) parts.push(JSON.stringify(row));
  }
  // Shared with every brand: the events calendar, the studio's branding and the team's photos.
  parts.push(JSON.stringify(smartEventsBank), JSON.stringify(settings || {}));
  parts.push(colleagues.map((c) => c.avatar_url || "").join(" "));
  const text = parts.join("\n");
  brandText.set(orgId, { at: Date.now(), text });
  return text;
}

/** The studio's logo and branding images: needed on the login page, before anyone signs in. */
function isStudioBranding(filename: string) {
  const info = settings?.studio_info;
  return !!info && JSON.stringify(info).includes(filename);
}

export function mayReadUpload(req: any, filename: string) {
  if (req.query?.s && validShare(filename, req.query.s)) return true;
  if (isStudioBranding(filename)) return true;
  if (!req.user) return false;
  if (req.user.role_id !== "client") return true;
  const orgId = String(req.user.org_id ?? req.user.id);
  const recent = recentUploads.get(filename);
  if (recent && recent.org === orgId && Date.now() - recent.at < RECENT_MS) return true;
  return textFor(orgId).includes(filename);
}
