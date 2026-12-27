import fs from "fs";
import path from "path";
import zlib from "zlib";
import { config } from "../config.js";
import { snapshotState } from "../store/state.js";
import { getBlobStore } from "../store/db.js";
import { addNotification } from "./logger.js";

/**
 * Automatic database backups: a gzipped JSON snapshot of every table, written once a day
 * (and on demand by an admin) into DATA_DIR/backups, keeping the newest KEEP files.
 * Uploaded files are copied separately, once a week, into DATA_DIR/backups/uploads (see
 * mirrorUploads). Credentials inside stay encrypted, and the encryption
 * key (.secrets.key / SECRETS_KEY) is never copied into a backup.
 */
const KEEP = 14;
const NAME = /^backup-(\d{8})-(\d{6})(-manual)?\.json\.gz$/;

export function backupDir() {
  return path.resolve(process.env.BACKUP_DIR || path.join(config.dataDir, "backups"));
}

export function isBackupName(name: unknown): name is string {
  return typeof name === "string" && NAME.test(name);
}

export function listBackups() {
  const dir = backupDir();
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => isBackupName(n));
  } catch {
    return [];
  }
  return names
    .map((name) => {
      const st = fs.statSync(path.join(dir, name));
      return { name, size: st.size, created_at: st.mtime.toISOString(), manual: name.includes("-manual") };
    })
    .sort((a, b) => b.name.localeCompare(a.name));
}

function stamp(d = new Date()) {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

export function createBackup(manual = false) {
  const dir = backupDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Two backups in the same second (e.g. the safety copy made just before a restore) must
  // never overwrite each other.
  let when = Date.now();
  let name = `backup-${stamp(new Date(when))}${manual ? "-manual" : ""}.json.gz`;
  while (fs.existsSync(path.join(dir, name))) {
    when += 1000;
    name = `backup-${stamp(new Date(when))}${manual ? "-manual" : ""}.json.gz`;
  }
  const payload = { format: "asva-studio-backup", version: 1, created_at: new Date().toISOString(), data: snapshotState() };
  const file = path.join(dir, name);
  const tmp = file + ".tmp";
  const gz = zlib.gzipSync(JSON.stringify(payload));
  // A backup must never be what fills the disk (the database itself needs room to save).
  const free = freeBytes(dir);
  if (free !== null && free - gz.length < 100 * 1024 * 1024) throw new Error("LOW_DISK_SPACE");
  fs.writeFileSync(tmp, gz, { mode: 0o600 });
  fs.renameSync(tmp, file);
  pruneBackups();
  return listBackups().find((b) => b.name === name)!;
}

function pruneBackups() {
  const all = listBackups();
  for (const old of all.slice(KEEP)) {
    try {
      fs.unlinkSync(path.join(backupDir(), old.name));
    } catch {
      /* ignore */
    }
  }
}

/** Called from the hourly job: makes the day's backup if the newest one is older than ~a day. */
export function runDailyBackup() {
  const newest = listBackups()[0];
  if (newest && Date.now() - new Date(newest.created_at).getTime() < 22 * 60 * 60 * 1000) return null;
  return createBackup(false);
}

export function backupPath(name: string) {
  if (!isBackupName(name)) return null;
  const file = path.join(backupDir(), name);
  return fs.existsSync(file) ? file : null;
}

/** Reads a backup file back into a snapshot (throws when it is not one of ours). */
export function readBackup(name: string) {
  const file = backupPath(name);
  if (!file) throw new Error("not found");
  const payload = JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString("utf8"));
  if (payload?.format !== "asva-studio-backup" || !payload.data || typeof payload.data !== "object") throw new Error("not a backup");
  return payload;
}

// ───── Uploaded files ─────

/** Space left on the disk that holds `dir` (null when the system cannot tell). */
export function freeBytes(dir: string) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const st = (fs as any).statfsSync?.(dir);
    return st ? Number(st.bavail) * Number(st.bsize) : null;
  } catch {
    return null;
  }
}

/** Never fill the disk: this much is always left free for the database itself. */
const RESERVE = 500 * 1024 * 1024;
const MIRROR_EVERY_MS = 7 * 86400000;

function uploadsMirrorDir() {
  return path.join(backupDir(), "uploads");
}

function localUploadsDir() {
  const probe = getBlobStore().localPath?.("uploads", "probe.txt");
  if (probe !== undefined) return path.join(config.dataDir, "uploads");
  return null;
}

function mirrorStatePath() {
  return path.join(backupDir(), "uploads-mirror.json");
}

export function uploadsMirrorState(): { at?: string; files?: number; skipped_for_space?: number; error?: string } {
  try {
    return JSON.parse(fs.readFileSync(mirrorStatePath(), "utf8"));
  } catch {
    return {};
  }
}

/**
 * Copies uploaded files that are not in the backup copy yet. Uploads never change once stored
 * (each has its own random name), so only new ones are copied, and files deleted from the
 * panel stay in the copy. Stops before the disk gets too full and tells the admins.
 */
let mirroring: Promise<any> | null = null;
export function mirrorUploads(force = false): Promise<any> {
  // One run at a time; files are copied in the background, so the app keeps answering.
  mirroring ??= copyUploads(force).finally(() => (mirroring = null));
  return mirroring;
}

async function copyUploads(force: boolean) {
  const src = localUploadsDir();
  if (!src || !fs.existsSync(src)) return null; // Nothing stored on this disk.
  const last = uploadsMirrorState();
  if (!force && last.at && Date.now() - Date.parse(last.at) < MIRROR_EVERY_MS) return null;
  const dest = uploadsMirrorDir();
  fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
  let copied = 0;
  let skipped = 0;
  for (const name of await fs.promises.readdir(src)) {
    if (name.endsWith(".tmp")) continue;
    const from = path.join(src, name);
    const to = path.join(dest, name);
    let st: fs.Stats;
    try {
      st = await fs.promises.stat(from);
      if (!st.isFile()) continue;
      const there = await fs.promises.stat(to).catch(() => null);
      if (there && there.size === st.size) continue;
    } catch {
      continue;
    }
    const free = freeBytes(dest);
    if (free !== null && free - st.size < RESERVE) {
      skipped++;
      continue;
    }
    try {
      await fs.promises.copyFile(from, to);
      copied++;
    } catch (e) {
      console.error("Copying an upload into the backup failed:", e);
    }
  }
  const state = { at: new Date().toISOString(), files: fs.readdirSync(dest).length, copied, skipped_for_space: skipped };
  fs.writeFileSync(mirrorStatePath(), JSON.stringify(state));
  if (skipped) {
    addNotification(
      "فضای هاست برای پشتیبان فایل‌ها کافی نیست",
      `${skipped.toLocaleString("fa-IR")} فایل آپلودشده به دلیل کمبود فضای دیسک در پشتیبان کپی نشد. فضای هاست را افزایش دهید یا BACKUP_DIR را به دیسک دیگری ببرید.`,
      "admin",
      null,
      "/settings",
      "security",
    );
  }
  return state;
}

/** For the settings page: where backups live and whether that protects against a disk failure. */
export function backupHealth() {
  const dir = backupDir();
  let sameDisk = true;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    sameDisk = fs.statSync(dir).dev === fs.statSync(config.dataDir).dev;
  } catch {
    /* keep the cautious answer */
  }
  return {
    same_disk: sameDisk,
    custom_dir: !!process.env.BACKUP_DIR,
    free_bytes: freeBytes(dir),
    uploads: localUploadsDir() ? uploadsMirrorState() : { remote: true },
  };
}
