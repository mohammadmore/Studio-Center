import { audit_logs, notifications } from "../store/state.js";
import { archiveAuditLogs } from "./archive.js";
import { nextId } from "./helpers.js";
import { emitNotification } from "./socket.js";
import { dispatchExternal } from "./notifiers.js";
import { dispatchPush } from "./push.js";
import { whenStored } from "../store/db.js";

const MAX_AUDIT_LOGS = 2000;
const AUDIT_BATCH = 200;
const MAX_NOTIFICATIONS = 1000;

const STATUS_NAMES: Record<string, string> = {
  raw: "ایده",
  todo: "در صف",
  doing: "در حال انجام",
  in_progress: "در حال انجام",
  done: "تولید کامل",
  review: "ارزیابی استودیو",
  client_review: "ارزیابی کارفرما",
  needs_revision: "نیاز به بازبینی",
  approved_by_client: "تاییدشده‌ی کارفرما",
  ready_to_publish: "در نوبت انتشار",
  published: "منتشر شده",
  scheduled: "زمان‌بندی شده",
  archived: "آرشیو شده",
  pending: "در انتظار",
};

function persianTimestamp(date = new Date()) {
  return new Intl.DateTimeFormat("fa-IR", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function actorName(user: any) {
  if (!user) return "سیستم";
  if (typeof user === "string") return user;
  return user.username || user.full_name || "سیستم";
}

export function addAuditLog(user: any, action: string, ip?: string) {
  audit_logs.unshift({
    id: nextId(audit_logs),
    username: actorName(user),
    action,
    ip: ip || "127.0.0.1",
    created_at: new Date().toISOString().replace("T", " ").substring(0, 19),
  });
  // The oldest are moved to the archive file (never just dropped), a batch at a time.
  if (audit_logs.length >= MAX_AUDIT_LOGS + AUDIT_BATCH) archiveAuditLogs(MAX_AUDIT_LOGS);
}

export function logContentActivity(card: any, req: any, actionDesc: string) {
  if (!card.activity_log) card.activity_log = [];
  const user = req?.session?.user;
  let action = actionDesc;
  for (const [key, value] of Object.entries(STATUS_NAMES)) {
    action = action.replace(new RegExp(`\\b${key}\\b`, "g"), value);
  }
  card.activity_log.unshift({
    user: user ? user.full_name || user.username : "سیستم",
    action,
    timestamp: persianTimestamp(),
  });
}

/**
 * role_target decides who sees the notification: "admin", "colleague" or "client".
 * user_id narrows it to one colleague (colleague id) or one brand (organisation id);
 * leave it null to notify everybody in the target group.
 */
export function addNotification(
  title: string,
  description: string,
  role_target: "admin" | "colleague" | "client",
  user_id: number | string | null = null,
  link = "",
  type = "general",
  target_id: any = null,
) {
  const notification = {
    id: nextId(notifications),
    title,
    description,
    status: "unread",
    read_by: [],
    created_at: persianTimestamp(),
    role_target,
    user_id: user_id === "" || user_id === undefined ? null : user_id,
    link,
    type,
    target_id,
  };
  notifications.push(notification);
  emitNotification(notification);
  // Phones, SMS, email and messengers wait until the change they tell about is stored.
  whenStored(() => {
    dispatchExternal(notification);
    dispatchPush(notification);
  });
  if (notifications.length > MAX_NOTIFICATIONS) {
    notifications.splice(0, notifications.length - MAX_NOTIFICATIONS);
  }
  return notification;
}
