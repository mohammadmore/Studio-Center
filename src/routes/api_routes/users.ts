import express from "express";
import bcrypt from "bcryptjs";
import { forgetFirstPassword } from "../../utils/firstLogin.js";
import { colleagues, organizations, roles } from "../../store/state.js";
import { saveDatabase } from "../../store/db.js";
import { checkPermission } from "../../middleware/auth.js";
import { effectiveAvatar, getRoleInfoForUser, hasPermission, isAdmin, normalizePasswordInput, passwordConfirmProblem, passwordProblem, sessionFingerprint, stripSecrets } from "../../utils/authUtils.js";
import { nextId, safeUrl, sanitizeIcon, toInt } from "../../utils/helpers.js";
import { isColleagueNameTaken, renameColleague, sameName } from "../../utils/colleagueRename.js";
import { moveToRecycleBin } from "../../utils/contentUtils.js";

const subRouter = express.Router();

const ADMIN_ROLE_ID = 1;
/** The account created at install; it cannot be deleted. */
const SYSTEM_ACCOUNT_ID = 1;
const DEFAULT_ROLE_ID = 3;

/** The role of someone added without one: the usual default, else the first ordinary role; 0 (no access) if there is none. */
function defaultRoleId() {
  const ordinary = roles.filter((r) => !roleGrantsAdmin(r.id));
  return (ordinary.find((r) => r.id == DEFAULT_ROLE_ID) || ordinary[0])?.id ?? 0;
}
// Empty: the pages draw an initials avatar when a colleague has no picture.
const DEFAULT_AVATAR = "";

function fail(res: any, status: number, message: string) {
  return res.status(status).json({ status: "error", message });
}

export function isUsernameTaken(username: string, except?: { colleagueId?: any; orgId?: any }) {
  const wanted = username.trim().toLowerCase();
  if (!wanted) return false;
  const same = (u: unknown) => typeof u === "string" && u.trim().toLowerCase() === wanted;
  return (
    colleagues.some((c) => same(c.username) && c.id != except?.colleagueId) ||
    organizations.some((o) => same(o.username) && o.id != except?.orgId)
  );
}

function roleGrantsAdmin(roleId: any) {
  if (roleId == ADMIN_ROLE_ID) return true;
  const role = roles.find((r) => r.id == roleId);
  return Array.isArray(role?.permissions) && role.permissions.includes("admin");
}

function passwordMatchesSync(account: any, typed: unknown) {
  if (typeof typed !== "string" || !typed) return false;
  return [...new Set([normalizePasswordInput(typed), typed.trim()])].some((p) => bcrypt.compareSync(p, account.passwordHash));
}

function withRoleName(c: any) {
  const role = roles.find((r) => r.id == c?.role_id);
  const { saved_views, running_timer, hourly_cost, quick_fill, ...safe } = stripSecrets(c) as any;
  return { ...safe, avatar_url: effectiveAvatar(c), role_name: role ? role.name : "کارشناس" };
}

/** One spelling for the work types (older forms were saved without the half-space). */
export function normalizeWorkType(v: string) {
  const plain = v.replace(/\u200c/g, "").trim();
  if (plain === "تماموقت (حضوری)") return "تمام‌وقت (حضوری)";
  if (plain === "پارهوقت / ریموت") return "پاره‌وقت / ریموت";
  return v;
}

function profileFields(body: any) {
  const fields: Record<string, any> = {};
  const map: [string, string[]][] = [
    ["phone", ["phone"]],
    ["email", ["email"]],
    ["portfolio", ["portfolio"]],
    ["work_type", ["workType", "work_type"]],
    ["capacity", ["capacity"]],
    ["start_date", ["startDate", "start_date"]],
    ["shaba", ["shaba"]],
    ["gender", ["gender"]],
  ];
  for (const [field, keys] of map) {
    const key = keys.find((k) => body[k] !== undefined);
    if (key) fields[field] = body[key];
  }
  if (typeof fields.work_type === "string") fields.work_type = normalizeWorkType(fields.work_type);
  // "۱۲" typed with the Persian keyboard is 12 (it was stored as text and later read as no capacity).
  if (fields.capacity !== undefined) fields.capacity = fields.capacity === "" || fields.capacity === null ? "" : toInt(fields.capacity) ?? "";
  return fields;
}

/** Shared by "add" in /manage_users and /save_user. */
function createColleague(req: any, res: any) {
  const body = req.body;
  const password = typeof body.password === "string" ? normalizePasswordInput(body.password) : "";
  const username = String(body.username || body.email || `user_${Date.now()}`).trim();
  if (isUsernameTaken(username)) return fail(res, 400, "این نام کاربری قبلا ثبت شده است.");
  if (password) {
    const problem = passwordProblem(password, username) || passwordConfirmProblem(body);
    if (problem) return fail(res, 400, problem);
  }
  const roleId = toInt(body.role_id) ?? defaultRoleId();
  if (roleId && !roles.some((r) => r.id == roleId)) return fail(res, 400, "نقش انتخاب‌شده وجود ندارد.");
  if (roleGrantsAdmin(roleId) && !isAdmin(req.user)) {
    return fail(res, 403, "فقط مدیر کل می‌تواند نقش مدیریتی اختصاص دهد.");
  }
  const profile = profileFields(body);
  colleagues.push({
    id: nextId(colleagues),
    username,
    passwordHash: password ? bcrypt.hashSync(password, 10) : "",
    full_name: String(body.full_name || body.fullName || "").trim() || "همکار جدید",
    role_id: roleId,
    phone: "",
    email: "",
    portfolio: "",
    work_type: "تمام‌وقت (حضوری)",
    capacity: "",
    start_date: "",
    shaba: "",
    ...profile,
    is_active: 1,
    avatar_url: safeUrl(body.avatar_url) || DEFAULT_AVATAR,
    status: "active",
  });
  saveDatabase();
  res.json({ status: "success", message: "حساب کاربری با موفقیت ساخته شد" });
}

subRouter.get("/manage_roles", checkPermission("manage_roles"), (req, res) => {
  res.json({ status: "success", data: roles });
});

subRouter.post("/manage_roles", checkPermission("manage_roles"), (req: any, res) => {
  const { action, id, name, permissions } = req.body;
  const perms = Array.isArray(permissions)
    ? permissions.filter((p) => typeof p === "string")
    : undefined;
  // Only an administrator may create or extend a role with full access.
  if (perms?.includes("admin") && !isAdmin(req.user)) {
    return fail(res, 403, "فقط مدیر کل می‌تواند دسترسی کامل اعطا کند.");
  }
  // Someone who manages roles cannot hand out (or give themselves) access they do not have.
  const beyondOwn = (current: unknown) => {
    if (isAdmin(req.user) || !perms) return false;
    const had = Array.isArray(current) ? current : [];
    return perms.some((p) => !had.includes(p) && !hasPermission(req.user, p));
  };
  const BEYOND_OWN = "فقط دسترسی‌هایی را می‌توانید بدهید که خودتان دارید.";
  if (action === "add") {
    if (beyondOwn([])) return fail(res, 403, BEYOND_OWN);
    if (!name || typeof name !== "string") return fail(res, 400, "نام نقش الزامی است");
    roles.push({
      id: nextId(roles),
      name: name.trim(),
      permissions: perms || [],
      icon: sanitizeIcon(req.body.icon),
      default_male_avatar: safeUrl(req.body.default_male_avatar),
      default_female_avatar: safeUrl(req.body.default_female_avatar),
    });
    saveDatabase();
    return res.json({ status: "success", message: "نقش جدید اضافه شد" });
  }
  if (action === "edit") {
    if (id == ADMIN_ROLE_ID) return fail(res, 403, "نقش سیستمی مدیر کل قابل ویرایش نیست");
    const role = roles.find((r) => r.id == id);
    if (!role) return fail(res, 404, "نقش پیدا نشد");
    if (roleGrantsAdmin(role.id) && !isAdmin(req.user)) {
      return fail(res, 403, "فقط مدیر کل می‌تواند این نقش را ویرایش کند.");
    }
    if (!isAdmin(req.user) && perms && getRoleInfoForUser(req.user).role_id == role.id) {
      return fail(res, 403, "دسترسی‌های نقش خودتان را فقط مدیر کل می‌تواند تغییر دهد.");
    }
    if (beyondOwn(role.permissions)) return fail(res, 403, BEYOND_OWN);
    if (name) role.name = String(name).trim();
    if (perms) role.permissions = perms;
    if (req.body.icon !== undefined) role.icon = sanitizeIcon(req.body.icon);
    if (req.body.default_male_avatar !== undefined) role.default_male_avatar = safeUrl(req.body.default_male_avatar);
    if (req.body.default_female_avatar !== undefined) role.default_female_avatar = safeUrl(req.body.default_female_avatar);
    saveDatabase();
    return res.json({ status: "success", message: "نقش به‌روزرسانی شد" });
  }
  if (action === "delete") {
    if (id == ADMIN_ROLE_ID) return fail(res, 400, "شما نمی‌توانید نقش مدیر کل را حذف کنید");
    const idx = roles.findIndex((r) => r.id == id);
    if (idx === -1) return fail(res, 404, "نقش پیدا نشد");
    if (roleGrantsAdmin(roles[idx].id) && !isAdmin(req.user)) {
      return fail(res, 403, "فقط مدیر کل می‌تواند این نقش را حذف کند.");
    }
    const role = roles[idx];
    roles.splice(idx, 1);
    const fallback = defaultRoleId();
    const moved: number[] = [];
    colleagues.forEach((c) => {
      if (c.role_id == id) {
        c.role_id = fallback;
        moved.push(c.id);
      }
    });
    const binId = moveToRecycleBin("roles", role, role.name || "نقش", req.user, {
      moved_colleague_ids: moved,
    });
    saveDatabase();
    return res.json({ status: "success", message: "نقش حذف شد", bin_id: binId });
  }
  if (action === "reorder") {
    const index = roles.findIndex((r) => r.id == id);
    const target =
      req.body.direction === "up" ? index - 1 : req.body.direction === "down" ? index + 1 : -1;
    if (index === -1 || target < 0 || target >= roles.length) {
      return fail(res, 400, "امکان جابه‌جایی وجود ندارد");
    }
    [roles[index], roles[target]] = [roles[target], roles[index]];
    saveDatabase();
    return res.json({ status: "success" });
  }
  return fail(res, 400, "عملیات نامعتبر");
});

subRouter.get("/get_roles", (req, res) => {
  const mappedRoles = roles.map((r) => ({
    id: r.id,
    name: r.name,
    role_name: r.name,
    permissions: r.permissions,
    icon: r.icon || "",
  }));
  res.json({ status: "success", roles: mappedRoles, data: mappedRoles });
});

subRouter.get("/manage_users", checkPermission(["add-user", "team"]), (req, res) => {
  const includeInactive = req.query.include_inactive === "1" || req.query.all === "1";
  const mapped = colleagues
    .filter((c) => (includeInactive ? true : c.is_active !== 0))
    .map(withRoleName);
  res.json({ status: "success", data: mapped, users: mapped });
});

subRouter.post("/manage_users", checkPermission("add-user"), (req: any, res) => {
  const { action, id } = req.body;
  const idx = colleagues.findIndex((c) => c.id == id);
  const target = idx === -1 ? null : colleagues[idx];
  const actorIsAdmin = isAdmin(req.user);
  const targetIsAdmin = target ? getRoleInfoForUser(target).permissions.includes("admin") : false;

  if (action === "restore" || action === "activate" || action === "delete") {
    if (!target) return fail(res, 404, "کاربر یافت نشد");
    if (targetIsAdmin && !actorIsAdmin) return fail(res, 403, "شما مجاز به تغییر حساب مدیر کل نیستید");
    if (action === "delete") {
      if (target.id == SYSTEM_ACCOUNT_ID) return fail(res, 400, "حساب مدیر کل قابل حذف نیست");
      if (req.user.id == target.id) return fail(res, 400, "شما نمی‌توانید حساب کاربری خود را غیرفعال کنید");
      target.is_active = 0;
      target.status = "inactive";
      saveDatabase();
      return res.json({ status: "success", message: "کاربر غیرفعال شد" });
    }
    target.is_active = 1;
    target.status = "active";
    saveDatabase();
    return res.json({ status: "success", message: "حساب همکار با موفقیت فعال گردید" });
  }

  if (action === "edit") {
    if (!target) return fail(res, 404, "کاربر یافت نشد");
    if (targetIsAdmin && !actorIsAdmin) return fail(res, 403, "شما مجاز به ویرایش اطلاعات مدیر کل نیستید");
    const { full_name, fullName, username, password, role_id, avatar_url } = req.body;
    // Everything is checked first, so a refused form changes nothing.
    const newUsername = String(username ?? "").trim() || target.username;
    if (newUsername !== target.username && isUsernameTaken(newUsername, { colleagueId: target.id })) {
      return fail(res, 400, "این نام کاربری قبلا ثبت شده است.");
    }
    const newName = String(full_name || fullName || "").trim() || target.full_name;
    if (!sameName(newName, target.full_name) && isColleagueNameTaken(newName, target.id)) {
      return fail(res, 400, "همکار دیگری با همین نام هست؛ برای اینکه کارتابل‌ها قاطی نشود نام متفاوتی بنویسید.");
    }
    const pw = password ? normalizePasswordInput(password) : "";
    if (password) {
      const problem = passwordProblem(pw, newUsername) || passwordConfirmProblem(req.body);
      if (problem) return fail(res, 400, problem);
      // Your own password is only changed by someone who knows it (not whoever finds this browser open).
      if (req.user.id == target.id && target.passwordHash && !passwordMatchesSync(target, req.body.current_password)) {
        return res.status(400).json({ status: "error", code: "current_password", message: "رمز فعلی خودتان را درست وارد کنید." });
      }
    }
    const newRole = role_id !== undefined && role_id !== "" ? toInt(role_id) : null;
    if (newRole !== null && newRole != target.role_id) {
      if (req.user.id == target.id) return fail(res, 400, "شما نمی‌توانید نقش خود را تغییر دهید");
      if (newRole && !roles.some((r) => r.id == newRole)) return fail(res, 400, "نقش انتخاب‌شده وجود ندارد.");
      if (roleGrantsAdmin(newRole) && !actorIsAdmin) {
        return fail(res, 403, "فقط مدیر کل می‌تواند نقش مدیریتی اختصاص دهد.");
      }
      target.role_id = newRole;
    }
    if (newUsername !== target.username || newName !== target.full_name) {
      renameColleague(target, { full_name: newName, username: newUsername });
    }
    if (password) {
      target.passwordHash = bcrypt.hashSync(pw, 10);
      forgetFirstPassword(target);
      // Changing your own password keeps this browser signed in; other sessions of the account end.
      if (req.user && req.user.role_id !== "client" && req.user.id == target.id && req.session?.user) {
        req.session.user = { ...req.session.user, pw: sessionFingerprint(target) };
      }
    }
    if (avatar_url && safeUrl(avatar_url)) target.avatar_url = safeUrl(avatar_url);
    Object.assign(target, profileFields(req.body));
    saveDatabase();
    return res.json({ status: "success", message: "اطلاعات با موفقیت به‌روزرسانی شد" });
  }

  if (action === "reorder") {
    const active = colleagues.filter((c) => c.is_active === 1 || c.status === "active");
    const pos = active.findIndex((c) => c.id == id);
    const targetPos =
      req.body.direction === "up" ? pos - 1 : req.body.direction === "down" ? pos + 1 : -1;
    if (pos === -1 || targetPos < 0 || targetPos >= active.length) {
      return fail(res, 400, "امکان جابه‌جایی وجود ندارد");
    }
    const a = colleagues.indexOf(active[pos]);
    const b = colleagues.indexOf(active[targetPos]);
    [colleagues[a], colleagues[b]] = [colleagues[b], colleagues[a]];
    saveDatabase();
    return res.json({ status: "success", message: "ترتیب تغییر کرد" });
  }

  if (action === "add" || !action) return createColleague(req, res);
  return fail(res, 400, "عملیات نامعتبر");
});

subRouter.get("/get_colleagues", (req, res) => {
  // The system account created at install (id 1, "admin" by default; it can be renamed but
  // never deleted) is for system settings, not a person who works on content: it is left
  // out of every people list. Other people with the admin role take part as themselves.
  const manager = hasPermission((req as any).user, ["add-user", "team"]);
  const mapped = colleagues.filter((c) => c.is_active !== 0 && c.id != SYSTEM_ACCOUNT_ID).map((c) => {
    // Bank and contact details are only needed by user managers.
    const { shaba, phone, email, start_date, gender, ...rest } = withRoleName(c) as any;
    // Contact and personal details only for the people who manage the team.
    const personal = manager ? { phone, email, start_date, gender } : {};
    // Labour cost is salary information.
    return hasPermission((req as any).user, "timesheet_report") ? { ...rest, ...personal, hourly_cost: c.hourly_cost } : { ...rest, ...personal };
  });
  res.json({ status: "success", users: mapped, data: mapped });
});

subRouter.post("/save_user", checkPermission("add-user"), createColleague);

/** Per-user look preferences (e.g. "reduce transparency"); the account is staff or a brand. */
subRouter.post("/my_ui_prefs", (req: any, res) => {
  const account = req.account;
  if (!account) return fail(res, 401, "ابتدا وارد شوید");
  if (req.previewBy) return fail(res, 403, "در حالت پیش‌نمایش امکان ثبت تغییر نیست");
  const prefs = account.ui_prefs && typeof account.ui_prefs === "object" ? account.ui_prefs : {};
  if (typeof req.body.reduce_glass === "boolean") prefs.reduce_glass = req.body.reduce_glass;
  if (typeof req.body.guide_done === "boolean") prefs.guide_done = req.body.guide_done;
  account.ui_prefs = prefs;
  saveDatabase();
  res.json({ status: "success", data: prefs });
});

export default subRouter;
