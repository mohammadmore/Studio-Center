import {
  effectiveAvatar,
  effectivePermissions,
  findClientOrg,
  findColleague,
  getRoleInfoForUser,
  hasPermission,
  landingPageFor,
  sessionFingerprint,
} from "../utils/authUtils.js";
import { organizations } from "../store/state.js";

/**
 * Re-validates the session against the stored account on every request, so a
 * deactivated account, a deleted organisation or a changed password ends the
 * session immediately instead of when the cookie expires.
 */
export function loadSessionUser(req: any, res: any, next: any) {
  const user = req.session?.user;
  if (!user) return next();
  const account = user.role_id === "client" ? findClientOrg(user) : findColleague(user);
  const valid =
    account &&
    account.is_active !== 0 &&
    account.is_active !== false &&
    (user.pw === undefined || user.pw === sessionFingerprint(account));
  if (!valid) {
    req.session = null;
    return next();
  }
  // The username as it is now: it may have been changed since this session began, and it
  // decides whose operations and deletions these are.
  req.user = user.role_id !== "client" && account.username && account.username !== user.username ? { ...user, username: account.username } : user;
  req.account = account;
  // Activity keeps the session alive: the cookie (7 days) is renewed at most once an hour,
  // so someone working in the panel is never logged out in the middle of their work.
  const hour = Math.floor(Date.now() / 3_600_000);
  if (req.session.h !== hour) req.session.h = hour;
  // Staff previewing a brand's panel act as that brand (read only, see apiAuthGuard).
  const preview = req.session.preview;
  if (preview && user.role_id !== "client") {
    const org = organizations.find((o) => o.id == preview.org_id && o.is_active !== 0);
    if (org && hasPermission(user, PREVIEW_PERMS)) {
      req.previewBy = { user, account };
      req.user = { id: org.id, org_id: org.id, username: org.username || "", role_id: "client", preview: true };
      req.account = org;
    } else {
      delete req.session.preview;
    }
  }
  next();
}

/** Who may open a brand's panel in preview mode. */
export const PREVIEW_PERMS = ["client-portal", "organizations"];

/** Clients only get the lists used to label content, not studio-internal settings. */
export function limitSettingsForClient(res: any) {
  const all = res.locals.settings || {};
  res.locals.settings = Object.fromEntries(
    Object.entries(all).filter(([, v]) => Array.isArray(v)).map(([k, v]) => [k, withoutPrices(v as any[])]),
  );
}

/** A settings list without the studio's prices. */
export function withoutPrices(list: any[]) {
  return list.map((i) => {
    if (!i || typeof i !== "object") return i;
    const { price, base_price, ...rest } = i;
    return rest;
  });
}

function loginRedirect(req: any, res: any) {
  res.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
  return res.redirect(`/?next=${encodeURIComponent(req.originalUrl || "/")}`);
}

export function clientAuthGuard(req: any, res: any, next: any) {
  const user = req.user;
  if (!user) return loginRedirect(req, res);
  if (user.role_id !== "client") return res.redirect(landingPageFor(user));
  const org = req.account;
  limitSettingsForClient(res);
  res.locals.user = {
    ...user,
    full_name: org.org_name || user.full_name,
    avatar_url: org.logo_url || user.avatar_url,
    role_name: "نماینده برند (کارفرما)",
  };
  next();
}

/** Guards a staff page; with `perm` it also requires that permission. */
export function authGuard(perm?: string | string[]) {
  return (req: any, res: any, next: any) => {
    const user = req.user;
    if (!user) return loginRedirect(req, res);
    if (user.role_id === "client") return res.redirect("/client-dashboard");
    if (perm && !hasPermission(user, perm)) {
      const landing = landingPageFor(user);
      if (landing !== req.path) return res.redirect(landing);
      return res.status(403).send("عدم دسترسی");
    }
    const roleInfo = getRoleInfoForUser(user);
    const colleague = req.account;
    res.locals.userPermissions = effectivePermissions(user);
    // Where "back" buttons should go: the first page this user may open.
    res.locals.landingPage = landingPageFor(user);
    res.locals.user = {
      ...user,
      full_name: colleague?.full_name || user.full_name,
      avatar_url: (colleague && effectiveAvatar(colleague)) || user.avatar_url,
      role_id: roleInfo.role_id,
      role_name: roleInfo.role_name,
    };
    next();
  };
}

const PUBLIC_API_ROUTES = ["/login", "/logout", "/check_auth"];

// Endpoints a client (brand representative) may call. Each one scopes its data to
// the client's own organisation.
const CLIENT_API_ROUTES = [
  "/logout",
  "/check_auth",
  "/get_notifications",
  "/read_notifications",
  "/push_subscription",
  "/push_test",
  "/get_smart_events_monthly",
  "/add_client_events",
  "/get_client_data",
  "/client_review",
  "/client_review_bulk",
  "/client_review_undo",
  "/revision_tags",
  "/client_todo",
  "/content_thread",
  "/security_status",
  "/twofa_setup",
  "/twofa_enable",
  "/twofa_disable",
  "/twofa_backup_codes",
  "/logout_everywhere",
  "/change_password",
  "/get_org_report",
  "/get_orgs",
  "/get_collections",
  "/get_studio_info",
  "/manage_settings",
  "/upload_init",
  "/upload_chunk",
  "/upload_status",
  "/upload_complete",
  "/upload_cancel",
  "/requests",
  "/review_detail",
  "/review_feedback",
  "/caption_review",
  "/client_deliverables",
  "/client_quotes",
  "/invoice_print_data",
  "/my_ui_prefs",
  "/contract_usage",
  "/brand_kit",
  "/monthly_report_data",
  "/ics_link",
  "/my_channels",
  "/workflow_settings",
];

export function apiAuthGuard(req: any, res: any, next: any) {
  if (PUBLIC_API_ROUTES.includes(req.path)) return next();
  // Previewing a brand's panel never changes anything on the brand's behalf.
  if (req.previewBy && !["GET", "HEAD", "OPTIONS"].includes(req.method)) {
    return res.status(403).json({ status: "error", message: "در حالت پیش‌نمایش پنل کارفرما امکان ثبت تغییر نیست." });
  }
  const user = req.user;
  if (!user) {
    return res.status(401).json({ status: "error", message: "نشست شما منقضی شده است" });
  }
  if (user.role_id === "client" && !CLIENT_API_ROUTES.includes(req.path)) {
    return res
      .status(403)
      .json({ status: "error", message: "عدم دسترسی (مخصوص استودیو)" });
  }
  next();
}

export { loginRedirect };

export function isClient(req: any) {
  return req.user?.role_id === "client";
}

/** The organisation id a client is bound to (null for staff). */
export function clientOrgId(req: any): number | null {
  return isClient(req) ? Number(req.account?.id ?? req.user.org_id ?? req.user.id) : null;
}

/**
 * Requires one of the given staff permissions. With `allowClients` a client may
 * pass as well; such handlers must scope data with clientOrgId().
 */
export function checkPermission(perm: string | string[], options: { allowClients?: boolean } = {}) {
  return (req: any, res: any, next: any) => {
    if (isClient(req)) {
      if (options.allowClients) return next();
      return res.status(403).json({ status: "error", message: "عدم دسترسی" });
    }
    if (hasPermission(req.user, perm)) return next();
    return res.status(403).json({ status: "error", message: "عدم دسترسی" });
  };
}
