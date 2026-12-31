import express from "express";
import { contents, invoices, organizations, requests } from "../../store/state.js";
import { docType, visibleToClient } from "./finances.js";
import { emitToStaff } from "../../utils/socket.js";
import { saveDatabase } from "../../store/db.js";
import { clientOrgId, isClient } from "../../middleware/auth.js";
import { hasPermission } from "../../utils/authUtils.js";
import { addNotification, logContentActivity } from "../../utils/logger.js";
import { toInt } from "../../utils/helpers.js";
import { cardColleagueIds } from "../../utils/contentUtils.js";
import { latestVersion, revisionOwnerIds, revisionRounds } from "../../utils/workflowUtils.js";

const subRouter = express.Router();

const AWAITING_CLIENT = ["client_review", "pending_client_review"];

/**
 * A card is reviewed while it waits for the brand. Afterwards the brand may still change its
 * mind, until the studio moves the card on; "needs revision" also comes from the studio's own
 * check, so there it takes an earlier decision of the brand.
 */
function openForReview(card: any) {
  if (AWAITING_CLIENT.includes(card.status) || card.status === "approved_by_client") return true;
  return card.status === "needs_revision" && Array.isArray(card.client_reviews) && card.client_reviews.length > 0;
}

// Internal notes and history are not meant for the brand's eyes.
export function clientView(c: any) {
  const { activity_log, version_history, comments, review_versions, stage_plan, client_review_undo, thread, auto_publish, ...rest } = c;
  const versions = (review_versions || []).filter((v: any) => v.sent_to_client_at);
  const last = versions[versions.length - 1];
  if (!rest.delivered_at) delete rest.deliverables;
  return {
    ...rest,
    can_review: openForReview(c),
    versions_count: versions.length,
    has_versions: versions.length > 0,
    thread_count: Array.isArray(thread) ? thread.length : 0,
    preview_files: last ? (last.files || []).slice(0, 4).map((f: any) => ({ url: f.url, name: f.name, type: f.type })) : [],
  };
}

subRouter.get("/get_client_data", (req, res) => {
  // A client only ever sees its own organisation, whatever org_id is asked for.
  const orgId = isClient(req) ? clientOrgId(req) : toInt(req.query.org_id);
  if (!isClient(req) && !hasPermission((req as any).user, ["client-portal", "organizations"])) {
    return res.status(403).json({ status: "error", message: "عدم دسترسی" });
  }
  if (!orgId) return res.json({ status: "success", pending: [] });
  const pending = contents
    .filter((c) => c.org_id == orgId)
    .reverse()
    .map((c) => (isClient(req) ? clientView(c) : c));
  res.json({ status: "success", pending });
});

const REVISION_TAGS = ["متن", "رنگ", "کپشن", "زمان انتشار", "تصویر", "صدا", "زیرنویس", "لوگو"];
const UNDO_WINDOW_MS = 2 * 60 * 1000;

function canReview(req: any) {
  return isClient(req) || hasPermission(req.user, ["client-portal", "organizations"]);
}

function reviewerName(req: any) {
  return isClient(req) ? req.account?.contact_name || req.account?.org_name || "کارفرما" : req.user.username;
}

/** Applies one client decision to a card. Returns an error message, or the result. */
function applyClientReview(req: any, item: any, action: "approve" | "reject", comment: unknown, tags: unknown) {
  const tagList = Array.isArray(tags) ? tags.map(String).filter((t) => REVISION_TAGS.includes(t)) : [];
  let commentText = typeof comment === "string" ? comment.trim().slice(0, 2000) : "";
  if (action === "reject" && tagList.length) commentText = `[${tagList.join("، ")}] ${commentText}`.trim();
  const version = latestVersion(item);
  const openNotes = (version?.feedback || []).filter((f: any) => f.author_type === "client" && !f.resolved).length;
  if (action === "reject" && !commentText && !openNotes) {
    return { error: "لطفاً بنویسید چه چیزی باید اصلاح شود تا تیم سریع‌تر اقدام کند." };
  }
  const reviewer = reviewerName(req);
  item.client_review_undo = {
    status: item.status,
    client_comment: item.client_comment ?? null,
    version_client: version ? { ...(version.client || {}) } : null,
    feedback_len: version ? (version.feedback || []).length : 0,
    by: reviewer,
    at: Date.now(),
  };
  item.status = action === "approve" ? "approved_by_client" : "needs_revision";
  if (commentText) item.client_comment = commentText;
  else if (action === "approve") item.client_comment = "";
  // Every decision is kept, so an earlier comment is never overwritten.
  item.client_reviews = Array.isArray(item.client_reviews) ? item.client_reviews : [];
  item.client_reviews.push({
    decision: action,
    comment: commentText,
    tags: tagList,
    by: reviewer,
    version: version?.v ?? null,
    at: new Date().toISOString(),
  });
  if (version && version.sent_to_client_at) {
    version.client = { status: action === "approve" ? "approved" : "rejected", at: new Date().toISOString(), by: reviewer, comment: commentText };
    if (commentText) {
      version.feedback = version.feedback || [];
      version.feedback.push({
        id: Date.now(),
        author: reviewer,
        author_type: isClient(req) ? "client" : "staff",
        text: `${action === "approve" ? "تایید" : "درخواست اصلاح"}: ${commentText}`,
        file_index: 0,
        timecode: null,
        x: null,
        y: null,
        parent_id: null,
        resolved: action === "approve",
        at: new Date().toISOString(),
      });
    }
  }
  const org = organizations.find((o) => o.id == item.org_id);
  const actionFa = action === "approve" ? "تایید شد" : "رد شد (نیازمند اصلاح)";
  logContentActivity(item, req, `بررسی کارفرما: ${actionFa}`);
  const rounds = revisionRounds(item);
  const limit = Number(org?.contract?.revision_limit) || 0;
  const overLimit = action === "reject" && limit > 0 && rounds > limit;
  const details =
    (commentText ? ` توضیحات: ${commentText}` : "") +
    (overLimit ? ` — تعداد دور اصلاح (${rounds}) از سقف قرارداد (${limit}) گذشت.` : "");
  addNotification(
    "نتیجه بررسی محتوا",
    `محتوای "${item.title}" توسط نماینده ${org ? org.org_name : ""} ${actionFa}.${details}`,
    "admin",
    null,
    "/depot",
    "review_result",
    item.id,
  );
  // A change request goes to whoever has to make the change; an approval to the whole team.
  const owners = action === "reject" ? revisionOwnerIds(item) : [];
  const targets = owners.length ? owners : cardColleagueIds(item);
  for (const colleagueId of targets) {
    addNotification(
      action === "reject" ? "اصلاحیه کارفرما برای شما" : "بررسی محتوا توسط کارفرما",
      `محتوای "${item.title}" ${actionFa}.${details}`,
      "colleague",
      colleagueId,
      "/my-projects",
      "review_result",
      item.id,
    );
  }
  return { rounds, limit, overLimit };
}

function findReviewable(req: any, res: any, id: unknown) {
  const item = contents.find((c) => c.id == (id as any));
  if (!item) {
    res.status(404).json({ status: "error", message: "محتوا یافت نشد" });
    return null;
  }
  if (isClient(req) && item.org_id != clientOrgId(req)) {
    res.status(403).json({ status: "error", message: "شما مجاز به دسترسی به محتوای این سازمان نیستید" });
    return null;
  }
  return item;
}

subRouter.get("/revision_tags", (_req, res) => res.json({ status: "success", data: REVISION_TAGS }));

subRouter.post("/client_review", (req: any, res) => {
  const { content_id, action, comment, tags } = req.body;
  if (!canReview(req)) return res.status(403).json({ status: "error", message: "عدم دسترسی" });
  if (action !== "approve" && action !== "reject") {
    return res.status(400).json({ status: "error", message: "عملیات نامعتبر" });
  }
  const item = findReviewable(req, res, content_id);
  if (!item) return;
  if (!openForReview(item)) {
    return res.status(400).json({ status: "error", message: "این محتوا الان منتظر بررسی نیست؛ صفحه را تازه کنید." });
  }
  const r: any = applyClientReview(req, item, action, comment, tags);
  if (r.error) return res.status(400).json({ status: "error", message: r.error });
  saveDatabase();
  res.json({
    status: "success",
    message: "وضعیت آپدیت شد",
    revision_rounds: r.rounds,
    revision_limit: r.limit,
    over_limit: r.overLimit,
    undo_seconds: UNDO_WINDOW_MS / 1000,
  });
});

/** Approves several cards at once; cards that are not waiting for the client are skipped. */
subRouter.post("/client_review_bulk", (req: any, res) => {
  if (!canReview(req)) return res.status(403).json({ status: "error", message: "عدم دسترسی" });
  const ids = Array.isArray(req.body.ids) ? req.body.ids.slice(0, 200) : [];
  let done = 0;
  for (const id of ids) {
    const item = contents.find((c) => c.id == id);
    if (!item || (isClient(req) && item.org_id != clientOrgId(req))) continue;
    if (!AWAITING_CLIENT.includes(item.status)) continue;
    const r: any = applyClientReview(req, item, "approve", "", []);
    if (!r.error) done++;
  }
  if (done) saveDatabase();
  res.json({ status: "success", approved: done, message: `${done.toLocaleString("fa-IR")} محتوا تایید شد` });
});

/** Takes back the client's last decision within a short window. */
subRouter.post("/client_review_undo", (req: any, res) => {
  if (!canReview(req)) return res.status(403).json({ status: "error", message: "عدم دسترسی" });
  const item = findReviewable(req, res, req.body.content_id);
  if (!item) return;
  const u = item.client_review_undo;
  if (!u || Date.now() - Number(u.at) > UNDO_WINDOW_MS || u.by !== reviewerName(req)) {
    return res.status(400).json({ status: "error", message: "زمان برگرداندن این تصمیم گذشته است" });
  }
  // The studio moved the card on in the meantime.
  if (!["approved_by_client", "needs_revision"].includes(item.status)) {
    return res.status(400).json({ status: "error", message: "استودیو کار روی این محتوا را ادامه داده است؛ اگر نظرتان عوض شده در گفت‌وگو بنویسید." });
  }
  item.status = u.status;
  item.client_comment = u.client_comment ?? "";
  if (Array.isArray(item.client_reviews)) item.client_reviews.pop();
  const version = latestVersion(item);
  if (version && u.version_client) {
    version.client = u.version_client;
    if (Array.isArray(version.feedback)) version.feedback.length = Math.min(version.feedback.length, u.feedback_len);
  }
  delete item.client_review_undo;
  logContentActivity(item, req, "تصمیم کارفرما را برگرداند");
  addNotification("تصمیم کارفرما برگشت", `تصمیم قبلی درباره محتوای "${item.title}" پس گرفته شد؛ محتوا دوباره منتظر بررسی است.`, "admin", null, "/depot", "review_result", item.id);
  for (const colleagueId of cardColleagueIds(item)) {
    addNotification("تصمیم کارفرما برگشت", `تصمیم قبلی درباره محتوای "${item.title}" پس گرفته شد؛ محتوا دوباره منتظر بررسی است.`, "colleague", colleagueId, "/my-projects", "review_result", item.id);
  }
  saveDatabase();
  res.json({ status: "success", message: "تصمیم برگردانده شد" });
});


/** What is waiting on the client right now, for the dashboard strip and the menu counters. */
subRouter.get("/client_todo", (req: any, res) => {
  const orgId = isClient(req) ? clientOrgId(req) : toInt(req.query.org_id);
  if (!isClient(req) && !hasPermission(req.user, ["client-portal", "organizations"])) {
    return res.status(403).json({ status: "error", message: "عدم دسترسی" });
  }
  const mine = contents.filter((c) => c.org_id == orgId && !c.is_archived && c.status !== "archived");
  const docs = invoices.filter((i) => i.org_id == orgId && visibleToClient(i));
  const weekAgo = Date.now() - 7 * 86400000;
  const awaiting = mine.filter((c) => AWAITING_CLIENT.includes(c.status));
  const data = {
    review: awaiting.length,
    review_first_id: awaiting[0]?.id ?? null,
    quotes: docs.filter((i) => docType(i) === "quote" && !i.client_decision && !["rejected", "converted", "accepted"].includes(i.status)).length,
    invoices: docs.filter((i) => docType(i) === "invoice" && !["paid", "cancelled", "draft"].includes(i.status) && Number(i.total) > 0 && Number(i.paid_amount || 0) < Number(i.total)).length,
    files: mine.filter((c) => c.delivered_at && Date.parse(c.delivered_at) > weekAgo).length,
    requests: requests.filter((r) => r.org_id == orgId && r.status === "needs_info").length,
    messages: mine.filter((c) => {
      const t = Array.isArray(c.thread) ? c.thread : [];
      return t.length && t[t.length - 1].author_type === "staff" && !t[t.length - 1].read_by_client;
    }).length,
  };
  res.json({ status: "success", data });
});

/** Managers see every card's conversation; other colleagues only those of cards they work on. */
function staffMayTalk(req: any, item: any) {
  if (hasPermission(req.user, ["depot", "client-portal", "organizations"])) return true;
  return cardColleagueIds(item).includes(Number(req.user?.id));
}

/** A plain conversation under each content card, between the studio and the brand. */
subRouter.get("/content_thread", (req: any, res) => {
  const item = findReviewable(req, res, req.query.id);
  if (!item) return;
  if (!isClient(req) && !staffMayTalk(req, item)) {
    return res.status(403).json({ status: "error", message: "عدم دسترسی" });
  }
  const thread = Array.isArray(item.thread) ? item.thread : [];
  // Opening the thread marks the other side's messages as read.
  const side = isClient(req) ? "client" : "staff";
  let changed = false;
  for (const m of thread) {
    if (m.author_type !== side && !m[`read_by_${side}`]) {
      m[`read_by_${side}`] = true;
      changed = true;
    }
  }
  if (changed) saveDatabase();
  res.json({ status: "success", data: thread, title: item.title });
});

subRouter.post("/content_thread", (req: any, res) => {
  const item = findReviewable(req, res, req.body.id);
  if (!item) return;
  if (!isClient(req) && !staffMayTalk(req, item)) {
    return res.status(403).json({ status: "error", message: "عدم دسترسی" });
  }
  const body = typeof req.body.text === "string" ? req.body.text.trim().slice(0, 2000) : "";
  if (!body) return res.status(400).json({ status: "error", message: "متن پیام خالی است" });
  item.thread = Array.isArray(item.thread) ? item.thread : [];
  const client = isClient(req);
  const msg = {
    id: Date.now(),
    author: client ? reviewerName(req) : req.user.full_name || req.user.username,
    author_type: client ? "client" : "staff",
    text: body,
    at: new Date().toISOString(),
  };
  item.thread.push(msg);
  if (client) {
    const org = organizations.find((o) => o.id == item.org_id);
    const text = `${org?.org_name || "کارفرما"} درباره «${item.title}» نوشت: ${body.slice(0, 200)}`;
    const owners = revisionOwnerIds(item);
    const targets = owners.length ? owners : cardColleagueIds(item);
    if (targets.length) {
      for (const id of targets) addNotification("پیام کارفرما", text, "colleague", id, "/depot?open=" + item.id, "client_message", item.id);
    } else {
      addNotification("پیام کارفرما", text, "admin", null, "/depot?open=" + item.id, "client_message", item.id);
    }
  } else if (item.org_id) {
    addNotification("پیام استودیو", `درباره «${item.title}»: ${body.slice(0, 200)}`, "client", item.org_id, "/client-review?open=" + item.id, "client_message", item.id);
  }
  saveDatabase();
  emitToStaff("content_updated", { contentId: item.id, card: item });
  res.json({ status: "success", data: item.thread });
});

export default subRouter;
