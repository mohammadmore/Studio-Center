import express from "express";
import { colleagues, contents, expenses, organizations, payouts, tasks, team_messages, time_entries } from "../../store/state.js";
import { saveDatabase } from "../../store/db.js";
import { checkPermission } from "../../middleware/auth.js";
import { hasPermission } from "../../utils/authUtils.js";
import { cleanPriority, priorityRank, resolveColleagueIds } from "../../utils/contentUtils.js";
import { INVALID_DATE_MESSAGE, nextId, normalizeJalaliDate, parseAmount, parseJalaliInput, todayJalali, toInt } from "../../utils/helpers.js";
import { addNotification } from "../../utils/logger.js";
import { emitToStaff } from "../../utils/socket.js";

/** What concerns the team itself rather than one content card: tasks, the team's chat and colleagues' pay. */
const subRouter = express.Router();

function fail(res: any, code: number, message: string) {
  return res.status(code).json({ status: "error", message });
}
const text = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const nameOf = (id: any) => {
  const c = colleagues.find((x) => x.id == id);
  return c?.full_name || c?.username || "";
};
const isActive = (c: any) => !!c && c.is_active !== 0 && c.is_active !== false;

// ───────────────────────────── Tasks without a content card ─────────────────────────────

const seesAllTasks = (user: any) => hasPermission(user, "workload");
const mayManageTask = (user: any, t: any) => t.created_by == user.id || seesAllTasks(user);

function taskView(t: any, user: any) {
  return {
    ...t,
    assignee_name: nameOf(t.assignee_id),
    creator_name: nameOf(t.created_by),
    org_name: organizations.find((o) => o.id == t.org_id)?.org_name || "",
    can_manage: mayManageTask(user, t),
  };
}

subRouter.get("/tasks", (req: any, res) => {
  const me = Number(req.user.id);
  const all = req.query.scope === "all" && seesAllTasks(req.user);
  const done = req.query.status === "done";
  const data = tasks
    .filter((t) => (all || t.assignee_id == me || t.created_by == me) && (t.status === "done") === done)
    .sort((a, b) =>
      done
        ? String(b.done_at || "").localeCompare(String(a.done_at || ""))
        : priorityRank(a.priority) - priorityRank(b.priority) || String(a.due_date || "9999").localeCompare(String(b.due_date || "9999")) || a.id - b.id,
    )
    .slice(0, 300)
    .map((t) => taskView(t, req.user));
  res.json({ status: "success", data, can_see_all: seesAllTasks(req.user) });
});

function notifyAssignee(t: any, byId: any) {
  if (!t.assignee_id || t.assignee_id == byId) return;
  addNotification(
    t.priority === "urgent" ? "کار فوری برای شما" : "کار تازه برای شما",
    `${nameOf(byId)}: «${t.title}»${t.due_date ? ` — موعد ${t.due_date}` : ""}`,
    "colleague",
    t.assignee_id,
    "/tasks",
    "task_assigned",
    t.id,
  );
}

subRouter.post("/tasks", (req: any, res) => {
  const { action } = req.body;
  const me = Number(req.user.id);
  if (action === "save") {
    const existing = req.body.id ? tasks.find((t) => t.id == req.body.id) : null;
    if (req.body.id && !existing) return fail(res, 404, "کار یافت نشد");
    if (existing && !mayManageTask(req.user, existing)) return fail(res, 403, "فقط سازنده‌ی کار می‌تواند آن را ویرایش کند");
    const title = text(req.body.title, 200);
    if (!title) return fail(res, 400, "عنوان کار را بنویسید");
    const date = parseJalaliInput(req.body.due_date);
    if (!date.ok) return fail(res, 400, INVALID_DATE_MESSAGE);
    const assignee = toInt(req.body.assignee_id) || me;
    if (!isActive(colleagues.find((c) => c.id == assignee))) return fail(res, 400, "مسئول انتخاب‌شده معتبر نیست");
    const org = toInt(req.body.org_id);
    const fields = {
      title,
      note: text(req.body.note, 3000),
      assignee_id: assignee,
      org_id: org && organizations.some((o) => o.id == org) ? org : null,
      due_date: date.value,
      priority: cleanPriority(req.body.priority),
    };
    if (existing) {
      const changedOwner = existing.assignee_id != assignee;
      // A new date gets its own reminders.
      if (existing.due_date !== fields.due_date) { delete existing.reminded_on; delete existing.overdue_notified_on; }
      Object.assign(existing, fields);
      if (changedOwner) notifyAssignee(existing, me);
      saveDatabase();
      return res.json({ status: "success", message: "کار ویرایش شد", data: taskView(existing, req.user) });
    }
    const task = { id: nextId(tasks), ...fields, status: "open", created_by: me, created_at: new Date().toISOString() };
    tasks.push(task);
    notifyAssignee(task, me);
    saveDatabase();
    return res.json({ status: "success", message: "کار ثبت شد", data: taskView(task, req.user) });
  }
  const task = tasks.find((t) => t.id == req.body.id);
  if (!task) return fail(res, 404, "کار یافت نشد");
  if (action === "done" || action === "reopen") {
    if (task.assignee_id != me && !mayManageTask(req.user, task)) return fail(res, 403, "عدم دسترسی");
    const finish = action === "done";
    if ((task.status === "done") !== finish) {
      task.status = finish ? "done" : "open";
      if (finish) task.done_at = new Date().toISOString();
      else delete task.done_at;
      if (finish && task.created_by != me) {
        addNotification("کار انجام شد", `${nameOf(me)} کار «${task.title}» را انجام داد.`, "colleague", task.created_by, "/tasks", "task_done", task.id);
      }
      saveDatabase();
    }
    return res.json({ status: "success", message: finish ? "انجام شد" : "دوباره باز شد" });
  }
  if (action === "delete") {
    if (!mayManageTask(req.user, task)) return fail(res, 403, "فقط سازنده‌ی کار می‌تواند آن را حذف کند");
    tasks.splice(tasks.indexOf(task), 1);
    saveDatabase();
    return res.json({ status: "success", message: "حذف شد" });
  }
  fail(res, 400, "عملیات نامعتبر");
});

// ───────────────────────────── The team's chat and announcements ─────────────────────────────

const MAX_TEAM_MESSAGES = 5000;
const PAGE = 50;
export const mayAnnounce = (user: any) => hasPermission(user, ["team", "settings"]);

function messageView(m: any, me: number) {
  const author = colleagues.find((c) => c.id == m.author_id);
  const seen: number[] = Array.isArray(m.seen_by) ? m.seen_by : [];
  return {
    id: m.id,
    kind: m.kind,
    text: m.text,
    files: m.files || [],
    at: m.at,
    author_id: m.author_id,
    author: author?.full_name || author?.username || m.author_name || "",
    avatar_url: author?.avatar_url || "",
    mine: m.author_id == me,
    ...(m.kind === "announcement" ? { seen: seen.includes(me) || m.author_id == me, seen_count: seen.length } : {}),
  };
}

/** Messages of the team chat this colleague has not read yet. */
export function teamUnread(me: number) {
  const last = Number(colleagues.find((c) => c.id == me)?.team_read_id) || 0;
  return team_messages.filter((m) => m.id > last && m.author_id != me).length;
}

/** Announcements this colleague has not confirmed yet (those made before they joined are skipped). */
export function unseenAnnouncements(me: number) {
  const joined = String(colleagues.find((c) => c.id == me)?.created_at || "");
  return team_messages
    .filter((m) => m.kind === "announcement" && m.author_id != me && !(m.seen_by || []).includes(me) && (!joined || m.at >= joined))
    .slice(-5)
    .map((m) => messageView(m, me));
}

subRouter.get("/team_messages", (req: any, res) => {
  const me = Number(req.user.id);
  const before = toInt(req.query.before) || Infinity;
  const list = team_messages.filter((m) => m.id < before && (req.query.kind !== "announcement" || m.kind === "announcement"));
  res.json({
    status: "success",
    data: list.slice(-PAGE).map((m) => messageView(m, me)),
    has_more: list.length > PAGE,
    can_announce: mayAnnounce(req.user),
    read_id: Number(colleagues.find((c) => c.id == me)?.team_read_id) || 0,
  });
});

subRouter.post("/team_messages", (req: any, res) => {
  const me = Number(req.user.id);
  const { action } = req.body;
  if (action === "send") {
    const body = text(req.body.text, 5000);
    const files = (Array.isArray(req.body.files) ? req.body.files : [])
      .filter((f: any) => f && typeof f.url === "string" && /^(https?:\/\/|\/uploads\/)/i.test(f.url))
      .slice(0, 10)
      .map((f: any) => ({ name: text(f.name, 200) || "فایل", url: f.url.slice(0, 2000) }));
    if (!body && !files.length) return fail(res, 400, "متن پیام خالی است");
    const announcement = req.body.kind === "announcement";
    if (announcement && !mayAnnounce(req.user)) return fail(res, 403, "فقط مدیران می‌توانند اطلاعیه بفرستند");
    const message: any = { id: nextId(team_messages), kind: announcement ? "announcement" : "chat", text: body, files, author_id: me, author_name: nameOf(me), at: new Date().toISOString() };
    if (announcement) message.seen_by = [];
    team_messages.push(message);
    if (team_messages.length > MAX_TEAM_MESSAGES) team_messages.splice(0, team_messages.length - MAX_TEAM_MESSAGES);
    const account = colleagues.find((c) => c.id == me);
    if (account) account.team_read_id = message.id;
    if (announcement) {
      for (const c of colleagues) {
        if (isActive(c) && c.id != me) addNotification("اطلاعیه‌ی استودیو", body.slice(0, 300) || files[0].name, "colleague", c.id, "/team-chat", "announcement", message.id);
      }
    } else {
      for (const id of resolveColleagueIds(Array.isArray(req.body.mentions) ? req.body.mentions.slice(0, 50) : [])) {
        if (id != me) addNotification("اشاره در گفت‌وگوی تیم", `${nameOf(me)}: ${body.slice(0, 200)}`, "colleague", id, "/team-chat", "mention", message.id);
      }
    }
    saveDatabase();
    emitToStaff("team_message", { id: message.id, author_id: me });
    return res.json({ status: "success", data: messageView(message, me) });
  }
  if (action === "read") {
    const account = colleagues.find((c) => c.id == me);
    const last = team_messages[team_messages.length - 1]?.id || 0;
    const upTo = Math.min(toInt(req.body.id) || 0, last);
    if (account && upTo > (Number(account.team_read_id) || 0)) {
      account.team_read_id = upTo;
      saveDatabase();
    }
    return res.json({ status: "success" });
  }
  const message = team_messages.find((m) => m.id == req.body.id);
  if (!message) return fail(res, 404, "پیام یافت نشد");
  if (action === "seen") {
    if (message.kind !== "announcement") return fail(res, 400, "عملیات نامعتبر");
    message.seen_by = Array.isArray(message.seen_by) ? message.seen_by : [];
    if (!message.seen_by.includes(me)) {
      message.seen_by.push(me);
      saveDatabase();
    }
    return res.json({ status: "success" });
  }
  if (action === "delete") {
    if (message.author_id != me && !mayAnnounce(req.user)) return fail(res, 403, "عدم دسترسی");
    team_messages.splice(team_messages.indexOf(message), 1);
    saveDatabase();
    emitToStaff("team_message", { id: message.id, deleted: true });
    return res.json({ status: "success", message: "پیام حذف شد" });
  }
  fail(res, 400, "عملیات نامعتبر");
});

// ───────────────────────────── Settling up with colleagues ─────────────────────────────

/** Logged time of one colleague in a period that is in no statement yet, grouped by content. */
function unsettled(colleagueId: number, from: string, to: string) {
  const entries = time_entries.filter((e) => e.colleague_id == colleagueId && !e.payout_id && e.date >= from && e.date <= to);
  const rate = Number(colleagues.find((c) => c.id == colleagueId)?.hourly_cost) || 0;
  const groups = new Map<string, { title: string; minutes: number }>();
  for (const e of entries) {
    const card = e.content_id ? contents.find((c) => c.id == e.content_id) : null;
    const key = e.content_id ? `c${e.content_id}` : "general";
    const g = groups.get(key) || { title: card?.title || e.content_title || (e.content_id ? "محتوای حذف‌شده" : "کارهای عمومی"), minutes: 0 };
    g.minutes += Number(e.minutes) || 0;
    groups.set(key, g);
  }
  const items = [...groups.values()].map((g) => ({ ...g, amount: Math.round((g.minutes / 60) * rate) }));
  const minutes = items.reduce((s, i) => s + i.minutes, 0);
  return { entries, rate, items, minutes, amount: items.reduce((s, i) => s + i.amount, 0) };
}

function payoutRange(q: any) {
  const from = normalizeJalaliDate(q.from);
  const to = normalizeJalaliDate(q.to);
  return from && to && from <= to ? { from, to } : null;
}

subRouter.get("/payouts", (req: any, res) => {
  const manager = hasPermission(req.user, "finance");
  const list = payouts.filter((p) => (manager && req.query.mine !== "1") || p.colleague_id == req.user.id);
  const today = todayJalali();
  // What the user (or, for the finance manager, everyone) has logged but not been paid for yet.
  const open = colleagues
    .filter((c) => (manager && req.query.mine !== "1" ? isActive(c) : c.id == req.user.id))
    .map((c) => {
      const u = unsettled(c.id, "0000/00/00", today);
      return { colleague_id: c.id, name: c.full_name || c.username, minutes: u.minutes, amount: u.amount, rate: u.rate, since: u.entries.reduce((d, e) => (!d || e.date < d ? e.date : d), "") };
    })
    .filter((x) => x.minutes > 0);
  res.json({
    status: "success",
    can_manage: manager,
    open,
    data: [...list].sort((a, b) => b.id - a.id).map((p) => ({ ...p, colleague_name: nameOf(p.colleague_id) || p.colleague_name })),
  });
});

subRouter.get("/payout_preview", checkPermission("finance"), (req: any, res) => {
  const id = toInt(req.query.colleague_id);
  const range = payoutRange(req.query);
  if (!id || !colleagues.some((c) => c.id == id)) return fail(res, 400, "همکار را انتخاب کنید");
  if (!range) return fail(res, 400, "بازه‌ی تاریخ نامعتبر است");
  const { entries, ...u } = unsettled(id, range.from, range.to);
  res.json({ status: "success", data: { ...u, ...range } });
});

subRouter.post("/payouts", checkPermission("finance"), (req: any, res) => {
  const { action } = req.body;
  if (action === "create") {
    const colleague = colleagues.find((c) => c.id == req.body.colleague_id);
    if (!colleague) return fail(res, 400, "همکار را انتخاب کنید");
    const range = payoutRange(req.body);
    if (!range) return fail(res, 400, "بازه‌ی تاریخ نامعتبر است");
    const extras = (Array.isArray(req.body.extras) ? req.body.extras : [])
      .slice(0, 50)
      // A deduction (an advance already paid) is entered as a negative amount.
      .map((x: any) => {
        const raw = String(x?.amount ?? "").trim();
        const negative = /^[-−]/.test(raw);
        const amount = parseAmount(raw.replace(/^[-−]/, ""));
        return { title: text(x?.title, 200) || (negative ? "کسر" : "افزوده"), amount: negative ? -amount : amount };
      })
      .filter((x: any) => Number.isFinite(x.amount) && x.amount !== 0);
    const u = unsettled(colleague.id, range.from, range.to);
    const total = u.amount + extras.reduce((s: number, x: any) => s + x.amount, 0);
    if (!(total > 0)) return fail(res, 400, u.minutes && !u.rate ? "نرخ ساعتی این همکار ثبت نشده است؛ آن را وارد کنید یا مبلغ را دستی اضافه کنید." : "مبلغی برای تسویه در این بازه نیست.");
    const payout = {
      id: nextId(payouts),
      colleague_id: colleague.id,
      colleague_name: colleague.full_name || colleague.username,
      ...range,
      rate: u.rate,
      minutes: u.minutes,
      items: u.items,
      extras,
      total,
      note: text(req.body.note, 1000),
      status: "open",
      created_by: req.user.username,
      created_at: new Date().toISOString(),
    };
    payouts.push(payout);
    // These hours are in this statement now: the next one starts after them.
    for (const e of u.entries) e.payout_id = payout.id;
    addNotification("صورت‌حساب تازه برای شما", `صورت‌حساب ${range.from} تا ${range.to} به مبلغ ${total.toLocaleString("fa-IR")} تومان آماده شد.`, "colleague", colleague.id, "/payouts", "payout", payout.id);
    saveDatabase();
    return res.json({ status: "success", message: "صورت‌حساب ساخته شد", data: payout });
  }
  const payout = payouts.find((p) => p.id == req.body.id);
  if (!payout) return fail(res, 404, "صورت‌حساب یافت نشد");
  if (action === "pay") {
    if (payout.status === "paid") return fail(res, 400, "این صورت‌حساب قبلاً پرداخت شده است");
    const date = parseJalaliInput(req.body.paid_on);
    if (!date.ok) return fail(res, 400, INVALID_DATE_MESSAGE);
    payout.status = "paid";
    payout.paid_on = date.value || todayJalali();
    payout.reference = text(req.body.reference, 200);
    const expense = {
      id: nextId(expenses),
      description: `دستمزد ${nameOf(payout.colleague_id) || payout.colleague_name} (${payout.from} تا ${payout.to})`,
      project_name: "دستمزد همکاران",
      amount: payout.total,
      date: payout.paid_on,
      payout_id: payout.id,
      created_at: new Date().toISOString(),
      created_by: req.user.username,
    };
    expenses.push(expense);
    payout.expense_id = expense.id;
    addNotification("دستمزد پرداخت شد", `مبلغ ${payout.total.toLocaleString("fa-IR")} تومان بابت ${payout.from} تا ${payout.to} پرداخت شد.${payout.reference ? ` شماره پیگیری: ${payout.reference}` : ""}`, "colleague", payout.colleague_id, "/payouts", "payout", payout.id);
    saveDatabase();
    return res.json({ status: "success", message: "پرداخت ثبت و در هزینه‌ها نوشته شد" });
  }
  if (action === "unpay") {
    if (payout.status !== "paid") return fail(res, 400, "این صورت‌حساب پرداخت نشده است");
    const idx = expenses.findIndex((e) => e.id == payout.expense_id && e.payout_id == payout.id);
    if (idx !== -1) expenses.splice(idx, 1);
    payout.status = "open";
    delete payout.paid_on;
    delete payout.reference;
    delete payout.expense_id;
    saveDatabase();
    return res.json({ status: "success", message: "پرداخت لغو و هزینه‌اش حذف شد" });
  }
  if (action === "delete") {
    if (payout.status === "paid") return fail(res, 400, "صورت‌حساب پرداخت‌شده حذف نمی‌شود؛ اول پرداخت را لغو کنید");
    for (const e of time_entries) if (e.payout_id == payout.id) delete e.payout_id;
    payouts.splice(payouts.indexOf(payout), 1);
    saveDatabase();
    return res.json({ status: "success", message: "صورت‌حساب حذف شد و زمان‌ها دوباره آزاد شدند" });
  }
  fail(res, 400, "عملیات نامعتبر");
});

export default subRouter;
