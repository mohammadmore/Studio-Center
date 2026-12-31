import { colleagues, contents, leaves, settings, shoots, tasks } from "../store/state.js";
import { getRoleInfoForUser, hasPermission, isAdmin } from "./authUtils.js";
import { cardColleagueIds, resolveColleagueIds } from "./contentUtils.js";
import { addNotification } from "./logger.js";
import { jalaliDiffDays, normalizeJalaliDate, todayJalali } from "./helpers.js";

/** Statuses after which a card needs no more production work. */
export const FINISHED_STATUSES = ["done", "published", "archived", "ready_to_publish", "scheduled", "approved_by_client"];
/** Statuses that count as "delivered" for contracts and reports. */
export const DELIVERED_STATUSES = ["approved_by_client", "ready_to_publish", "scheduled", "published", "done"];

export function isFinished(card: any) {
  return FINISHED_STATUSES.includes(card?.status) || !!card?.is_archived;
}

export function colleagueName(id: any) {
  const c = colleagues.find((x) => x.id == id);
  return c ? c.full_name || c.username : "";
}

/** The colleague id of the card's project manager (stored as a name or username). */
export function managerId(card: any): number | null {
  return resolveColleagueIds(card?.project_manager ? [card.project_manager] : [])[0] ?? null;
}

export function stagePlan(card: any): Record<string, any> {
  if (!card.stage_plan || typeof card.stage_plan !== "object") card.stage_plan = {};
  return card.stage_plan;
}

/** The first stage (in the card's order) that is not completed yet. */
export function nextOpenStage(card: any, after?: string) {
  const stages: string[] = Array.isArray(card.stages) ? card.stages : [];
  const done: string[] = card.completed_stages || [];
  const start = after ? stages.indexOf(after) + 1 : 0;
  return stages.slice(Math.max(start, 0)).find((s) => !done.includes(s)) ?? stages.find((s) => !done.includes(s));
}

/** Tells whoever owns the next stage that it is their turn. */
export function onStageCompleted(card: any, stage: string) {
  const next = nextOpenStage(card, stage);
  const plan = stagePlan(card);
  if (next) {
    const ownerId = plan[next]?.owner_id;
    if (ownerId) {
      const due = plan[next]?.due_date ? ` (موعد: ${plan[next].due_date})` : "";
      addNotification(
        "نوبت شماست",
        `مرحله «${stage}» محتوای "${card.title}" تمام شد؛ مرحله «${next}» با شماست${due}.`,
        "colleague",
        ownerId,
        "/my-projects",
        "stage_handoff",
        card.id,
      );
    }
    return next;
  }
  const pm = managerId(card);
  if (pm) {
    addNotification(
      "همه مراحل تولید تمام شد",
      `همه مراحل محتوای "${card.title}" تکمیل شد و آماده بازبینی و ارسال است.`,
      "colleague",
      pm,
      "/depot",
      "stage_handoff",
      card.id,
    );
  }
  return null;
}

/** Approved leave that covers the given Jalali date, if any. */
export function leaveOn(colleagueId: any, date: string) {
  const d = normalizeJalaliDate(date);
  if (!d) return null;
  return (
    leaves.find(
      (l) =>
        l.user_id == colleagueId &&
        (l.status === "approved" || l.status === "pending") &&
        normalizeJalaliDate(l.start_date) <= d &&
        normalizeJalaliDate(l.end_date || l.start_date) >= d,
    ) || null
  );
}

/** Open cards assigned to a colleague (as team member, stage owner or manager). */
export function openCardsOf(colleagueId: number) {
  return contents.filter((c) => {
    if (isFinished(c)) return false;
    if (cardColleagueIds(c).includes(colleagueId)) return true;
    return Object.values(c.stage_plan || {}).some((p: any) => p?.owner_id == colleagueId);
  });
}

/**
 * A person's open work, counted one way everywhere (workload page, "busiest", capacity
 * warnings): each unfinished stage they own on a card still in production, plus each such
 * card they are on the team of without owning any of its stages. Finished, published and
 * archived cards do not count.
 */
export function openWorkOf(colleagueId: number) {
  const stages: { card: any; stage: string; plan: any }[] = [];
  const teamCards: any[] = [];
  for (const card of contents) {
    if (isFinished(card)) continue;
    const plan = card.stage_plan && typeof card.stage_plan === "object" ? card.stage_plan : {};
    const cardStages: string[] = Array.isArray(card.stages) ? card.stages : [];
    const done: string[] = Array.isArray(card.completed_stages) ? card.completed_stages : [];
    let owns = false;
    for (const stage of cardStages) {
      if (plan[stage]?.owner_id != colleagueId) continue;
      owns = true;
      if (!done.includes(stage)) stages.push({ card, stage, plan: plan[stage] });
    }
    if (!owns && cardColleagueIds(card).includes(colleagueId)) teamCards.push(card);
  }
  return { stages, teamCards, total: stages.length + teamCards.length };
}

const OVERLOAD_THRESHOLD = 12;

/**
 * Warnings shown when work is assigned: the person is on leave on the date the
 * work is due, or already has a lot of open work.
 */
export function assignmentWarnings(assignments: { colleague_id: any; date?: string; label?: string }[]) {
  const warnings: string[] = [];
  const seen = new Set<string>();
  for (const a of assignments) {
    const name = colleagueName(a.colleague_id);
    if (!name) continue;
    const date = normalizeJalaliDate(a.date);
    const leave = date ? leaveOn(a.colleague_id, date) : null;
    if (leave) {
      const key = `leave:${a.colleague_id}:${date}`;
      if (!seen.has(key)) {
        seen.add(key);
        const state = leave.status === "approved" ? "مرخصی" : "درخواست مرخصی";
        warnings.push(`${name} در تاریخ ${date}${a.label ? ` (${a.label})` : ""} ${state} دارد (${leave.start_date} تا ${leave.end_date || leave.start_date}).`);
      }
    }
    const key = `load:${a.colleague_id}`;
    if (!seen.has(key)) {
      seen.add(key);
      const open = openWorkOf(Number(a.colleague_id)).total;
      const capacity = Number(colleagues.find((c) => c.id == a.colleague_id)?.capacity) || OVERLOAD_THRESHOLD;
      if (open >= capacity) warnings.push(`${name} هم‌اکنون ${open.toLocaleString("fa-IR")} کار باز دارد (ظرفیت: ${capacity.toLocaleString("fa-IR")}).`);
    }
  }
  return warnings;
}

export function internalApprovalRequired() {
  return !!settings.workflow?.internal_approval_required;
}

export function latestVersion(card: any) {
  const versions = Array.isArray(card.review_versions) ? card.review_versions : [];
  return versions[versions.length - 1] || null;
}

/**
 * With internal approval switched on, a card may only go to the client after its
 * latest version was approved inside the studio (approvers themselves may skip it).
 */
export function canSendToClient(card: any, user: any) {
  if (!internalApprovalRequired()) return true;
  if (hasPermission(user, "approve_content")) return true;
  const v = latestVersion(card);
  return !!v && (v.internal?.status === "approved" || v.internal?.status === "skipped");
}

export const SEND_TO_CLIENT_BLOCKED = "این محتوا هنوز تایید داخلی نشده است. ابتدا نسخه را برای تایید داخلی ارسال کنید.";

/** Whoever has to make the change: owners of the card's last owned stage, plus its manager. */
export function revisionOwnerIds(card: any): number[] {
  const plan = card?.stage_plan && typeof card.stage_plan === "object" ? card.stage_plan : {};
  const stages: string[] = Array.isArray(card?.stages) ? card.stages : [];
  const ids = new Set<number>();
  for (let i = stages.length - 1; i >= 0; i--) {
    const owner = Number(plan[stages[i]]?.owner_id);
    if (owner && owner !== 1) {
      ids.add(owner);
      break;
    }
  }
  const pm = managerId(card);
  if (pm) ids.add(pm);
  return [...ids];
}

export function revisionRounds(card: any) {
  return (card.review_versions || []).filter((v: any) => v.client?.status === "rejected").length;
}

function remindOnce(target: any, key: string, today: string) {
  if (target[key] === today) return false;
  target[key] = today;
  return true;
}

/**
 * Daily: reminds stage owners a day before and on the due date; overdue stages go
 * to the owner and the project manager, and to the admins after two days.
 */
export function checkStageDeadlines(today = todayJalali()) {
  let changed = false;
  for (const card of contents) {
    if (isFinished(card) || !card.stage_plan) continue;
    const done: string[] = card.completed_stages || [];
    for (const [stage, plan] of Object.entries<any>(card.stage_plan)) {
      if (!plan?.due_date || done.includes(stage) || !(card.stages || []).includes(stage)) continue;
      const days = jalaliDiffDays(today, plan.due_date);
      if (!Number.isFinite(days)) continue;
      if (days >= 0 && days <= 1 && plan.owner_id && remindOnce(plan, "reminded_on", today)) {
        addNotification(
          days === 0 ? "موعد امروز" : "موعد فردا",
          `مرحله «${stage}» محتوای "${card.title}" ${days === 0 ? "امروز" : "فردا"} (${plan.due_date}) باید تحویل شود.`,
          "colleague",
          plan.owner_id,
          "/my-projects",
          "stage_due",
          card.id,
        );
        changed = true;
      }
      if (days < 0 && remindOnce(plan, "overdue_notified_on", today)) {
        const late = (-days).toLocaleString("fa-IR");
        const owner = colleagueName(plan.owner_id) || "بدون مسئول";
        const text = `مرحله «${stage}» محتوای "${card.title}" (${owner}) ${late} روز از موعد ${plan.due_date} عقب است.`;
        if (plan.owner_id) addNotification("مرحله عقب افتاده", text, "colleague", plan.owner_id, "/my-projects", "stage_overdue", card.id);
        const pm = managerId(card);
        if (pm && pm != plan.owner_id) addNotification("ارجاع: مرحله عقب افتاده", text, "colleague", pm, "/depot", "stage_overdue", card.id);
        if (-days >= 2) addNotification("ارجاع به مدیریت: تاخیر در تولید", text, "admin", null, "/depot", "stage_overdue", card.id);
        changed = true;
      }
    }
  }
  return changed;
}

/** Shoots a colleague is on for a Jalali date (used by workload and ICS). */
export function shootsOn(colleagueId: any, date: string) {
  const d = normalizeJalaliDate(date);
  return shoots.filter(
    (s) => s.status !== "cancelled" && normalizeJalaliDate(s.date) === d && (s.crew || []).some((m: any) => m.colleague_id == colleagueId),
  );
}

const CLIENT_REMIND_EVERY_DAYS = 2;

/**
 * Daily: a card waiting for the brand's decision for two days or more reminds the brand
 * (through its notification channels: SMS, e-mail, Telegram, Bale), then every two days.
 * When its publish date is two days away or less, the project manager and the admins hear too.
 */
export function remindPendingClientReviews(today = todayJalali(), now = Date.now()) {
  let changed = false;
  for (const card of contents) {
    if (!["client_review", "pending_client_review"].includes(card.status) || !card.org_id || card.is_archived) continue;
    if (!card.client_review_since) {
      card.client_review_since = new Date(now).toISOString();
      changed = true;
      continue;
    }
    const waitedDays = Math.floor((now - Date.parse(card.client_review_since)) / 86400000);
    const lastReminder = card.client_reminded_on ? jalaliDiffDays(card.client_reminded_on, today) : Infinity;
    if (waitedDays >= CLIENT_REMIND_EVERY_DAYS && lastReminder >= CLIENT_REMIND_EVERY_DAYS) {
      addNotification(
        "یادآوری: محتوا منتظر تایید شماست",
        `محتوای "${card.title}" ${waitedDays.toLocaleString("fa-IR")} روز است منتظر بررسی و تایید شماست.`,
        "client",
        card.org_id,
        "/client-review?open=" + card.id,
        "client_review",
        card.id,
      );
      card.client_reminded_on = today;
      changed = true;
    }
    const publish = normalizeJalaliDate(card.publish_date);
    const left = publish ? jalaliDiffDays(today, publish) : NaN;
    if (Number.isFinite(left) && left <= 2 && card.publish_risk_notified_on !== today) {
      const text = `محتوای "${card.title}" ${left < 0 ? "از تاریخ انتشار گذشته" : left === 0 ? "امروز منتشر می‌شود" : `${left.toLocaleString("fa-IR")} روز دیگر منتشر می‌شود`} و هنوز تایید کارفرما را ندارد.`;
      addNotification("تایید کارفرما نزدیک انتشار", text, "admin", null, "/depot?open=" + card.id, "client_review_late", card.id);
      const pm = managerId(card);
      if (pm) addNotification("تایید کارفرما نزدیک انتشار", text, "colleague", pm, "/depot?open=" + card.id, "client_review_late", card.id);
      card.publish_risk_notified_on = today;
      changed = true;
    }
  }
  return changed;
}

/** Tells the managers, and every active colleague whose role names this part of the work (not merely implies it). */
export function notifyInCharge(perm: string, title: string, text: string, link: string, type: string, targetId: any = null) {
  addNotification(title, text, "admin", null, link, type, targetId);
  for (const c of colleagues) {
    if (c.is_active === 0 || c.is_active === false || isAdmin(c) || !getRoleInfoForUser(c).permissions.includes(perm)) continue;
    addNotification(title, text, "colleague", c.id, link, type, targetId);
  }
}

/** Reminders of tasks without a card: once when due tomorrow or today, once after the date passed. */
export function checkTaskDeadlines(today = todayJalali()) {
  let changed = false;
  for (const t of tasks) {
    if (t.status === "done" || !t.due_date || !t.assignee_id) continue;
    const days = jalaliDiffDays(today, t.due_date);
    if (!Number.isFinite(days)) continue;
    if (days >= 0 && days <= 1 && !t.reminded_on) {
      t.reminded_on = today;
      addNotification(days === 0 ? "موعد امروز" : "موعد فردا", `کار «${t.title}» ${days === 0 ? "امروز" : "فردا"} موعد دارد.`, "colleague", t.assignee_id, "/tasks", "task_due", t.id);
      changed = true;
    } else if (days < 0 && !t.overdue_notified_on) {
      t.overdue_notified_on = today;
      const line = `کار «${t.title}» از موعد ${t.due_date} گذشته است.`;
      addNotification("کار عقب افتاده", line, "colleague", t.assignee_id, "/tasks", "task_due", t.id);
      if (t.created_by && t.created_by != t.assignee_id) addNotification("کار عقب افتاده", `${colleagueName(t.assignee_id)}: ${line}`, "colleague", t.created_by, "/tasks", "task_due", t.id);
      changed = true;
    }
  }
  return changed;
}
