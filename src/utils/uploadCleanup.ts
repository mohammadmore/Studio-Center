import fs from "fs";
import path from "path";
import { config } from "../config.js";
import { getBlobStore } from "../store/db.js";
import { settings, tables } from "../store/state.js";
import { backupDir, freeBytes } from "./backups.js";

/** A file is only judged unused this long after its upload (it may still be in an open form). */
const MIN_AGE_MS = 7 * 86400000;
/** Unused files wait here before they are deleted for good, so a mistake (or an older backup) can be undone. */
const TRASH_DAYS = 30;
/** Uploads stop before the disk is full: the database itself needs room to save. */
const UPLOAD_RESERVE = 200 * 1024 * 1024;

const quotaBytes = () => (parseInt(process.env.UPLOADS_QUOTA_MB || "", 10) || 0) * 1024 * 1024;

function uploadsDir() {
  return getBlobStore().localPath?.("uploads", "probe.txt") === undefined ? null : path.join(config.dataDir, "uploads");
}

const trashDir = () => path.join(backupDir(), "uploads-trash");

async function listFiles(dir: string) {
  const out: { name: string; size: number; mtime: number }[] = [];
  let names: string[] = [];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (name.endsWith(".tmp")) continue;
    try {
      const st = await fs.promises.stat(path.join(dir, name));
      if (st.isFile()) out.push({ name, size: st.size, mtime: st.mtimeMs });
    } catch {
      /* removed meanwhile */
    }
  }
  return out;
}

/** Names of all files mentioned anywhere: live records, the recycle bin and undo copies included. */
function mentionedFiles() {
  const names = new Set<string>();
  const scan = (value: unknown) => {
    for (const m of (JSON.stringify(value) || "").matchAll(/uploads\/([^"'\\\s?#)&<>]+)/g)) {
      names.add(m[1]);
      try {
        names.add(decodeURIComponent(m[1]));
      } catch {
        /* not an encoded name */
      }
    }
  };
  for (const rows of Object.values(tables)) for (const row of rows) scan(row);
  scan(settings);
  return names;
}

async function unusedFiles(now: number) {
  const dir = uploadsDir();
  if (!dir) return null;
  const all = await listFiles(dir);
  const used = mentionedFiles();
  return { dir, all, unused: all.filter((f) => now - f.mtime > MIN_AGE_MS && !used.has(f.name)) };
}

const sum = (list: { size: number }[]) => list.reduce((n, f) => n + f.size, 0);

export async function storageUsage(now = Date.now()) {
  const found = await unusedFiles(now);
  if (!found) return { remote: true };
  return {
    files: found.all.length,
    bytes: sum(found.all),
    unused_files: found.unused.length,
    unused_bytes: sum(found.unused),
    trash_bytes: sum(await listFiles(trashDir())),
    quota_bytes: quotaBytes() || null,
    free_bytes: freeBytes(found.dir),
  };
}

/** Moves the unused files aside; they are deleted for good TRASH_DAYS later (see emptyUploadTrash). */
export async function cleanUnusedUploads(now = Date.now()) {
  const found = await unusedFiles(now);
  if (!found) return { files: 0, bytes: 0 };
  await fs.promises.mkdir(trashDir(), { recursive: true, mode: 0o700 });
  let files = 0;
  let bytes = 0;
  for (const f of found.unused) {
    const from = path.join(found.dir, f.name);
    const to = path.join(trashDir(), f.name);
    try {
      await fs.promises.rename(from, to).catch(async (e: any) => {
        if (e?.code !== "EXDEV") throw e;
        await fs.promises.copyFile(from, to);
        await fs.promises.rm(from, { force: true });
      });
      // The 30 days count from now.
      await fs.promises.utimes(to, new Date(now), new Date(now));
      // The weekly copy of the same file is no longer needed either.
      await fs.promises.rm(path.join(backupDir(), "uploads", f.name), { force: true });
      files++;
      bytes += f.size;
    } catch (e) {
      console.error("Moving an unused upload failed:", e);
    }
  }
  return { files, bytes };
}

/** Puts files that are mentioned again (an undo, a restored backup) back; deletes the ones kept long enough. */
export async function tendUploadTrash(now = Date.now()) {
  const trashed = await listFiles(trashDir());
  const dir = uploadsDir();
  if (!trashed.length || !dir) return;
  const used = mentionedFiles();
  for (const f of trashed) {
    const file = path.join(trashDir(), f.name);
    if (used.has(f.name)) await getBlobStore().putFile?.("uploads", f.name, file, "").catch((e) => console.error(e));
    else if (now - f.mtime > TRASH_DAYS * 86400000) await fs.promises.rm(file, { force: true });
  }
}

let usage = { at: 0, bytes: 0 };
/** Why a new file of this size cannot be taken, or null. */
export async function uploadSpaceProblem(size: number) {
  const dir = uploadsDir();
  if (!dir) return null;
  const free = freeBytes(dir);
  if (free !== null && free - size < UPLOAD_RESERVE) return "فضای هاست برای این فایل کافی نیست؛ به مدیر سیستم خبر دهید.";
  const quota = quotaBytes();
  if (!quota) return null;
  if (Date.now() - usage.at > 60_000) usage = { at: Date.now(), bytes: sum(await listFiles(dir)) };
  if (usage.bytes + size > quota) return "سهمیه‌ی فضای فایل‌ها پر شده است؛ مدیر می‌تواند در تنظیمات فایل‌های بی‌استفاده را پاک کند.";
  usage.bytes += size;
  return null;
}
