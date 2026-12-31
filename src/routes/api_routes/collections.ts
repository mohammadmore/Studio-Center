import express from "express";
import bcrypt from "bcryptjs";
import * as jalaali from "jalaali-js";
import {
  clientSelections,
  collections,
  contents,
  organizations,
  invoices,
} from "../../store/state.js";
import { saveDatabase } from "../../store/db.js";
import { checkPermission, clientOrgId, isClient } from "../../middleware/auth.js";
import { hasPermission, normalizePasswordInput, passwordConfirmProblem, passwordProblem, stripSecrets } from "../../utils/authUtils.js";
import { nextId, safeColor, safeUrl, toInt } from "../../utils/helpers.js";
import { findOrgByRef, moveToRecycleBin, recordBulkAdd, takeOrgRows } from "../../utils/contentUtils.js";
import { isUsernameTaken } from "./users.js";
import { clientView } from "./client.js";
import { cleanCollectionDefaults, effectiveCollectionDefaults } from "../../utils/collectionDefaults.js";

const subRouter = express.Router();

const persianDate = () =>
  new Intl.DateTimeFormat("fa-IR", { year: "numeric", month: "2-digit", day: "2-digit" }).format(
    new Date(),
  );

subRouter.get("/get_collections", (req, res) => {
  const orgId = isClient(req) ? clientOrgId(req) : req.query.org_id;
  let cols = collections;
  if (orgId) cols = cols.filter((c) => c.org_id == orgId);
  const client = isClient(req);
  const data = cols.map((c) => {
    const org = organizations.find((o) => o.id == c.org_id);
    // Default team and owners are internal to the studio.
    const { defaults, ...rest } = c;
    return {
      ...(client ? rest : { ...c, effective_defaults: effectiveCollectionDefaults(c.id) }),
      org_name: org ? org.org_name : "بدون سازمان",
      org_color: org ? org.color : "#3b82f6",
      org_logo: org ? org.logo_url : "",
    };
  });
  res.json({ status: "success", data });
});

/** The collection and every collection nested under it, at any depth. */
function descendantCollectionIds(rootId: number) {
  const ids = [rootId];
  for (let i = 0; i < ids.length && i < 10000; i++) {
    for (const c of collections) if (c.parent_id == ids[i] && !ids.includes(c.id)) ids.push(c.id);
  }
  return ids;
}

subRouter.post("/manage_collections", checkPermission("collections"), (req: any, res) => {
  const { action, id, title, org_id, cols } = req.body;
  if (action === "batch_add") {
    if (!Array.isArray(cols)) {
      return res.status(400).json({ status: "error", message: "اطلاعات نامعتبر" });
    }
    let currentId = nextId(collections);
    const added: any[] = [];
    const parents: [any, string][] = [];
    let duplicates = 0;
    let unknownOrgs = 0;
    for (const col of cols) {
      if (!col || !col.title) continue;
      let numericOrgId = null;
      const orgRef = col.org ?? col.org_username;
      if (orgRef) {
        const org = findOrgByRef(orgRef);
        if (org) numericOrgId = org.id;
        else unknownOrgs++;
      } else if (col.org_id) {
        numericOrgId = toInt(col.org_id);
      }
      const title = String(col.title).trim();
      // Importing the same file twice must not create every collection again.
      if (collections.some((c) => String(c.title).trim() === title && (c.org_id ?? null) == numericOrgId)) {
        duplicates++;
        continue;
      }
      const item: any = { id: currentId++, title, org_id: numericOrgId, parent_id: null, created_at: persianDate(), is_active: 1 };
      collections.push(item);
      added.push(item);
      if (col.parent && String(col.parent).trim()) parents.push([item, String(col.parent).trim()]);
    }
    // Parents are resolved after every row exists, so a parent may come later in the file.
    for (const [item, parentTitle] of parents) {
      const parent =
        collections.find((c) => c !== item && String(c.title).trim() === parentTitle && (c.org_id ?? null) == (item.org_id ?? null)) ||
        collections.find((c) => c !== item && String(c.title).trim() === parentTitle);
      if (parent) item.parent_id = parent.id;
    }
    recordBulkAdd(req.user, "collections", added, "ورود گروهی مجموعه‌ها (اکسل)", (c) => c.title);
    saveDatabase();
    return res.json({
      status: "success",
      added: added.length,
      duplicates,
      message:
        `${added.length.toLocaleString("fa-IR")} مجموعه اضافه شد` +
        (duplicates ? `؛ ${duplicates.toLocaleString("fa-IR")} مورد تکراری بود و دوباره اضافه نشد` : "") +
        (unknownOrgs ? `؛ برند ${unknownOrgs.toLocaleString("fa-IR")} ردیف پیدا نشد و بدون برند ثبت شد` : ""),
    });
  }
  if (action === "add") {
    if (!title || typeof title !== "string" || !title.trim()) {
      return res.status(400).json({ status: "error", message: "عنوان مجموعه الزامی است" });
    }
    const parentId = req.body.parent_id ? toInt(req.body.parent_id) : null;
    if (parentId && !collections.some((c) => c.id === parentId)) {
      return res.status(400).json({ status: "error", message: "مجموعه والد پیدا نشد" });
    }
    const item = {
      id: nextId(collections),
      title: title.trim(),
      org_id: org_id ? toInt(org_id) : null,
      parent_id: parentId,
      created_at: persianDate(),
      is_active: 1,
    } as any;
    const defaults = cleanCollectionDefaults(req.body.defaults);
    if (defaults) item.defaults = defaults;
    collections.push(item);
    saveDatabase();
    return res.json({ status: "success", message: "مجموعه اضافه شد", data: item });
  }
  if (action === "edit") {
    const col = collections.find((c) => c.id == id);
    if (!col) return res.status(404).json({ status: "error", message: "مجموعه یافت نشد" });
    const { parent_id } = req.body;
    if (title) col.title = String(title);
    if (req.body.defaults !== undefined) {
      const defaults = cleanCollectionDefaults(req.body.defaults);
      if (defaults) col.defaults = defaults;
      else delete col.defaults;
    }
    if (parent_id !== undefined) {
      const parentId = parent_id ? toInt(parent_id) : null;
      // A collection can't become its own (grand)parent.
      let cursor = parentId;
      for (let depth = 0; cursor && depth < 100; depth++) {
        if (cursor == col.id) {
          return res.status(400).json({ status: "error", message: "مجموعه والد نامعتبر است" });
        }
        cursor = collections.find((c) => c.id == cursor)?.parent_id ?? null;
      }
      col.parent_id = parentId;
    }
    if (org_id !== undefined) {
      const parsedOrgId = org_id ? toInt(org_id) : null;
      col.org_id = parsedOrgId;
      contents.forEach((c) => {
        if (c.collection_id == col.id) c.org_id = parsedOrgId;
      });
    }
    saveDatabase();
    return res.json({ status: "success", message: "مجموعه ویرایش شد" });
  }
  if (action === "archive" || action === "restore") {
    const col = collections.find((c) => c.id == id);
    if (!col) return res.status(404).json({ status: "error", message: "مجموعه یافت نشد" });
    // An archived collection hides all of its content; restoring brings it back as it was.
    col.status = action === "archive" ? "archived" : "active";
    saveDatabase();
    return res.json({
      status: "success",
      message: action === "archive" ? "مجموعه آرشیو شد" : "مجموعه بازگردانی شد",
    });
  }
  if (action === "delete") {
    const col = collections.find((c) => c.id == id);
    if (!col) return res.status(404).json({ status: "error", message: "مجموعه یافت نشد" });
    // A folder goes to the recycle bin with everything inside it, and comes back the same way.
    const subIds = descendantCollectionIds(col.id).filter((cid) => cid !== col.id);
    const allIds = new Set([col.id, ...subIds]);
    const relatedCollections = collections.filter((c) => subIds.includes(c.id));
    const relatedContents = contents.filter((c) => c.collection_id != null && allIds.has(Number(c.collection_id)));
    const binId = moveToRecycleBin("collections", col, col.title || "مجموعه", req.user, {
      related_collections: relatedCollections,
      related_contents: relatedContents,
    });
    for (let i = collections.length - 1; i >= 0; i--) if (allIds.has(collections[i].id)) collections.splice(i, 1);
    const contentIds = new Set(relatedContents.map((c) => c.id));
    for (let i = contents.length - 1; i >= 0; i--) if (contentIds.has(contents[i].id)) contents.splice(i, 1);
    saveDatabase();
    const parts = [];
    if (subIds.length) parts.push(`${subIds.length.toLocaleString("fa-IR")} زیرمجموعه`);
    if (relatedContents.length) parts.push(`${relatedContents.length.toLocaleString("fa-IR")} محتوا`);
    return res.json({
      status: "success",
      message: "مجموعه" + (parts.length ? ` همراه با ${parts.join(" و ")}` : "") + " به سطل زباله منتقل شد",
      bin_id: binId,
      removed_collections: subIds.length,
      removed_contents: relatedContents.length,
    });
  }
  res.status(400).json({ status: "error", message: "عملیات نامعتبر" });
});

export function isInactive(o: any) {
  return o?.is_active === 0 || o?.is_active === false || o?.is_active === "0" || o?.is_active === "false";
}

const PUBLIC_ORG_FIELDS = ["id", "org_name", "industry", "logo_url", "color", "is_active"];

subRouter.get("/get_orgs", (req: any, res) => {
  // Same rule as the organisations page: only an organisation switched off is left out.
  let list = organizations.filter((o) => !isInactive(o));
  if (isClient(req)) {
    list = list.filter((o) => o.id == clientOrgId(req));
  }
  // Contact details and login names are only for organisation managers.
  const full = !isClient(req) && hasPermission(req.user, ["organizations", "invoice", "client-portal", "reports", "media"]);
  const data = list.map((o) =>
    full
      ? stripSecrets(o)
      : Object.fromEntries(PUBLIC_ORG_FIELDS.map((k) => [k, o[k]])),
  );
  res.json({ status: "success", data });
});

subRouter.get(
  "/manage_orgs",
  checkPermission("organizations"),
  (req, res) => {
    const now = jalaali.toJalaali(new Date());
    let currentYear = now.jy;
    let currentMonth = now.jm;
    let nextMonth = currentMonth + 1;
    let nextYear = currentYear;
    if (nextMonth > 12) {
      nextMonth = 1;
      nextYear++;
    }
    const safeData = organizations.map((o) => {
      const safeO: any = stripSecrets(o);
      const currentSelection = clientSelections.find(
        (cs) =>
          cs.org_id == o.id &&
          cs.year == currentYear &&
          cs.month == currentMonth,
      );
      const nextSelection = clientSelections.find(
        (cs) =>
          cs.org_id == o.id && cs.year == nextYear && cs.month == nextMonth,
      );
      safeO.current_month_locked = currentSelection
        ? currentSelection.is_final
        : false;
      safeO.next_month_locked = nextSelection ? nextSelection.is_final : false;
      return safeO;
    });
    res.json({ status: "success", data: safeData });
  },
);

const ORG_FIELDS = [
  "org_name",
  "industry",
  "logo_url",
  "color",
  "contact_name",
  "phone_number",
  "has_telegram",
  "telegram_number",
  "extra_phones",
  "emails",
  "addresses",
];

function buildOrg(input: any, id: number) {
  const password = typeof input.password === "string" ? normalizePasswordInput(input.password) : "";
  return {
    id,
    org_name: input.org_name || "بدون نام",
    industry: input.industry || "سایر",
    logo_url: safeUrl(input.logo_url),
    color: safeColor(input.color),
    contact_name: input.contact_name || "",
    phone_number: input.phone_number || "",
    has_telegram: input.has_telegram || false,
    telegram_number: input.telegram_number || "",
    extra_phones: input.extra_phones || [],
    emails: input.emails || [],
    addresses: input.addresses || [],
    username: String(input.username || "").trim(),
    passwordHash: password ? bcrypt.hashSync(password, 10) : "",
    is_active: 1,
  };
}

subRouter.post("/manage_orgs", checkPermission("organizations"), (req: any, res) => {
  const { action, id, username, password, orgs } = req.body;
  const pw = typeof password === "string" ? normalizePasswordInput(password) : "";
  if (action === "batch_add") {
    if (!Array.isArray(orgs)) {
      return res.status(400).json({ status: "error", message: "اطلاعات نامعتبر" });
    }
    let currentId = nextId(organizations);
    let skipped = 0;
    const added: any[] = [];
    for (const org of orgs) {
      const orgPw = typeof org?.password === "string" ? normalizePasswordInput(org.password) : "";
      const sameName = org?.org_name && organizations.some((o) => String(o.org_name).trim() === String(org.org_name).trim());
      if (!org || sameName || (org.username && isUsernameTaken(String(org.username))) || (orgPw && !!passwordProblem(orgPw, org?.username))) {
        skipped++;
        continue;
      }
      const item = buildOrg(org, currentId++);
      organizations.unshift(item);
      added.push(item);
    }
    recordBulkAdd(req.user, "organizations", added, "ورود گروهی سازمان‌ها (اکسل)", (o) => o.org_name);
    saveDatabase();
    return res.json({
      status: "success",
      message: skipped
        ? `سازمان‌ها اضافه شدند (${skipped} ردیف به دلیل نام یا نام کاربری تکراری یا رمز ضعیف — کمتر از ۸ کاراکتر یا بیش از حد ساده — رد شد)`
        : "سازمان‌ها با موفقیت اضافه شدند",
    });
  }
  if (action === "add") {
    if (username && isUsernameTaken(String(username))) {
      return res.status(400).json({ status: "error", message: "این نام کاربری قبلا ثبت شده است." });
    }
    const pwProblem = pw ? passwordProblem(pw, username) || passwordConfirmProblem(req.body) : null;
    if (pwProblem) {
      return res.status(400).json({ status: "error", message: pwProblem });
    }
    organizations.unshift(buildOrg(req.body, nextId(organizations)));
    saveDatabase();
    return res.json({ status: "success" });
  }
  const org = organizations.find((o) => o.id == id);
  if (!org) return res.status(404).json({ status: "error", message: "سازمان یافت نشد" });
  if (action === "delete") {
    // The organisation's content goes to the recycle bin with it, so restoring brings it back.
    const related = contents.filter((c) => c.org_id == org.id);
    const binId = moveToRecycleBin("organizations", org, org.org_name || "سازمان", req.user, {
      related_contents: related,
      related_rows: takeOrgRows(org.id),
    });
    // Invoices stay (they are the studio's accounts), with the name they were issued to.
    for (const inv of invoices) if (inv.org_id == org.id) inv.org_name = org.org_name;
    organizations.splice(organizations.indexOf(org), 1);
    for (let i = contents.length - 1; i >= 0; i--) {
      if (contents[i].org_id == org.id) contents.splice(i, 1);
    }
    saveDatabase();
    return res.json({ status: "success", message: "به سطل زباله منتقل شد", bin_id: binId });
  }
  if (action === "toggle_active") {
    const active = req.body.is_active;
    org.is_active = active === true || active === 1 || active === "1" ? 1 : 0;
    saveDatabase();
    return res.json({ status: "success" });
  }
  if (action === "edit") {
    // Everything is checked first, so a refused form changes nothing.
    const newUsername = username === undefined ? org.username || "" : String(username).trim();
    if (newUsername && newUsername !== (org.username || "") && isUsernameTaken(newUsername, { orgId: org.id })) {
      return res.status(400).json({ status: "error", message: "این نام کاربری قبلا ثبت شده است." });
    }
    const pwProblem = pw ? passwordProblem(pw, newUsername) || passwordConfirmProblem(req.body) : null;
    if (pwProblem) return res.status(400).json({ status: "error", message: pwProblem });
    if (username !== undefined) org.username = newUsername;
    if (pw) org.passwordHash = bcrypt.hashSync(pw, 10);
    for (const field of ORG_FIELDS) {
      const value = req.body[field];
      if (value === undefined) continue;
      // Empty name / logo / color in the form mean "unchanged".
      if (["org_name", "logo_url", "color"].includes(field) && !value) continue;
      org[field] = field === "color" ? safeColor(value) : field === "logo_url" ? safeUrl(value) : value;
    }
    saveDatabase();
    return res.json({ status: "success" });
  }
  res.status(400).json({ status: "error", message: "عملیات نامعتبر" });
});

subRouter.get("/get_org_report", checkPermission("reports", { allowClients: true }), (req, res) => {
  const org_id = isClient(req) ? clientOrgId(req) : req.query.org_id;
  const start_date = req.query.start_date;
  const end_date = req.query.end_date;
  const col_id = req.query.col_id;
  const status_filter = req.query.status;
  const platform_filter = req.query.platform;
  const no_time_limit = req.query.no_time_limit;
  if (!org_id)
    return res.json({ status: "error", message: "org_id is required" });
  const org = organizations.find((o) => o.id == org_id);
  if (!org)
    return res.json({ status: "error", message: "Organization not found" });
  let orgContents = contents
    .filter((c) => c.org_id == org_id)
    // Internal notes, stage plans and history stay inside the studio.
    .map((c) => (isClient(req) ? clientView(c) : { ...c }));
  if (col_id) {
    orgContents = orgContents.filter((c) => c.collection_id == col_id);
  }
  if (status_filter) {
    orgContents = orgContents.filter(
      (c) => (c.status || "raw") === status_filter,
    );
  }
  if (platform_filter) {
    orgContents = orgContents.filter(
      (c) =>
        c.publish_platforms && c.publish_platforms.includes(platform_filter),
    );
  }
  if (no_time_limit !== "true") {
    if (start_date) {
      orgContents = orgContents.filter(
        (c) => c.publish_date && c.publish_date >= start_date,
      );
    }
    if (end_date) {
      orgContents = orgContents.filter(
        (c) => c.publish_date && c.publish_date <= end_date,
      );
    }
  }
  const typeCounts: Record<string, number> = {};
  const statusCounts: Record<string, number> = {};
  const platformCounts: Record<string, number> = {};
  let total_components = 0;
  let stats_counted_length = 0;
  // Work on copies: the report adds display fields (and the "(تکرار)" suffix) that must not
  // be written back into the stored cards.
  orgContents = orgContents.map((c) => ({ ...c, status_label: REPORT_STATUS_LABELS[c.status || "raw"] || c.status || REPORT_STATUS_LABELS.raw }));
  orgContents.forEach((c) => {
    if (c.is_recurrence_instance) {
      if (!c.title.includes(" (تکرار)"))
        c.title += " (تکرار)";
    }
    const skipStats = c.is_recurrence_instance && c.count_in_stats === false;
    if (!skipStats) {
      stats_counted_length++;
      if (c.content_type)
        typeCounts[c.content_type] = (typeCounts[c.content_type] || 0) + 1;
      const s = c.status_label;
      statusCounts[s] = (statusCounts[s] || 0) + 1;
      if (c.publish_platforms) {
        c.publish_platforms.forEach((p: any) => {
          platformCounts[p] = (platformCounts[p] || 0) + 1;
        });
      }
      const comps = c.components_count || {};
      let cCount = 0;
      for (let k in comps) cCount += comps[k];
      if (cCount === 0) cCount = 1;
      total_components += cCount;
    }
    const comps2 = c.components_count || {};
    let cCount2 = 0;
    for (let k in comps2) cCount2 += comps2[k];
    if (cCount2 === 0) cCount2 = 1;
    c.total_components = cCount2;
  });
  res.json({
    status: "success",
    organization: stripSecrets(org),
    contents: orgContents,
    stats: {
      typeCounts,
      statusCounts,
      platformCounts,
      total_contents: stats_counted_length,
      total_components,
    },
  });
});

/** Persian names of the content statuses, as shown in reports. */
const REPORT_STATUS_LABELS: Record<string, string> = {
  raw: "ایده",
  todo: "در صف انتظار",
  doing: "در حال تولید",
  in_progress: "در حال تولید",
  review: "ارزیابی استودیو",
  client_review: "ارزیابی کارفرما",
  needs_revision: "نیاز به اصلاح",
  done: "تولید کامل",
  approved_by_client: "تاییدشده‌ی کارفرما",
  ready_to_publish: "در نوبت انتشار",
  scheduled: "زمان‌بندی شده",
  published: "منتشر شده",
  archived: "آرشیو شده",
};

export default subRouter;
