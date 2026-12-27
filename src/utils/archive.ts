import fs from "fs";
import path from "path";
import zlib from "zlib";
import { config } from "../config.js";
import { audit_logs, batch_operations, contents } from "../store/state.js";

/**
 * Old history is moved out of the live database instead of being deleted: it is appended to
 * gzipped JSON-lines files in DATA_DIR/archive (readable with `zcat`), and only once it is
 * safely written is it removed from the database. If the write fails nothing is removed.
 */

/** Newest activity entries kept on each card. */
export const ACTIVITY_KEEP = 500;
/** Group edits newer than this can still be undone; older ones are archived. */
export const BATCH_KEEP_DAYS = 30;
/** And never more than this many in the database. */
export const BATCH_KEEP_MAX = 300;

export function archiveDir() {
  return path.resolve(process.env.ARCHIVE_DIR || path.join(config.dataDir, "archive"));
}

function append(file: string, rows: any[]) {
  if (!rows.length) return true;
  try {
    const dir = archiveDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Each call adds one gzip member; concatenated members are still one valid .gz file.
    const text = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
    fs.appendFileSync(path.join(dir, file), zlib.gzipSync(text), { mode: 0o600 });
    return true;
  } catch (e) {
    console.error("Archiving old history failed (nothing was removed):", e);
    return false;
  }
}

/** Group-edit records beyond the limits, archived first; true when any were moved. */
export function archiveBatchOperations(now = Date.now()) {
  const cutoff = now - BATCH_KEEP_DAYS * 86400000;
  const keep: any[] = [];
  const move: any[] = [];
  batch_operations.forEach((op, i) => {
    const at = Date.parse(op?.timestamp || "");
    if (i >= BATCH_KEEP_MAX || (Number.isFinite(at) && at < cutoff)) move.push(op);
    else keep.push(op);
  });
  if (!move.length || !append("batch-operations.jsonl.gz", move.map((op) => ({ archived_at: new Date(now).toISOString(), ...op })))) return false;
  batch_operations.splice(0, batch_operations.length, ...keep);
  return true;
}

/** Each card keeps its newest ACTIVITY_KEEP log entries; older ones go to the archive. */
export function archiveCardActivity(now = Date.now()) {
  const rows: any[] = [];
  const cut: { card: any; n: number }[] = [];
  for (const card of contents) {
    const log = Array.isArray(card?.activity_log) ? card.activity_log : null;
    if (!log || log.length <= ACTIVITY_KEEP) continue;
    const old = log.slice(ACTIVITY_KEEP);
    cut.push({ card, n: old.length });
    for (const entry of old) rows.push({ card_id: card.id, card_title: card.title, archived_at: new Date(now).toISOString(), ...entry });
  }
  if (!rows.length || !append("card-activity.jsonl.gz", rows)) return false;
  for (const { card, n } of cut) {
    card.activity_log.splice(ACTIVITY_KEEP);
    card.activity_archived = (Number(card.activity_archived) || 0) + n;
  }
  return true;
}

const AUDIT_FILE = "audit-log.jsonl.gz";

/** Activity records beyond the newest `keep`, oldest first in the archive. */
export function archiveAuditLogs(keep: number) {
  const old = audit_logs.slice(keep).reverse();
  if (!old.length || !append(AUDIT_FILE, old)) return false;
  audit_logs.splice(keep);
  return true;
}

/** The archive of older activity records, if there is one. */
export function auditArchivePath() {
  const file = path.join(archiveDir(), AUDIT_FILE);
  return fs.existsSync(file) ? file : null;
}

export function archiveOldHistory(now = Date.now()) {
  const a = archiveBatchOperations(now);
  const b = archiveCardActivity(now);
  return a || b;
}
