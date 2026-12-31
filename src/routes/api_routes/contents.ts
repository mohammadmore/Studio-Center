import express from "express";
import {
  batch_operations,
  colleagues,
  collections,
  contents,
  contentTemplates,
  organizations,
  recycle_bin,
  settings,
  templateSuggestions,
} from "../../store/state.js";
import { saveDatabase } from "../../store/db.js";
import { checkPermission } from "../../middleware/auth.js";
import { getRoleInfoForUser, hasPermission, isAdmin } from "../../utils/authUtils.js";
import { addAuditLog, addNotification, logContentActivity } from "../../utils/logger.js";
import {
  addDaysToJalali,
  nextId,
  INVALID_DATE_MESSAGE,
  jalaliMonthDays,
  normalizeJalaliDate,
  parseJalaliCell,
  parseJalaliInput,
  todayJalali,
  toInt,
} from "../../utils/helpers.js";
import {
  bulkTarget,
  cardColleagueIds,
  dropManagerFromTeam,
  moveToRecycleBin,
  recordBulkAdd,
  reDeleteBinItem,
  resolveColleagueIds,
  restoreBinItem,
  cleanPriority,
  PRIORITY_NAMES,
} from "../../utils/contentUtils.js";
import { recordCardEdit, replayCardEdit } from "../../utils/editHistory.js";
import { emitToStaff } from "../../utils/socket.js";
import {
  assignmentWarnings,
  canSendToClient,
  onStageCompleted,
  SEND_TO_CLIENT_BLOCKED,
} from "../../utils/workflowUtils.js";

const CLIENT_REVIEW_STATUSES = ["client_review", "pending_client_review"];

/** Internal approval gate: true when this status change has to be refused. */
function blockedForClient(req: any, card: any, status: unknown) {
  return CLIENT_REVIEW_STATUSES.includes(String(status)) && card.status !== status && !canSendToClient(card, req.user);
}

const subRouter = express.Router();

export const CONTENT_PERMS = ["depot", "calendar", "collections", "archive"];
const MAX_RECURRENCES = 366;

function actorName(req: any) {
  return req.user?.username || "system";
}

/** Content managers may edit any card; other colleagues only cards assigned to them. */
export function canEditCard(req: any, card: any) {
  return hasPermission(req.user, CONTENT_PERMS) || cardColleagueIds(card).includes(Number(req.user?.id));
}

function forbidden(res: any) {
  return res.status(403).json({ status: "error", message: "عدم دسترسی" });
}

function withOrg(c: any, orgMap: Map<string, any>) {
  const parsedOrgId = c.org_id ? toInt(c.org_id) : null;
  const org = orgMap.get(String(c.org_id)) || (parsedOrgId && orgMap.get(String(parsedOrgId)));
  return {
    ...c,
    org_id: org ? org.id : parsedOrgId || c.org_id,
    org_name: org ? org.org_name : c.org_name || "بدون سازمان",
    org_color: org ? org.color : c.org_color || "#3b82f6",
    org_logo: org ? org.logo_url : c.org_logo || "",
  };
}

function orgMap() {
  const map = new Map<string, any>();
  organizations.forEach((o) => map.set(String(o.id), o));
  return map;
}

/**
 * Creates the follow-up cards of a recurring card (bounded, with padded dates). Saving the same
 * card again only adds the ones still missing; when its date or interval changed, those not yet
 * published move along.
 */
function addRecurrences(card: any, interval: any, count: any, redate = false) {
  const days = toInt(interval) || 0;
  const total = Math.min(toInt(count) || 0, MAX_RECURRENCES);
  if (days <= 0 || total <= 1 || !normalizeJalaliDate(card.publish_date)) return;
  const existing = contents
    .filter((c) => c.parent_id == card.id && c.is_recurrence_instance)
    .sort((a, b) => (a.recurrence_index || 0) - (b.recurrence_index || 0) || String(a.publish_date).localeCompare(String(b.publish_date)));
  existing.forEach((c, n) => (c.recurrence_index = n + 1));
  if (redate) {
    for (const c of existing) {
      if (c.status !== "published" && c.status !== "archived") c.publish_date = addDaysToJalali(card.publish_date, c.recurrence_index * days);
    }
  }
  const today = todayJalali();
  // A repeat was deleted or not: only those beyond the ones already made are new.
  for (let i = Math.max(existing.length, Number(card.recurrences_made) || 0) + 1; i < total; i++) {
    const date = addDaysToJalali(card.publish_date, i * days);
    const { review_versions, published_platforms, platform_metrics, client_review_undo, auto_publish, ...rest } = JSON.parse(JSON.stringify(card));
    contents.push({
      ...rest,
      id: nextId(contents),
      publish_date: date,
      // The first post being out does not make the coming ones published.
      status: card.status === "published" && date > today ? "ready_to_publish" : card.status,
      recurrence_index: i,
      is_recurrence_instance: true,
      parent_id: card.id,
      activity_log: [],
      comments: [],
    });
  }
  card.recurrences_made = Math.max(Number(card.recurrences_made) || 0, total - 1);
}

/** Every status a card can have; anything else would put it in no column of the board. */
const CARD_STATUSES = new Set(["raw", "todo", "doing", "in_progress", "review", "client_review", "pending_client_review", "needs_revision", "done", "approved_by_client", "ready_to_publish", "scheduled", "published", "archived"]);
const isCardStatus = (v: unknown) => typeof v === "string" && CARD_STATUSES.has(v);
const UNKNOWN_STATUS = { status: "error", message: "این وضعیت در سیستم تعریف نشده است" };

/**
 * The board list leaves out each card's history (activity log and edit history, the parts that
 * keep growing); the card's panel loads it with /content_history when it is opened.
 */
subRouter.get("/get_depot_contents", checkPermission(CONTENT_PERMS), (req, res) => {
  const map = orgMap();
  const data = contents.map((c) => {
    const { activity_log, version_history, ...rest } = withOrg(c, map);
    return { ...rest, history_lazy: true, activity_count: Array.isArray(activity_log) ? activity_log.length : 0 };
  });
  res.json({ status: "success", data });
});

subRouter.get("/content_history", (req: any, res) => {
  const card = contents.find((c) => c.id == req.query.id);
  if (!card) return res.status(404).json({ status: "error", message: "کارت یافت نشد" });
  if (!canEditCard(req, card)) return forbidden(res);
  res.json({
    status: "success",
    data: {
      activity_log: Array.isArray(card.activity_log) ? card.activity_log : [],
      version_history: Array.isArray(card.version_history) ? card.version_history : [],
      activity_archived: Number(card.activity_archived) || 0,
    },
  });
});

subRouter.get("/get_my_projects", (req: any, res) => {
  const user = req.user;
  const map = orgMap();
  const myProjects = contents
    .filter((c) => cardColleagueIds(c).includes(Number(user.id)) || c.project_manager === user.username)
    .map((c) => {
      const { activity_log, version_history, ...rest } = withOrg(c, map);
      return { ...rest, history_lazy: true };
    });
  res.json({ status: "success", data: myProjects });
});

subRouter.get("/get_org_contents", checkPermission(["calendar", "depot"]), (req, res) => {
  const org_id = toInt(req.query.org_id);
  const { col_id, status, platform: platformFilter } = req.query;
  const start_date = normalizeJalaliDate(req.query.start_date);
  const end_date = normalizeJalaliDate(req.query.end_date);
  const orgContents = contents.filter((c) => {
    if (c.org_id != org_id) return false;
    if (col_id && c.collection_id != col_id) return false;
    if (status && c.status != status) return false;
    if (platformFilter) {
      if (platformFilter === "بدون پلتفرم") {
        if (c.publish_platforms && c.publish_platforms.length > 0) return false;
      } else if (!c.publish_platforms || !c.publish_platforms.includes(platformFilter)) {
        return false;
      }
    }
    const date = normalizeJalaliDate(c.publish_date);
    if (start_date && date && date < start_date) return false;
    if (end_date && date && date > end_date) return false;
    return true;
  });
  res.json({ status: "success", data: orgContents });
});

subRouter.post("/bulk_schedule_contents", checkPermission(["calendar", "depot"]), (req, res) => {
  const { items, force } = req.body;
  if (!items || !Array.isArray(items)) {
    return res.json({ status: "error", message: "اطلاعات نامعتبر" });
  }
  const warnings: string[] = [];
  const validUpdates: { card: any; item: any }[] = [];
  items.forEach((item, index) => {
    const rowNum = index + 2;
    const contentId = toInt(item?.content_id);
    if (!contentId) return;
    if (!item.org_name || !String(item.org_name).trim()) return;
    const card = contents.find((c) => c.id === contentId);
    if (!card) return;
    const cardOrg = organizations.find((o) => o.id == card.org_id);
    const expectedOrgName = cardOrg ? String(cardOrg.org_name).trim() : "بدون سازمان";
    const providedOrgName = String(item.org_name).trim();
    if (expectedOrgName !== providedOrgName) {
      warnings.push(
        `ردیف ${rowNum}: شناسه ${contentId} مربوط به «${expectedOrgName}» است، اما شما «${providedOrgName}» را وارد کرده‌اید.`,
      );
    }
    if (!parseJalaliCell(item.publish_date).ok) {
      warnings.push(`ردیف ${rowNum}: تاریخ «${String(item.publish_date).slice(0, 30)}» نامعتبر است و ثبت نمی‌شود.`);
    }
    validUpdates.push({ card, item });
  });
  if (validUpdates.length === 0 && warnings.length === 0) {
    return res.json({ status: "error", message: "هیچ ردیف معتبری برای به‌روزرسانی یافت نشد." });
  }
  if (warnings.length > 0 && !force) {
    return res.json({ status: "warning", warnings });
  }
  validUpdates.forEach(({ card, item }) => {
    const date = parseJalaliCell(item.publish_date);
    if (date.ok && date.value) card.publish_date = date.value;
    if (item.publish_time) card.publish_time = String(item.publish_time);
  });
  saveDatabase();
  return res.json({
    status: "success",
    message: `${validUpdates.length} محتوا با موفقیت برنامه‌ریزی شدند.`,
  });
});

subRouter.post("/schedule_content", checkPermission(["calendar", "depot"]), (req, res) => {
  const {
    id,
    publish_date,
    publish_time,
    is_recurring,
    recurrence_interval_days,
    recurrence_count,
    count_in_stats,
  } = req.body;
  const card = contents.find((c) => c.id == id);
  if (!card) return res.status(404).json({ status: "error", message: "کارت یافت نشد" });
  if (req.body.status && blockedForClient(req, card, req.body.status)) {
    return res.status(400).json({ status: "error", message: SEND_TO_CLIENT_BLOCKED });
  }
  const date = parseJalaliInput(publish_date);
  if (!date.ok) return res.status(400).json({ status: "error", message: INVALID_DATE_MESSAGE });
  if (req.body.status && !isCardStatus(req.body.status)) return res.status(400).json(UNKNOWN_STATUS);
  const redate = card.publish_date !== date.value || Number(card.recurrence_interval_days) !== Number(recurrence_interval_days);
  card.publish_date = date.value;
  if (publish_time !== undefined) card.publish_time = publish_time;
  if (req.body.status) card.status = req.body.status;
  // Moving a card without touching the repeat box keeps its repeat settings.
  if (is_recurring !== undefined && !card.is_recurrence_instance) {
    card.is_recurring = !!is_recurring;
    card.recurrence_interval_days = recurrence_interval_days;
    card.recurrence_count = recurrence_count;
  }
  if (count_in_stats !== undefined) card.count_in_stats = count_in_stats;
  logContentActivity(card, req, `زمان انتشار را روی ${card.publish_date || "بدون تاریخ"} تنظیم کرد`);
  if (is_recurring && !card.is_recurrence_instance) addRecurrences(card, recurrence_interval_days, recurrence_count, redate);
  saveDatabase();
  emitToStaff("content_updated", { contentId: card.id, card });
  return res.json({ status: "success", message: "محتوا برنامه‌ریزی شد" });
});

subRouter.post("/add_content", checkPermission(CONTENT_PERMS), (req: any, res) => {
  const { action, id, status, title, type, org_id, is_recurring, recurrence_interval_days, recurrence_count, count_in_stats } =
    req.body;
  if (action === "delete") {
    const idx = contents.findIndex((c) => c.id == id);
    if (idx === -1) return res.status(404).json({ status: "error", message: "یافت نشد" });
    const item = contents[idx];
    const binId = moveToRecycleBin("contents", item, item.title || "محتوای بدون عنوان", req.user);
    batch_operations.unshift({
      id: "batch_" + Date.now(),
      type: "batch_delete",
      title: "حذف محتوا",
      description: `محتوای "${item.title}" حذف شد.`,
      deleted_bin_ids: [binId],
      user: actorName(req),
      timestamp: new Date().toISOString(),
      is_undone: false,
    });
    contents.splice(idx, 1);
    saveDatabase();
    return res.json({ status: "success", message: "محتوا به سطل زباله منتقل شد", bin_id: binId });
  }
  if (action === "update_status") {
    const card = contents.find((c) => c.id == id);
    if (!card) return res.status(404).json({ status: "error", message: "کارت یافت نشد" });
    if (!status || typeof status !== "string") {
      return res.status(400).json({ status: "error", message: "وضعیت نامعتبر" });
    }
    if (!isCardStatus(status)) return res.status(400).json(UNKNOWN_STATUS);
    if (blockedForClient(req, card, status)) {
      return res.status(400).json({ status: "error", message: SEND_TO_CLIENT_BLOCKED });
    }
    const before = JSON.parse(JSON.stringify(card));
    logContentActivity(card, req, `وضعیت را از ${card.status || "raw"} به ${status} تغییر داد`);
    notifyStatusChange(card, status);
    card.status = status;
    recordCardEdit(actorName(req), "تغییر وضعیت محتوا", `وضعیت "${card.title}" از ${before.status || "ایده"} به ${status} تغییر یافت.`, [before]);
    saveDatabase();
    emitToStaff("content_updated", { contentId: card.id, card });
    return res.json({ status: "success" });
  }
  if (action) return res.status(400).json({ status: "error", message: "عملیات نامعتبر" });

  const date = parseJalaliInput(req.body.publish_date);
  if (!date.ok) return res.status(400).json({ status: "error", message: INVALID_DATE_MESSAGE });
  const orgId = org_id ? toInt(org_id) : null;
  const validOrgId = orgId && organizations.some((o) => o.id == orgId) ? orgId : null;
  // The "new content" form carries every field of the card, so nothing needs a second edit.
  const strList = (v: unknown) =>
    Array.isArray(v) ? v.map((x) => String(x ?? "").trim()).filter(Boolean).slice(0, 50) : [];
  const text = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  const wantedStatus = typeof status === "string" && IMPORT_STATUSES.some(([code]) => code === status) ? status : "raw";
  const newContent: any = {
    batch_id: "batch_" + Date.now(),
    id: nextId(contents),
    title: String(title || "").trim() || "محتوای بدون عنوان",
    org_id: validOrgId,
    content_type: type || "پوستر گرافیکی",
    project_manager: req.body.project_manager || null,
    assigned_colleagues: Array.isArray(req.body.assigned_colleagues) ? req.body.assigned_colleagues : [],
    stages: Array.isArray(req.body.stages) ? req.body.stages : [],
    status: "raw",
    priority: cleanPriority(req.body.priority),
    publish_date: date.value,
    publish_time: text(req.body.publish_time, 10),
    publish_platforms: strList(req.body.publish_platforms),
    caption: text(req.body.caption, 20000),
    video_link: text(req.body.video_link, 2000),
    cover_link: text(req.body.cover_link, 2000),
    components_count: req.body.components_count || {},
    is_recurring: !!is_recurring,
    recurrence_interval_days,
    recurrence_count,
    count_in_stats,
    created_at: new Date().toISOString(),
  };
  // Sending straight to the client follows the same rule as moving a card there later.
  if (blockedForClient(req, newContent, wantedStatus)) {
    return res.status(400).json({ status: "error", message: SEND_TO_CLIENT_BLOCKED });
  }
  newContent.status = wantedStatus;
  // A collection is chosen by id, or typed as a new title (created for the card's brand).
  const col = req.body.collection_id;
  if (typeof col === "string" && col.trim() && toInt(col) === null) {
    newContent.collection_id = findOrCreateCollection(col.trim().slice(0, 200), validOrgId, req.body.collection_parent_id).id;
  } else if (col) {
    const colId = toInt(col);
    if (colId && collections.some((c) => c.id === colId)) newContent.collection_id = colId;
  }
  dropManagerFromTeam(newContent);
  logContentActivity(newContent, req, "محتوا را ایجاد کرد");
  contents.unshift(newContent);
  if (is_recurring) addRecurrences(newContent, recurrence_interval_days, recurrence_count);
  notifyNewAssignees(newContent, []);
  saveDatabase();
  res.json({ status: "success", message: "محتوای جدید اضافه شد", data: newContent });
});

export function notifyNewAssignees(card: any, previous: unknown[]) {
  const before = new Set(resolveColleagueIds(previous));
  for (const colleagueId of resolveColleagueIds(card.assigned_colleagues)) {
    if (before.has(colleagueId)) continue;
    addNotification(
      "ارجاع کار جدید",
      `محتوای "${card.title}" به شما ارجاع داده شد.`,
      "colleague",
      colleagueId,
      "/my-projects",
      "assignment",
      card.id,
    );
  }
}

function notifyStatusChange(card: any, status: string) {
  const review = ["client_review", "pending_client_review"];
  if (card.status !== status && review.includes(status) && card.org_id) {
    addNotification(
      "محتوای جدید برای بررسی",
      `محتوای "${card.title}" تولید شده و آماده بررسی و تایید شماست.`,
      "client",
      card.org_id,
      "/client-review",
      "client_review",
      card.id,
    );
  }
}

/** Board columns a card can be imported into; the Excel guide lists the same names. */
export const IMPORT_STATUSES: [string, string][] = [
  ["raw", "ایده"],
  ["todo", "در صف انتظار"],
  ["in_progress", "در حال تولید"],
  ["review", "ارزیابی استودیو"],
  ["client_review", "ارزیابی کارفرما"],
  ["needs_revision", "نیاز به اصلاح"],
  ["done", "تولید کامل"],
  ["approved_by_client", "تاییدشده‌ی کارفرما"],
  ["ready_to_publish", "در نوبت انتشار"],
  ["published", "منتشر شده"],
];

const looseText = (v: unknown) =>
  String(v ?? "")
    .replace(/[\u200c\u00a0]/g, " ")
    .replace(/ي/g, "ی")
    .replace(/ك/g, "ک")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

/** A colleague from an Excel cell: exact name, username or id first, then a partial name. */
function findColleagueByName(input: string) {
  const v = looseText(input);
  if (!v) return undefined;
  return (
    colleagues.find((c) => String(c.id) === v || looseText(c.full_name) === v || looseText(c.username) === v) ||
    colleagues.find((c) => c.full_name && looseText(c.full_name).includes(v))
  );
}

/** Status from an Excel cell: the board column name or its code; anything else lands in «ایده». */
export function importStatus(input: unknown) {
  const v = looseText(input);
  if (!v) return "raw";
  const exact = IMPORT_STATUSES.find(([code, name]) => code === v || looseText(name) === v);
  if (exact) return exact[0];
  if (v === "doing" || v.includes("در حال انجام") || v.includes("تولید")) return "in_progress";
  if (v.includes("صف")) return "todo";
  if (v.includes("ارزیابی کارفرما") || v.includes("بررسی کارفرما")) return "client_review";
  if (v.includes("ارزیابی") || v.includes("بازبینی داخلی")) return "review";
  if (v.includes("اصلاح")) return "needs_revision";
  if (v.includes("تایید")) return "approved_by_client";
  if (v.includes("آماده")) return "ready_to_publish";
  if (v.includes("منتشر")) return "published";
  if (v.includes("تکمیل") || v === "تمام شده") return "done";
  return "raw";
}

subRouter.post(
  "/bulk_import_contents",
  checkPermission("depot"),
  // The page reads the Excel file in the browser and sends the rows; the server never parses spreadsheets.
  (req, res) => {
    try {
      let rawItems = [];
      if (req.body && req.body.items) {
        try {
          rawItems =
            typeof req.body.items === "string" ? JSON.parse(req.body.items) : req.body.items;
        } catch {
          return res.status(400).json({ status: "error", message: "اطلاعات ارسالی نامعتبر است" });
        }
      } else if (req.body && Array.isArray(req.body)) {
        rawItems = req.body;
      }
      if (!Array.isArray(rawItems) || rawItems.length === 0) {
        return res
          .status(400)
          .json({
            status: "error",
            message:
              "هیچ ردیفی جهت ورود پیدا نشد",
          });
      }
      const addedContents = [];
      if (rawItems.length > 5000) {
        return res.status(400).json({ status: "error", message: "حداکثر ۵۰۰۰ ردیف در هر بار مجاز است" });
      }
      let startId = nextId(contents);
      let badDates = 0;
      let heldForApproval = 0;
      for (const raw of rawItems) {
        if (!raw || typeof raw !== "object") continue;
        const title =
          raw[
            "عنوان محتوا"
          ] ||
          raw["عنوان"] ||
          raw["title"] ||
          raw["Title"] ||
          raw["نام محتوا"];
        if (!title || !title.toString().trim()) {
          continue;
        }
        const orgInput =
          raw[
            "سازمان / برند"
          ] ||
          raw["سازمان"] ||
          raw["کارفرما"] ||
          raw["org_name"] ||
          raw["organization"] ||
          raw["org_id"];
        let targetOrgId = null;
        if (orgInput) {
          const orgInputStr = orgInput.toString().trim().toLowerCase();
          const foundOrg =
            organizations.find(
              (o) =>
                o.id == orgInput ||
                (o.org_name && o.org_name.toLowerCase() === orgInputStr) ||
                (o.username && o.username.toLowerCase() === orgInputStr),
            ) || organizations.find((o) => o.org_name && o.org_name.toLowerCase().includes(orgInputStr));
          if (foundOrg) {
            targetOrgId = foundOrg.id;
          }
        }
        const typeInput =
          raw["نوع محتوا"] ||
          raw["نوع"] ||
          raw["content_type"] ||
          raw["type"];
        let targetType =
          ((settings.content_type || []) as any[]).find((t) => t && t.is_active !== 0)?.setting_key || "پوستر گرافیکی";
        if (typeInput) {
          const typeStr = typeInput.toString().trim();
          const foundType = (settings.content_type || []).find(
            (t: any) => String(t.setting_key || "").toLowerCase() === typeStr.toLowerCase(),
          );
          targetType = foundType ? foundType.setting_key : typeStr;
        }
        const pmInput =
          raw["مدیر پروژه"] ||
          raw["project_manager"] ||
          raw["manager"];
        let targetPM = null;
        if (pmInput) {
          const pmStr = pmInput.toString().trim();
          const foundColl = findColleagueByName(pmStr);
          targetPM = foundColl
            ? foundColl.full_name || foundColl.username
            : pmStr;
        }
        const colleaguesInput =
          raw[
            "همکاران (با کاما)"
          ] ||
          raw["همکاران"] ||
          raw["assigned_colleagues"] ||
          raw["team"];
        let assignedColleagues = [];
        if (colleaguesInput) {
          const parts = colleaguesInput
            .toString()
            .split(/[,،|]/)
            .map((s: any) => s.trim())
            .filter(Boolean);
          assignedColleagues = parts.map((p: any) => {
            const found = findColleagueByName(p);
            return found ? found.full_name || found.username || found.id : p;
          });
        }
        const stagesInput =
          raw[
            "مراحل تولید (با کاما)"
          ] ||
          raw[
            "مراحل تولید"
          ] ||
          raw["مراحل"] ||
          raw["stages"];
        let stages = [];
        if (stagesInput) {
          if (Array.isArray(stagesInput)) {
            stages = stagesInput.map((s) => s.toString().trim());
          } else {
            stages = stagesInput
              .toString()
              .split(/[,،|]/)
              .map((s: any) => s.trim())
              .filter(Boolean);
          }
        }
        const targetStatus = importStatus(raw["وضعیت"] ?? raw["status"]);
        const dateCell = parseJalaliCell(raw["تاریخ انتشار"] || raw["publish_date"] || "");
        if (!dateCell.ok) badDates++;
        const publishDate = dateCell.value;
        const publishTime = (
          raw[
            "ساعت انتشار"
          ] ||
          raw["publish_time"] ||
          ""
        )
          .toString()
          .trim();
        const caption = (
          raw[
            "کپشن / توضیحات"
          ] ||
          raw["کپشن"] ||
          raw["توضیحات"] ||
          raw["caption"] ||
          ""
        )
          .toString()
          .trim();
        const coverLink = (
          raw["لینک کاور"] ||
          raw["cover_link"] ||
          ""
        )
          .toString()
          .trim();
        const videoLink = (
          raw["لینک ویدیو"] ||
          raw["video_link"] ||
          ""
        )
          .toString()
          .trim();
        const collectionInput = String(raw["مجموعه"] ?? raw["collection"] ?? "").trim();
        const platformsInput = raw["پلتفرم‌های انتشار"] ?? raw["پلتفرم‌ها"] ?? raw["publish_platforms"] ?? raw["platforms"];
        const knownPlatforms = ((settings.platform || []) as any[]).map((p) => String(p.setting_key || ""));
        const platforms = (Array.isArray(platformsInput) ? platformsInput : String(platformsInput ?? "").split(/[,،|]/))
          .map((p: any) => String(p).trim())
          .filter(Boolean)
          .map((p: string) => knownPlatforms.find((k) => k.toLowerCase() === p.toLowerCase()) || p);
        const newContent: any = {
          id: startId++,
          title: title.toString().trim(),
          org_id: targetOrgId,
          content_type: targetType,
          project_manager: targetPM,
          assigned_colleagues: assignedColleagues,
          stages,
          status: targetStatus,
          publish_date: publishDate,
          publish_time: publishTime,
          caption,
          cover_link: coverLink,
          video_link: videoLink,
          publish_platforms: platforms,
          components_count: raw.components_count || {},
          created_at: new Date().toISOString(),
        };
        // The internal approval rule holds for imported cards too: they wait in the studio's review.
        if (blockedForClient(req, { ...newContent, status: "raw" }, targetStatus)) {
          newContent.status = "review";
          heldForApproval++;
        }
        if (collectionInput) newContent.collection_id = findOrCreateCollection(collectionInput, targetOrgId).id;
        contents.unshift(newContent);
        addedContents.push(newContent);
      }
      if (addedContents.length > 0) {
        const username = actorName(req);
        batch_operations.unshift({
          id: "batch_" + Date.now(),
          type: "bulk_import",
          title:
            "ورود گروهی (اکسل)",
          description: `تعداد ${addedContents.length} محتوا به صورت گروهی اضافه شدند.`,
          item_ids: addedContents.map((c) => c.id),
          user: username,
          timestamp: new Date().toISOString(),
          is_undone: false,
        });
      }
      saveDatabase();
      return res.json({
        status: "success",
        message:
          `${addedContents.length} محتوای جدید با موفقیت به تابلوی محتوا افزوده شد` +
          (badDates ? `؛ تاریخ ${badDates} ردیف نامعتبر بود و خالی ماند` : "") +
          (heldForApproval ? `؛ ${heldForApproval} محتوا چون تایید داخلی ندارد در «ارزیابی استودیو» قرار گرفت` : ""),
        invalid_dates: badDates,
        held_for_approval: heldForApproval,
        imported_count: addedContents.length,
        data: addedContents,
      });
    } catch (err) {
      console.error("Error bulk importing contents:", err);
      return res
        .status(500)
        .json({
          status: "error",
          message: "خطا در پردازش فایل یا اطلاعات اکسل",
        });
    }
  },
);

/**
 * Deleting for good needs the recycle-bin permission itself. The "audit" permission (reports on
 * what people did) opens the bin and may bring something back, but destroys nothing.
 */
function canPurge(user: any) {
  return isAdmin(user) || getRoleInfoForUser(user).permissions.includes("recycle_bin");
}

// Only what the page shows: the deleted records themselves hold password hashes, two-step keys...
subRouter.get("/recycle_bin", checkPermission("recycle_bin"), (req: any, res) => {
  const data = recycle_bin.map((b) => ({
    id: b.id,
    table: b.table,
    item_title: b.item_title,
    deleted_at: b.deleted_at,
    deleted_by: typeof b.deleted_by === "object" && b.deleted_by ? b.deleted_by.username || b.deleted_by.full_name || "سیستم" : b.deleted_by,
    restored: !!b.restored,
    restored_at: b.restored_at,
  }));
  res.json({ status: "success", data, can_purge: canPurge(req.user) });
});

subRouter.post("/recycle_bin", (req: any, res) => {
  const { action, bin_id } = req.body;
  const binItem = recycle_bin.find((r) => r.id == bin_id);
  if (!binItem) return res.status(404).json({ status: "error", message: "یافت نشد" });
  const isManager = hasPermission(req.user, "recycle_bin");
  // Whoever deleted something may undo it right away (the "undo" toast).
  const isOwnDeletion = binItem.deleted_by === req.user.username;
  if (action === "restore") {
    if (!isManager && !isOwnDeletion) return forbidden(res);
    if (!restoreBinItem(binItem)) {
      return res.status(400).json({ status: "error", message: "این مورد قبلا بازیابی شده است" });
    }
    saveDatabase();
    return res.json({
      status: "success",
      message: binItem.freed_username
        ? `بازیابی شد؛ نام کاربری «${binItem.freed_username}» حالا متعلق به حساب دیگری است، برای این برند نام کاربری تازه بگذارید`
        : "با موفقیت بازیابی شد",
    });
  }
  if (action === "delete_again") {
    // Undo of a restore: the item goes back into the bin.
    if (!isManager && !isOwnDeletion) return forbidden(res);
    if (!reDeleteBinItem(binItem)) {
      return res.status(400).json({ status: "error", message: "این مورد در حال حاضر در سطل زباله است" });
    }
    saveDatabase();
    return res.json({ status: "success", message: "مجدداً به سطل زباله منتقل شد" });
  }
  if (action === "delete_permanent") {
    if (!canPurge(req.user)) return forbidden(res);
    recycle_bin.splice(recycle_bin.indexOf(binItem), 1);
    saveDatabase();
    return res.json({ status: "success", message: "برای همیشه حذف شد" });
  }
  res.status(400).json({ status: "error", message: "عملیات نامعتبر" });
});

function normalizeTemplateItems(items: unknown) {
  if (!Array.isArray(items)) return null;
  return items
    .filter((i) => i && typeof i === "object")
    .map((i: any) => ({ ...i, count: toInt(i.count) || 1 }));
}

subRouter.post("/manage_content_template", checkPermission("templates"), (req: any, res) => {
  const { action, template, templates } = req.body;
  if (action === "batch_add") {
    if (!Array.isArray(templates)) {
      return res.status(400).json({ status: "error", message: "اطلاعات نامعتبر" });
    }
    let currentId = nextId(contentTemplates);
    const added: any[] = [];
    let duplicates = 0;
    for (const tpl of templates) {
      const items = normalizeTemplateItems(tpl?.items);
      if (!tpl?.name || !items) continue;
      if (contentTemplates.some((t) => String(t.name).trim() === String(tpl.name).trim())) {
        duplicates++;
        continue;
      }
      const item = { id: currentId++, name: String(tpl.name).trim(), items };
      contentTemplates.push(item);
      added.push(item);
    }
    recordBulkAdd(req.user, "contentTemplates", added, "ورود گروهی قالب‌ها (اکسل)", (t) => t.name);
    saveDatabase();
    return res.json({
      status: "success",
      added: added.length,
      duplicates,
      message: `${added.length.toLocaleString("fa-IR")} قالب اضافه شد` + (duplicates ? `؛ ${duplicates.toLocaleString("fa-IR")} قالب تکراری بود و دوباره اضافه نشد` : ""),
    });
  }
  const items = normalizeTemplateItems(template?.items);
  if (action === "add") {
    if (!template?.name || !items) {
      return res.status(400).json({ status: "error", message: "اطلاعات قالب نامعتبر است" });
    }
    contentTemplates.push({ id: nextId(contentTemplates), name: String(template.name), items });
    saveDatabase();
    return res.json({ status: "success", message: "قالب جدید اضافه شد" });
  }
  const tpl = contentTemplates.find((t) => t.id == template?.id);
  if (action === "update") {
    if (!tpl) return res.json({ status: "error", message: "قالب یافت نشد" });
    if (template.name) tpl.name = String(template.name);
    if (items) tpl.items = items;
    saveDatabase();
    return res.json({ status: "success", message: "قالب ویرایش شد" });
  }
  if (action === "delete") {
    if (!tpl) return res.status(404).json({ status: "error", message: "قالب یافت نشد" });
    const binId = moveToRecycleBin("contentTemplates", tpl, tpl.name || "قالب محتوا", req.user);
    contentTemplates.splice(contentTemplates.indexOf(tpl), 1);
    saveDatabase();
    return res.json({ status: "success", message: "قالب به سطل زباله منتقل شد", bin_id: binId });
  }
  res.status(400).json({ status: "error", message: "عملیات نامعتبر" });
});

subRouter.get("/get_content_templates", checkPermission(["templates", "calendar", "depot"]), (req, res) => {
  res.json(contentTemplates);
});

subRouter.post("/apply_content_template", checkPermission(["templates", "calendar", "depot"]), (req, res) => {
  const { template_id, org_id, year, month } = req.body;
  const tpl = contentTemplates.find((t) => t.id == template_id);
  if (!tpl) return res.json({ status: "error", message: "قالب یافت نشد" });
  let tplItems = tpl.items;
  if (typeof tplItems === "string") {
    try {
      tplItems = JSON.parse(tplItems);
    } catch {
      tplItems = null;
    }
  }
  const y = toInt(year);
  const m = toInt(month);
  if (!Array.isArray(tplItems) || !y || !m || m < 1 || m > 12) {
    return res.json({ status: "error", message: "اطلاعات قالب نامعتبر است" });
  }
  // Suggestions of an earlier use of this template (open or already turned into a card) are not made again.
  const orgId = toInt(org_id);
  const key = (s: any) => [s.day, s.content_type || "", s.topic || ""].join("|");
  const before = new Map<string, number>();
  for (const s of templateSuggestions) {
    if (s.org_id == orgId && s.year === y && s.month === m && s.status !== "dismissed") before.set(key(s), (before.get(key(s)) || 0) + 1);
  }
  const lastDay = jalaliMonthDays(y, m);
  let added = 0;
  let skipped = 0;
  for (const item of tplItems) {
    const suggestion = {
      id: nextId(templateSuggestions),
      org_id: orgId,
      year: y,
      month: m,
      // "Day 31" of a shorter month is its last day.
      day: Math.min(lastDay, Math.max(1, toInt(item.dayOffset) || 1)),
      content_type: item.type,
      topic: item.topic,
      status: "pending",
    };
    const left = before.get(key(suggestion)) || 0;
    if (left > 0) {
      before.set(key(suggestion), left - 1);
      skipped++;
      continue;
    }
    templateSuggestions.push(suggestion);
    added++;
  }
  saveDatabase();
  res.json({
    status: "success",
    added,
    skipped,
    message: !added && skipped ? "این قالب قبلا برای همین ماه اعمال شده است" : skipped ? `قالب اعمال شد؛ ${skipped} پیشنهاد از قبل وجود داشت` : "قالب با موفقیت اعمال شد",
  });
});

subRouter.post("/dismiss_template_suggestion", checkPermission(["calendar", "depot"]), (req, res) => {
  const sug = templateSuggestions.find((s) => s.id == req.body.suggestion_id);
  if (!sug) return res.json({ status: "error" });
  sug.status = "dismissed";
  saveDatabase();
  res.json({ status: "success" });
});

subRouter.post("/fulfill_template_suggestion", checkPermission(["calendar", "depot"]), (req, res) => {
  const { suggestion_id, content_id } = req.body;
  const sug = templateSuggestions.find((s) => s.id == suggestion_id);
  if (!sug) return res.json({ status: "error" });
  sug.status = "fulfilled";
  const c = contents.find((x) => x.id == content_id);
  if (c) {
    const m = String(sug.month).padStart(2, "0");
    const d = String(Math.min(sug.day || 1, jalaliMonthDays(sug.year, sug.month))).padStart(2, "0");
    c.publish_date = `${sug.year}/${m}/${d}`;
    if (c.status === "raw") c.status = "todo";
  }
  saveDatabase();
  res.json({ status: "success" });
});

subRouter.post("/update_platform_metrics", checkPermission(CONTENT_PERMS), (req, res) => {
  const { id, platform, data } = req.body;
  const card = contents.find((c) => c.id == id);
  if (!card) return res.status(404).json({ status: "error", message: "کارت یافت نشد" });
  if (!platform || typeof platform !== "string" || !data || typeof data !== "object") {
    return res.status(400).json({ status: "error", message: "اطلاعات نامعتبر" });
  }
  if (!card.platform_metrics) card.platform_metrics = {};
  card.platform_metrics[platform] = data;
  if (!card.published_platforms) card.published_platforms = [];
  if (data.status === "published" || data.status === "scheduled") {
    if (!card.published_platforms.includes(platform)) card.published_platforms.push(platform);
  } else {
    card.published_platforms = card.published_platforms.filter((p: any) => p !== platform);
  }
  saveDatabase();
  return res.json({ status: "success", message: "اطلاعات پلتفرم به‌روزرسانی شد" });
});

subRouter.post("/toggle_platform_published", checkPermission(CONTENT_PERMS), (req, res) => {
  const { id, platform, status } = req.body;
  const card = contents.find((c) => c.id == id);
  if (!card) return res.status(404).json({ status: "error", message: "کارت یافت نشد" });
  if (!card.published_platforms) card.published_platforms = [];
  if (status) {
    if (!card.published_platforms.includes(platform)) card.published_platforms.push(platform);
  } else {
    card.published_platforms = card.published_platforms.filter((p: any) => p !== platform);
  }
  saveDatabase();
  return res.json({ status: "success", message: "وضعیت پلتفرم به‌روزرسانی شد" });
});

subRouter.post("/toggle_stage", (req, res) => {
  const { id, stage, isChecked } = req.body;
  const card = contents.find((c) => c.id == id);
  if (!card) return res.status(404).json({ status: "error", message: "کارت یافت نشد" });
  if (!canEditCard(req, card)) return forbidden(res);
  if (!card.completed_stages) card.completed_stages = [];
  const stages: string[] = Array.isArray(card.stages) ? card.stages : [];
  // «همه مراحل انجام شد»: every stage at once (one request, one handoff message).
  if (req.body.all) {
    const missing = stages.filter((s) => !card.completed_stages.includes(s));
    card.completed_stages = [...card.completed_stages, ...missing];
    const now = new Date().toISOString();
    for (const s of missing) if (card.stage_plan?.[s]) card.stage_plan[s].completed_at = now;
    if (missing.length) {
      logContentActivity(card, req, "همه مراحل را تکمیل کرد");
      onStageCompleted(card, missing[missing.length - 1]);
    }
    saveDatabase();
    emitToStaff("content_updated", { contentId: card.id, card });
    return res.json({ status: "success", message: "همه مراحل تکمیل شد", completed_stages: card.completed_stages, suggest_publish: card.status !== "published" });
  }
  if (!stages.includes(stage)) return res.status(400).json({ status: "error", message: "این مرحله در کارت نیست" });
  if (isChecked) {
    if (!card.completed_stages.includes(stage)) card.completed_stages.push(stage);
  } else {
    card.completed_stages = card.completed_stages.filter((s: any) => s !== stage);
  }
  logContentActivity(card, req, `مرحله «${stage}» را ${isChecked ? "تکمیل" : "باز"} کرد`);
  if (isChecked) {
    if (card.stage_plan?.[stage]) card.stage_plan[stage].completed_at = new Date().toISOString();
    onStageCompleted(card, stage);
  }
  saveDatabase();
  emitToStaff("content_updated", { contentId: card.id, card });
  // The publishing stage (or the last open one) done: offer to mark the card published.
  const allDone = stages.length > 0 && stages.every((s) => card.completed_stages.includes(s));
  const suggestPublish = !!isChecked && card.status !== "published" && (/انتشار/.test(String(stage)) || allDone);
  return res.json({ status: "success", message: "مرحله به‌روزرسانی شد", completed_stages: card.completed_stages, suggest_publish: suggestPublish });
});

export function findOrCreateCollection(title: string, orgId: any, parentId?: unknown) {
  title = String(title).replace(/\s+/g, " ").trim();
  let col = collections.find((c) => String(c.title).trim() === title && c.org_id == orgId);
  if (!col) {
    // A new collection may be put inside another one (chosen by the user when confirming).
    const parent = parentId ? collections.find((c) => c.id == parentId) : null;
    col = {
      id: nextId(collections),
      title,
      org_id: orgId ?? parent?.org_id ?? null,
      parent_id: parent ? parent.id : null,
      created_at: new Intl.DateTimeFormat("fa-IR", {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date()),
      is_active: 1,
    };
    collections.push(col);
  }
  return col;
}

subRouter.post("/batch_edit_contents", checkPermission(["depot", "calendar"]), (req: any, res) => {
  const { ids, action, status, org_id, collection_title, content_type, project_manager, team, platforms, stages, components } =
    req.body;
  if (!ids || !Array.isArray(ids) || ids.length === 0) {
    return res.json({ status: "error", message: "هیچ محتوایی انتخاب نشده است." });
  }
  const batchId = "batch_" + Date.now();
  const username = actorName(req);
  const previousStates: any[] = [];
  const deletedBinIds: number[] = [];
  if (action === "status" && status && !isCardStatus(status)) return res.status(400).json(UNKNOWN_STATUS);
  let updatedCount = 0;
  let skippedForApproval = 0;

  if (action === "delete") {
    for (const id of ids) {
      const idx = contents.findIndex((c) => c.id == id);
      if (idx === -1) continue;
      const item = contents[idx];
      deletedBinIds.push(moveToRecycleBin("contents", item, item.title || "محتوای بدون عنوان", req.user));
      contents.splice(idx, 1);
      updatedCount++;
    }
    addAuditLog(username, "حذف گروهی محتوا", req.ip);
  } else {
    for (const id of ids) {
      const card = contents.find((c) => c.id == id);
      if (!card) continue;
      const before = JSON.parse(JSON.stringify(card));
      let changed = true;
      if (action === "archive") {
        card.status = "archived";
      } else if (action === "status" && status) {
        if (blockedForClient(req, card, status)) {
          changed = false;
          skippedForApproval++;
          continue;
        }
        logContentActivity(card, req, `وضعیت را دسته‌جمعی به ${status} تغییر داد`);
        notifyStatusChange(card, status);
        card.status = status;
      } else if (action === "org") {
        const o = organizations.find((x) => x.id == org_id);
        if (o) {
          card.org_id = o.id;
          card.org_name = o.org_name;
          card.org_color = o.color;
          card.org_logo = o.logo_url;
          logContentActivity(card, req, "سازمان محتوا را تغییر داد");
        } else if (org_id === "" || org_id === null) {
          card.org_id = null;
          card.org_name = "";
          card.org_color = "#4f46e5";
          card.org_logo = "";
        } else {
          changed = false;
        }
      } else if (action === "collection" && typeof collection_title === "string") {
        const colName = collection_title.trim();
        card.collection_id = colName ? findOrCreateCollection(colName, card.org_id).id : null;
        logContentActivity(card, req, "مجموعه را دسته‌جمعی تغییر داد");
      } else if (action === "type" && content_type) {
        card.content_type = content_type;
        logContentActivity(card, req, "نوع محتوا را تغییر داد");
      } else if (action === "manager" && project_manager !== undefined) {
        card.project_manager = project_manager;
        dropManagerFromTeam(card);
        logContentActivity(card, req, "مدیر پروژه را دسته‌جمعی تغییر داد");
      } else if (action === "team" && Array.isArray(team)) {
        const previous = card.assigned_colleagues || [];
        card.assigned_colleagues = team
          .map((tId) => colleagues.find((c) => c.id == tId)?.full_name)
          .filter(Boolean);
        dropManagerFromTeam(card);
        notifyNewAssignees(card, previous);
        logContentActivity(card, req, "تیم اجرایی را تغییر داد");
      } else if (action === "platforms" && Array.isArray(platforms)) {
        card.publish_platforms = platforms;
      } else if (action === "stages" && Array.isArray(stages)) {
        card.stages = stages;
      } else if (action === "components" && components && typeof components === "object") {
        card.components_count = components;
        logContentActivity(card, req, "تعداد اجزا را دسته‌جمعی تغییر داد");
      } else if (action === "shift_dates" && req.body.shift_days) {
        const shiftDays = toInt(req.body.shift_days);
        const date = normalizeJalaliDate(card.publish_date);
        if (shiftDays && date) {
          card.publish_date = addDaysToJalali(date, shiftDays);
          const [, m, d] = card.publish_date.split("/").map(Number);
          card.publish_day = d;
          card.publish_month = m;
        } else {
          changed = false;
        }
      } else {
        changed = false;
      }
      if (changed) {
        previousStates.push(before);
        updatedCount++;
      }
    }
    addAuditLog(username, "ویرایش گروهی محتوا", req.ip);
  }

  if (updatedCount > 0) {
    if (action === "delete") {
      batch_operations.unshift({
        id: batchId,
        type: "batch_delete",
        title: "حذف گروهی",
        description: `تعداد ${updatedCount} محتوا حذف گروهی شدند.`,
        deleted_bin_ids: deletedBinIds,
        user: username,
        timestamp: new Date().toISOString(),
        is_undone: false,
      });
    } else {
      recordCardEdit(username, "ویرایش گروهی", `تعداد ${updatedCount} محتوا ویرایش گروهی شدند.`, previousStates);
    }
    if (batch_operations.length > 500) batch_operations.splice(500);
  }
  saveDatabase();
  return res.json({
    status: "success",
    updated: updatedCount,
    ...(skippedForApproval
      ? { message: `${skippedForApproval} محتوا به دلیل نداشتن تایید داخلی برای کارفرما ارسال نشد.` }
      : {}),
  });
});

const EDIT_FIELDS: Record<string, string> = {
  title: "عنوان", caption: "کپشن", video_link: "لینک ویدیو", cover_link: "لینک کاور", org_id: "برند", collection_id: "مجموعه",
  content_type: "نوع محتوا", project_manager: "مدیر پروژه", assigned_colleagues: "همکاران", publish_date: "تاریخ انتشار",
  publish_time: "ساعت انتشار", publish_platforms: "پلتفرم‌ها", stages: "مراحل تولید", status: "وضعیت", priority: "اولویت", components_count: "تعداد اجزا",
};

/**
 * The edit form sends, with each field it changes, the value it had when the form was opened.
 * When someone else changed that field meanwhile, the save stops and says so instead of
 * silently overwriting their work. Fields nobody else touched are saved side by side.
 */
function editConflict(card: any, expected: any) {
  if (!expected || typeof expected !== "object") return null;
  const flat = (v: any): string => {
    if (v === null || v === undefined || v === "") return "";
    if (Array.isArray(v)) return v.length ? JSON.stringify(v.map(String).sort()) : "";
    if (typeof v === "object") return Object.keys(v).length ? JSON.stringify(Object.keys(v).sort().map((k) => [k, String(v[k])])) : "";
    return String(v).replace(/\r\n/g, "\n").trim();
  };
  const fields = Object.keys(EDIT_FIELDS).filter((f) => f in expected && flat(expected[f]) !== flat(card[f]));
  if (!fields.length) return null;
  const last = Array.isArray(card.activity_log) ? card.activity_log[0] : null;
  const who = last?.user || "";
  return {
    status: "error",
    code: "conflict",
    fields: fields.map((f) => ({ key: f, label: EDIT_FIELDS[f], current: card[f] ?? null })),
    changed_by: who,
    message: `هم‌زمان با شما «${fields.map((f) => EDIT_FIELDS[f]).join("، ")}»${who ? ` توسط ${who}` : ""} تغییر کرده است.`,
  };
}

subRouter.post("/update_content_details", (req: any, res) => {
  const {
    id,
    title,
    caption,
    video_link,
    cover_link,
    org_id,
    collection_id,
    content_type,
    project_manager,
    assigned_colleagues,
    publish_date,
    publish_time,
    publish_platforms,
    stages,
    status,
  } = req.body;
  const card = contents.find((c) => c.id == id);
  if (!card) return res.status(404).json({ status: "error", message: "کارت یافت نشد" });
  if (!canEditCard(req, card)) return forbidden(res);
  const date = publish_date !== undefined ? parseJalaliInput(publish_date) : null;
  if (date && !date.ok) return res.status(400).json({ status: "error", message: INVALID_DATE_MESSAGE });
  if (status !== undefined && blockedForClient(req, card, status)) {
    return res.status(400).json({ status: "error", message: SEND_TO_CLIENT_BLOCKED });
  }
  if (status !== undefined && !isCardStatus(status)) return res.status(400).json(UNKNOWN_STATUS);
  const conflict = req.body.force === true ? null : editConflict(card, req.body.expected);
  if (conflict) return res.status(409).json(conflict);
  // Assigned colleagues without content permissions may only work on the card itself.
  const isManager = hasPermission(req.user, CONTENT_PERMS);
  const changes: string[] = [];
  const oldStatus = card.status;
  const oldPublishDate = card.publish_date;
  const oldTitle = card.title;

  if (title !== undefined) card.title = title;
  if (caption !== undefined && caption !== card.caption) {
    if (!card.version_history) card.version_history = [];
    card.version_history.push({
      id: Date.now() + Math.random(),
      field: "caption",
      old_value: card.caption,
      new_value: caption,
      user: req.user.username,
      avatar: req.account?.avatar_url || "",
      timestamp: new Date().toISOString(),
    });
    if (card.version_history.length > 50) card.version_history.splice(0, card.version_history.length - 50);
    card.caption = caption;
  }
  if (video_link !== undefined) card.video_link = video_link;
  if (cover_link !== undefined) card.cover_link = cover_link;
  if (isManager) {
    if (org_id !== undefined) card.org_id = org_id ? toInt(org_id) : null;
    if (collection_id !== undefined) {
      if (typeof collection_id === "string" && collection_id.trim() && toInt(collection_id) === null) {
        card.collection_id = findOrCreateCollection(collection_id.trim(), card.org_id, req.body.collection_parent_id).id;
      } else {
        card.collection_id = collection_id ? toInt(collection_id) : null;
      }
    }
    if (project_manager !== undefined) card.project_manager = project_manager;
    if (assigned_colleagues !== undefined && Array.isArray(assigned_colleagues)) {
      const previous = card.assigned_colleagues || [];
      card.assigned_colleagues = assigned_colleagues;
      notifyNewAssignees(card, previous);
    }
  }
  if (project_manager !== undefined || assigned_colleagues !== undefined) dropManagerFromTeam(card);
  if (content_type !== undefined) card.content_type = content_type;
  if (req.body.priority !== undefined) {
    const next = cleanPriority(req.body.priority);
    if (next !== cleanPriority(card.priority)) changes.push(`اولویت را «${PRIORITY_NAMES[next]}» کرد`);
    card.priority = next;
  }
  if (date) card.publish_date = date.value;
  if (publish_time !== undefined) card.publish_time = publish_time;
  if (publish_platforms !== undefined) card.publish_platforms = publish_platforms;
  if (stages !== undefined) card.stages = stages;
  if (req.body.components_count !== undefined) card.components_count = req.body.components_count;
  if (req.body.attachments !== undefined && Array.isArray(req.body.attachments)) {
    card.attachments = req.body.attachments;
  }
  if (status !== undefined && status !== card.status) {
    notifyStatusChange(card, status);
    card.status = status;
  }

  if (title !== undefined && oldTitle !== title) changes.push("عنوان را تغییر داد");
  if (publish_date !== undefined && oldPublishDate !== card.publish_date) {
    changes.push(`تاریخ انتشار را از ${oldPublishDate || "نداشت"} به ${card.publish_date || "بدون تاریخ"} تغییر داد`);
  }
  if (status !== undefined && oldStatus !== status) {
    changes.push(`وضعیت را از ${oldStatus || "raw"} به ${status} تغییر داد`);
  }
  if (changes.length > 0) {
    logContentActivity(card, req, changes.join(" و "));
  } else if (caption !== undefined) {
    logContentActivity(card, req, "کپشن را ویرایش کرد");
  } else {
    logContentActivity(card, req, "جزئیات و مشخصات محتوا را ویرایش کرد");
  }
  saveDatabase();
  emitToStaff("content_updated", { contentId: card.id, card });
  const warnings =
    assigned_colleagues !== undefined && Array.isArray(assigned_colleagues)
      ? assignmentWarnings(resolveColleagueIds(assigned_colleagues).map((cid) => ({ colleague_id: cid, date: card.publish_date })))
      : [];
  return res.json({ status: "success", warnings });
});

function opOwner(op: any) {
  return typeof op.user === "object" && op.user ? op.user.username : op.user;
}

function canManageOperation(req: any, op: any) {
  return isAdmin(req.user) || opOwner(op) === req.user.username;
}

subRouter.get("/get_batch_operations", (req: any, res) => {
  const data = isAdmin(req.user)
    ? batch_operations
    : batch_operations.filter((op) => opOwner(op) === req.user.username);
  res.json({ status: "success", data });
});

/** True for a record made after an import: it only shares the id of an imported one deleted since. */
function madeAfter(item: any, operation: any) {
  return Date.parse(item?.created_at || "") > Date.parse(operation.timestamp || "") + 60_000;
}

/**
 * Undoes / redoes a card edit and returns the message for the user; when there was nothing
 * left to change it answers with the reason itself and returns null.
 */
function replayEdit(req: any, res: any, operation: any, direction: "undo" | "redo") {
  const r = replayCardEdit(operation, direction);
  const num = (n: number) => n.toLocaleString("fa-IR");
  if (!r.changed.length) {
    res.status(400).json({
      status: "error",
      message: r.kept
        ? "این مورد بعداً دوباره تغییر کرده است؛ برای از دست نرفتن تغییرات جدیدتر، چیزی عوض نشد."
        : "محتوای این عملیات دیگر وجود ندارد.",
    });
    return null;
  }
  for (const card of r.changed) {
    logContentActivity(card, req, `${direction === "undo" ? "لغو کرد" : "دوباره انجام داد"}: ${operation.title}`);
    emitToStaff("content_updated", { contentId: card.id, card });
  }
  const done = direction === "undo" ? "عملیات با موفقیت لغو شد" : "عملیات دوباره اعمال شد";
  return r.kept ? `${done}؛ در ${num(r.kept)} محتوا، بخش‌هایی که بعداً تغییر کرده بود دست نخورد` : done;
}

subRouter.post("/undo_batch_operation", (req: any, res) => {
  const operation = batch_operations.find((op) => op.id === req.body.batch_id);
  if (!operation) return res.status(404).json({ status: "error", message: "عملیات یافت نشد" });
  if (!canManageOperation(req, operation)) {
    return res.status(403).json({ status: "error", message: "شما مجاز به لغو این عملیات نیستید" });
  }
  if (operation.is_undone) {
    return res.status(400).json({ status: "error", message: "این عملیات قبلاً لغو شده است" });
  }
  let message: string | null = "عملیات با موفقیت لغو شد";
  if (operation.type === "batch_delete") {
    for (const binId of operation.deleted_bin_ids || []) {
      restoreBinItem(recycle_bin.find((b) => b.id === binId));
    }
  } else if (operation.type === "bulk_import") {
    operation.undo_bin_ids = [];
    for (const itemId of operation.item_ids || []) {
      const idx = contents.findIndex((c) => c.id === itemId);
      if (idx === -1 || madeAfter(contents[idx], operation)) continue;
      operation.undo_bin_ids.push(
        moveToRecycleBin("contents", contents[idx], contents[idx].title || "محتوای بدون عنوان", req.user),
      );
      contents.splice(idx, 1);
    }
  } else if (operation.type === "bulk_add") {
    const target = bulkTarget(operation.table);
    if (!target) return res.status(400).json({ status: "error", message: "نوع عملیات برای لغو پشتیبانی نمی‌شود" });
    operation.undo_bin_ids = [];
    for (const itemId of operation.item_ids || []) {
      const idx = target.findIndex((x) => x.id === itemId);
      if (idx === -1 || madeAfter(target[idx], operation)) continue;
      const item = target[idx];
      operation.undo_bin_ids.push(
        moveToRecycleBin(operation.table, item, item.title || item.org_name || item.name || item.asset_name || "مورد", req.user),
      );
      target.splice(idx, 1);
    }
  } else if (operation.type === "batch_edit") {
    message = replayEdit(req, res, operation, "undo");
    if (!message) return;
  } else {
    return res.status(400).json({ status: "error", message: "نوع عملیات برای لغو پشتیبانی نمی‌شود" });
  }
  operation.is_undone = true;
  saveDatabase();
  res.json({ status: "success", message });
});

subRouter.post("/redo_batch_operation", (req: any, res) => {
  const operation = batch_operations.find((op) => op.id === req.body.batch_id);
  if (!operation) return res.status(404).json({ status: "error", message: "عملیات یافت نشد" });
  if (!canManageOperation(req, operation)) {
    return res.status(403).json({ status: "error", message: "شما مجاز به انجام این عملیات نیستید" });
  }
  if (!operation.is_undone) {
    return res.status(400).json({ status: "error", message: "این عملیات لغو نشده است" });
  }
  let message: string | null = "عملیات دوباره اعمال شد";
  if (operation.type === "batch_delete") {
    for (const binId of operation.deleted_bin_ids || []) {
      reDeleteBinItem(recycle_bin.find((b) => b.id === binId));
    }
  } else if (operation.type === "bulk_import" || operation.type === "bulk_add") {
    for (const binId of operation.undo_bin_ids || []) {
      restoreBinItem(recycle_bin.find((b) => b.id === binId));
    }
  } else if (operation.type === "batch_edit") {
    message = replayEdit(req, res, operation, "redo");
    if (!message) return;
  } else {
    return res.status(400).json({ status: "error", message: "نوع عملیات پشتیبانی نمی‌شود" });
  }
  operation.is_undone = false;
  saveDatabase();
  res.json({ status: "success", message });
});

subRouter.post("/contents/:id/comments", (req: any, res) => {
  const card = contents.find((c) => c.id == req.params.id);
  if (!card) return res.status(404).json({ status: "error", message: "Not found" });
  if (!canEditCard(req, card)) return forbidden(res);
  const text = typeof req.body.text === "string" ? req.body.text.trim().slice(0, 5000) : "";
  if (!text) return res.status(400).json({ status: "error", message: "متن نظر خالی است" });
  if (!card.comments) card.comments = [];
  const comment = {
    id: Date.now() + Math.random(),
    user: req.user.username,
    avatar: req.account?.avatar_url || "",
    text,
    full_name: req.account?.full_name || req.user.username,
    mentions: Array.isArray(req.body.mentions) ? req.body.mentions.slice(0, 50) : [],
    parent_id: null as number | null,
    timestamp: new Date().toISOString(),
  };
  const parent = req.body.parent_id ? card.comments.find((c: any) => c.id == req.body.parent_id) : null;
  if (parent) comment.parent_id = parent.parent_id || parent.id;
  card.comments.push(comment);
  const notified = new Set<number>();
  if (parent) {
    const [authorId] = resolveColleagueIds([parent.user]);
    if (authorId && authorId != req.user.id) {
      notified.add(authorId);
      addNotification(
        "پاسخ به نظر شما",
        `${comment.full_name} در محتوای "${card.title}" به نظر شما پاسخ داد: ${text.slice(0, 200)}`,
        "colleague",
        authorId,
        "/my-projects",
        "mention",
        card.id,
      );
    }
  }
  for (const colleagueId of resolveColleagueIds(comment.mentions)) {
    if (notified.has(colleagueId)) continue;
    if (colleagueId == req.user.id) continue;
    addNotification(
      "اشاره در نظر",
      `${req.account?.full_name || req.user.username} در محتوای "${card.title}" به شما اشاره کرد.`,
      "colleague",
      colleagueId,
      "/my-projects",
      "mention",
      card.id,
    );
  }
  saveDatabase();
  emitToStaff("new_comment", { contentId: card.id, comment });
  res.json({ status: "success", comment });
});

subRouter.post("/contents/:id/attachments", (req: any, res) => {
  const card = contents.find((c) => c.id == req.params.id);
  if (!card) return res.status(404).json({ status: "error", message: "Not found" });
  if (!canEditCard(req, card)) return forbidden(res);
  const { name, url } = req.body;
  if (typeof url !== "string" || !/^(https?:\/\/|\/uploads\/)/i.test(url.trim())) {
    return res.status(400).json({ status: "error", message: "آدرس فایل نامعتبر است" });
  }
  if (!card.attachments) card.attachments = [];
  const attachment = {
    id: Date.now() + Math.random(),
    name: String(name || "فایل").slice(0, 200),
    url: url.trim(),
    uploader: req.user.username,
    avatar: req.account?.avatar_url || "",
    timestamp: new Date().toISOString(),
  };
  card.attachments.push(attachment);
  saveDatabase();
  emitToStaff("new_attachment", { contentId: card.id, attachment });
  res.json({ status: "success", attachment });
});

export default subRouter;
