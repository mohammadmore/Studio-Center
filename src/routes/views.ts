import { hasFirstLoginFile } from "../utils/firstLogin.js";
import { config } from "../config.js";
import express from "express";
import * as jalaali from "jalaali-js";
import { authGuard, clientAuthGuard, limitSettingsForClient, loginRedirect, PREVIEW_PERMS } from "../middleware/auth.js";
import { getPermissionCategories, hasPermission, landingPageFor, stripSecrets } from "../utils/authUtils.js";
import { organizations } from "../store/state.js";

const viewsRouter = express.Router();

function loginPage(req: any, res: any) {
  res.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
  if (req.user) return res.redirect(landingPageFor(req.user));
  res.render("index", { current: "index", FIRST_LOGIN: hasFirstLoginFile(), HTTPS_ONLY: config.cookieSecure });
}
viewsRouter.get("/", loginPage);

// Staff open a brand's panel exactly as the brand sees it (read only).
viewsRouter.get("/client-preview/exit", (req: any, res) => {
  if (req.session) delete req.session.preview;
  res.redirect("/client-portal");
});
viewsRouter.get("/client-preview/:orgId", (req: any, res) => {
  const staff = req.previewBy?.user || req.user;
  if (!staff) return loginRedirect(req, res);
  if (staff.role_id === "client" || !hasPermission(staff, PREVIEW_PERMS)) return res.status(403).send("عدم دسترسی");
  const org = organizations.find((o) => o.id == req.params.orgId && o.is_active !== 0);
  if (!org) return res.redirect("/client-portal");
  req.session.preview = { org_id: org.id, at: Date.now() };
  res.redirect("/client-dashboard");
});
viewsRouter.get("/index", loginPage);
viewsRouter.get("/login", loginPage);

// [path, view, permission]; a missing permission means any logged-in staff member.
const STAFF_PAGES: [string, string, string | string[] | undefined][] = [
  ["/depot", "depot", "depot"],
  ["/collections", "collections", "collections"],
  ["/archive", "archive", "archive"],
  ["/my-projects", "my-projects", undefined],
  ["/quick-fill", "quick-fill", undefined],
  ["/dashboard", "dashboard", "dashboard"],
  ["/calendar", "calendar", "calendar"],
  ["/smart-events", "smart-events", "smart-events"],
  ["/media", "media", "media"],
  ["/templates", "templates", "templates"],
  ["/organizations", "organizations", "organizations"],
  ["/client-portal", "client-portal", "client-portal"],
  ["/invoices_list", "invoices_list", "invoice"],
  ["/invoice", "invoice", "invoice"],
  ["/finance", "finance", "finance"],
  ["/add-user", "add-user", "add-user"],
  ["/leaves", "leaves", undefined],
  ["/tasks", "tasks", undefined],
  ["/team-chat", "team-chat", undefined],
  ["/payouts", "payouts", undefined],
  ["/guide", "guide", undefined],
  ["/team", "team", "team"],
  ["/audit", "audit", "audit"],
  ["/recycle_bin", "recycle_bin", "recycle_bin"],
  ["/tokens", "tokens", "tokens"],
  ["/notifications", "notifications", undefined],
  ["/requests", "requests", "requests"],
  ["/contracts", "contracts", "contracts"],
  ["/workload", "workload", "workload"],
  ["/timesheet", "timesheet", undefined],
  ["/shoots", "shoots", "shoots"],
  ["/call-sheet", "call-sheet", undefined],
  ["/brand-kit", "brand-kit", undefined],
  ["/integrations", "integrations", "integrations"],
];

for (const [route, view, perm] of STAFF_PAGES) {
  viewsRouter.get(route, authGuard(perm), (req, res) => {
    res.render(view, { current: view, uiPrefs: (req as any).account?.ui_prefs || {} });
  });
}

viewsRouter.get("/settings", authGuard("settings"), (req, res) => {
  res.render("settings", {
    current: "settings",
    permissionCategories: getPermissionCategories(),
  });
});

function nextJalaliMonth() {
  const jDate = jalaali.toJalaali(new Date());
  const nextMonth = jDate.jm === 12 ? 1 : jDate.jm + 1;
  const nextYear = jDate.jm === 12 ? jDate.jy + 1 : jDate.jy;
  return { currentYear: jDate.jy, currentMonth: jDate.jm, nextYear, nextMonth };
}

// Client pages always show the client's own organisation, whatever the URL says.
viewsRouter.get("/client-dashboard", clientAuthGuard, (req: any, res) => {
  res.render("client-dashboard", {
    current: "client-dashboard",
    query: { ...req.query, org_id: req.account.id },
    ...nextJalaliMonth(),
    orgData: stripSecrets(req.account),
  });
});
viewsRouter.get("/client-events", clientAuthGuard, (req: any, res) => {
  const org = stripSecrets(req.account);
  res.render("client-events", { org, orgData: org, current: "client-events" });
});
viewsRouter.get("/client-review", clientAuthGuard, (req: any, res) => {
  const org = stripSecrets(req.account);
  res.render("client-review", { org, orgData: org, current: "client-review" });
});

for (const view of ["client-requests", "client-files", "client-quotes"]) {
  viewsRouter.get(`/${view}`, clientAuthGuard, (req: any, res) => {
    const org = stripSecrets(req.account);
    res.render(view, { current: view, org, orgData: org });
  });
}

// Shared by staff (any brand, chosen in the page) and clients (their own brand).
for (const view of ["monthly-report", "client-brand-kit"]) {
  viewsRouter.get(`/${view}`, (req: any, res) => {
    const user = req.user;
    if (!user) return loginRedirect(req, res);
    if (user.role_id === "client") {
      limitSettingsForClient(res);
      const org = stripSecrets(req.account);
      res.locals.user = { ...user, full_name: req.account.org_name };
      return res.render(view === "client-brand-kit" ? "brand-kit" : view, { current: view, isClient: true, org, orgData: org });
    }
    if (view === "client-brand-kit") return res.redirect("/brand-kit");
    authGuard(["reports", "client-portal", "organizations", "contracts"])(req, res, () =>
      res.render(view, { current: view, isClient: false }),
    );
  });
}

/** Print-ready content report (A4, configurable letterhead, glass or plain theme). */
viewsRouter.get("/report-print", (req: any, res) => {
  const user = req.user;
  if (!user) return loginRedirect(req, res);
  if (user.role_id === "client") {
    limitSettingsForClient(res);
    return res.render("report-print", { isClient: true, clientOrgId: req.account?.id ?? null, canSaveLetterhead: false });
  }
  authGuard("reports")(req, res, () =>
    res.render("report-print", { isClient: false, clientOrgId: null, canSaveLetterhead: hasPermission(user, "settings") }),
  );
});

// Printable invoice / quote (A4 or A5, glass or plain). Clients may open only their own,
// sent documents; the data endpoint enforces that.
viewsRouter.get("/invoice-print", (req: any, res) => {
  const user = req.user;
  if (!user) return loginRedirect(req, res);
  if (user.role_id === "client") {
    limitSettingsForClient(res);
    return res.render("invoice-print", { isClient: true, canEdit: false, canSaveLetterhead: false });
  }
  authGuard("invoice")(req, res, () =>
    res.render("invoice-print", { isClient: false, canEdit: true, canSaveLetterhead: hasPermission(user, "settings") }),
  );
});


viewsRouter.get("/reports", (req: any, res, next) => {
  const user = req.user;
  if (!user) return loginRedirect(req, res);
  if (user.role_id === "client") {
    limitSettingsForClient(res);
    res.locals.user = { ...user, full_name: req.account.org_name };
    return res.render("reports", { current: "reports", isClient: true, orgData: stripSecrets(req.account) });
  }
  authGuard("reports")(req, res, () =>
    res.render("reports", { current: "reports", isClient: false }),
  );
});

export default viewsRouter;
