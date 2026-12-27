import express from "express";
import { audit_logs, notifications } from "../../store/state.js";
import { saveDatabase } from "../../store/db.js";
import { checkPermission } from "../../middleware/auth.js";
import { auditArchivePath } from "../../utils/archive.js";
import { isAdmin } from "../../utils/authUtils.js";

const subRouter = express.Router();

function readerKey(user: any) {
  return user.role_id === "client" ? `org:${user.org_id ?? user.id}` : `user:${user.id}`;
}

function isVisibleTo(n: any, user: any) {
  if (user.role_id === "client") {
    const orgId = user.org_id ?? user.id;
    return n.role_target === "client" && n.user_id != null && n.user_id == orgId;
  }
  if (n.role_target === "colleague") return n.user_id == null || n.user_id == user.id;
  if (n.role_target === "admin") return isAdmin(user);
  // Legacy entries without a target were meant for the studio team.
  return !n.role_target;
}

function isRead(n: any, user: any) {
  // read_by tracks readers individually; older entries only have a shared status.
  if (Array.isArray(n.read_by)) return n.read_by.includes(readerKey(user));
  return n.status === "read";
}

subRouter.get("/get_logs", checkPermission("audit"), (req, res) => {
  res.json({ status: "success", data: audit_logs, archived: !!auditArchivePath() });
});

/** Older activity than the list shows, as a gzipped file of JSON lines. */
subRouter.get("/audit_archive", (req: any, res) => {
  const file = isAdmin(req.user) ? auditArchivePath() : null;
  if (!file) return res.status(isAdmin(req.user) ? 404 : 403).json({ status: "error", message: "آرشیوی پیدا نشد" });
  res.setHeader("Cache-Control", "no-store");
  res.download(file);
});

subRouter.get("/get_notifications", (req: any, res) => {
  const user = req.user;
  const visible = notifications
    .filter((n) => isVisibleTo(n, user))
    .reverse()
    .slice(0, 50)
    .map((n) => {
      const { read_by, ...rest } = n;
      return { ...rest, status: isRead(n, user) ? "read" : "unread" };
    });
  const unread_count = visible.filter((n) => n.status === "unread").length;
  res.json({ status: "success", notifications: visible, unread_count });
});

subRouter.post("/read_notifications", (req: any, res) => {
  const user = req.user;
  const key = readerKey(user);
  // With an id only that one notification is marked read ("متوجه شدم"); without, all of them.
  const only = req.body?.id !== undefined && req.body?.id !== null ? String(req.body.id) : null;
  for (const n of notifications) {
    if (!isVisibleTo(n, user)) continue;
    if (only !== null && String(n.id) !== only) continue;
    if (!Array.isArray(n.read_by)) {
      if (n.status === "read") continue;
      n.read_by = [];
    }
    if (!n.read_by.includes(key)) n.read_by.push(key);
  }
  saveDatabase();
  res.json({ status: "success" });
});

export default subRouter;
