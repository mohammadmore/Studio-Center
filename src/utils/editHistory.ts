import { batch_operations, contents } from "../store/state.js";
import { archiveBatchOperations, BATCH_KEEP_MAX } from "./archive.js";
import { tidyCard } from "./tidy.js";

/**
 * Undo / redo of card edits. An operation remembers only the fields it changed, with their
 * value before and after. Undo puts a field back only while it still holds the value the
 * operation gave it, so whatever was edited later (caption, comments, client decisions...)
 * is never lost.
 */

/** Always growing, or written by others at any time: never part of an undo. */
const NEVER = new Set([
  "id", "created_at", "activity_log", "activity_archived", "version_history", "comments", "thread", "attachments",
  "review_versions", "auto_publish", "client_reviews", "client_review_undo", "client_comment", "caption_approval", "deliverables",
  "delivered_at", "platform_metrics", "platform_links",
]);
/** Objects compared entry by entry, so a later edit of one stage does not block the others. */
const BY_ENTRY = new Set(["stage_plan", "components_count", "platform_captions"]);

export type CardChange = { id: any; title: string; created_at?: string; before: any; after: any };

const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
/** Equal contents, whatever the order of an object's keys. */
function same(a: any, b: any): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((k) => same(a[k], b[k]));
}
const entries = (v: any) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});

function changeOf(before: any, after: any): CardChange | null {
  const change: CardChange = { id: after.id, title: String(after.title || ""), created_at: after.created_at, before: {}, after: {} };
  let any = false;
  for (const field of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (NEVER.has(field) || same(before[field], after[field])) continue;
    any = true;
    if (!BY_ENTRY.has(field)) {
      change.before[field] = clone(before[field]);
      change.after[field] = clone(after[field]);
      continue;
    }
    const [b, a] = [entries(before[field]), entries(after[field])];
    change.before[field] = {};
    change.after[field] = {};
    for (const key of new Set([...Object.keys(b), ...Object.keys(a)])) {
      if (same(b[key], a[key])) continue;
      change.before[field][key] = clone(b[key]);
      change.after[field][key] = clone(a[key]);
    }
  }
  return any ? change : null;
}

/** What an edit changed on its cards; `before` are copies taken before it. */
export function changesSince(before: any[]) {
  const out: CardChange[] = [];
  for (const prev of before) {
    const card = contents.find((c) => c.id === prev.id);
    if (!card) continue;
    // Saving tidies a card up (a published card's stages count as done...): part of this edit.
    tidyCard(card);
    const change = changeOf(prev, card);
    if (change) out.push(change);
  }
  return out;
}

/** Adds an edit to the activity history, so it can be undone. */
export function recordCardEdit(user: string, title: string, description: string, before: any[]) {
  const changes = changesSince(before);
  if (!changes.length) return null;
  const op = {
    id: "batch_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
    type: "batch_edit",
    title,
    description,
    changes,
    user,
    timestamp: new Date().toISOString(),
    is_undone: false,
  };
  batch_operations.unshift(op);
  // Beyond the limit, the oldest are archived (not dropped); see utils/archive.ts.
  if (batch_operations.length > BATCH_KEEP_MAX) archiveBatchOperations();
  return op;
}

function setOrDelete(obj: any, key: string, value: any) {
  if (value === undefined) delete obj[key];
  else obj[key] = clone(value);
}

/** Moves the fields of one card from one side of a change to the other. */
function applyChange(card: any, from: any, to: any) {
  let done = 0;
  let kept = 0;
  for (const field of new Set([...Object.keys(from), ...Object.keys(to)])) {
    if (!BY_ENTRY.has(field)) {
      if (!same(card[field], from[field])) kept++;
      else {
        setOrDelete(card, field, to[field]);
        done++;
      }
      continue;
    }
    const [f, t] = [entries(from[field]), entries(to[field])];
    for (const key of new Set([...Object.keys(f), ...Object.keys(t)])) {
      if (!same(entries(card[field])[key], f[key])) kept++;
      else {
        if (!card[field] || typeof card[field] !== "object") card[field] = {};
        setOrDelete(card[field], key, t[key]);
        done++;
      }
    }
  }
  return { done, kept };
}

/** How many lines were added to a card's activity log (newest first) since a copy of it. */
function loggedSince(prev: any, now: any) {
  const log: any[] = now.activity_log || [];
  const last = (prev.activity_log || [])[0];
  if (!last) return log.length;
  const at = log.findIndex((e) => e?.timestamp === last.timestamp && e?.action === last.action && e?.user === last.user);
  return at === -1 ? Infinity : at;
}

/** Operations recorded before `changes` existed kept a full copy of each card instead. */
function legacyChanges(op: any): CardChange[] {
  const out: CardChange[] = [];
  const target = /به (\S+) تغییر یافت/.exec(String(op.description || ""))?.[1];
  const redone = new Map((op.redo_states || []).map((s: any) => [s?.id, s]));
  for (const prev of op.previous_states || []) {
    const now: any = op.is_undone ? redone.get(prev?.id) : contents.find((c) => c.id === prev?.id);
    if (!prev || !now) continue;
    if (op.title === "تغییر وضعیت محتوا" && target) {
      out.push({ id: prev.id, title: now.title, created_at: prev.created_at, before: { status: prev.status }, after: { status: target } });
      continue;
    }
    // Which fields it changed was not stored. They are only certain while nothing was logged
    // on the card since (the operation itself logs at most one line).
    const certain = op.is_undone || loggedSince(prev, now) <= 1;
    const change = certain ? changeOf(prev, { ...now, created_at: prev.created_at }) : null;
    out.push(change || { id: prev.id, title: now.title, created_at: prev.created_at, before: { "?": 1 }, after: { "?": 2 } });
  }
  return out;
}

/**
 * Undoes or redoes a card edit. Fields edited since keep their newer value; `kept` counts
 * the cards where that happened, `done` the cards that were changed back.
 */
export function replayCardEdit(op: any, direction: "undo" | "redo") {
  if (!Array.isArray(op.changes)) {
    op.changes = legacyChanges(op);
    delete op.redo_states;
  }
  const changed: any[] = [];
  let kept = 0;
  let missing = 0;
  for (const change of op.changes as CardChange[]) {
    const card = contents.find((c) => c.id === change.id);
    // Older data could reuse the id of a deleted card: that one is not this card.
    if (!card || (change.created_at && card.created_at && card.created_at !== change.created_at)) {
      missing++;
      continue;
    }
    const r = direction === "undo" ? applyChange(card, change.after, change.before) : applyChange(card, change.before, change.after);
    if (r.done) changed.push(card);
    if (r.kept) kept++;
  }
  return { changed, kept, missing };
}
