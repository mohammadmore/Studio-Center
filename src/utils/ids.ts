import * as jalaali from "jalaali-js";
import {
  applySnapshot,
  batch_operations,
  collections,
  colleagues,
  contents,
  id_counters,
  invoices,
  notifications,
  raiseLastId,
  recycle_bin,
  tables,
  tokens,
  type Snapshot,
} from "../store/state.js";
import { nextId, toLatinDigits } from "./helpers.js";

/** Tables whose ids are not running numbers. */
const NOT_NUMBERED = new Set(["recycle_bin", "batch_operations", "id_counters", "integrations"]);

/**
 * Raises the "last id" of every table to the highest id in use, counting ids that only deleted
 * records still had (the recycle bin, or an invoice of a brand that is gone). Runs after every
 * load and before every write.
 */
export function syncIdCounters() {
  for (const [name, rows] of Object.entries(tables)) {
    if (NOT_NUMBERED.has(name)) continue;
    for (const row of rows) {
      raiseLastId(name, row?.id);
      if (row?.org_id) raiseLastId("organizations", row.org_id);
    }
  }
  for (const c of contents) if (c?.collection_id) raiseLastId("collections", c.collection_id);
  for (const c of collections) if (c?.parent_id) raiseLastId("collections", c.parent_id);
  for (const c of colleagues) if (c?.role_id) raiseLastId("roles", c.role_id);
  for (const i of invoices) if (i?.invoice_id) raiseLastId("invoices", i.invoice_id);
  for (const n of notifications) if (n?.role_target === "client" && n.user_id) raiseLastId("organizations", n.user_id);
  for (const b of recycle_bin) {
    if (tables[b?.table] && !NOT_NUMBERED.has(b.table)) raiseLastId(b.table, b.data?.id);
    if (b?.data?.org_id) raiseLastId("organizations", b.data.org_id);
    for (const c of b?.related_contents || []) raiseLastId("contents", c?.id);
    for (const c of b?.related_collections || []) raiseLastId("collections", c?.id);
    for (const [name, rows] of Object.entries(b?.related_rows || {})) for (const r of rows as any[]) raiseLastId(name, r?.id);
  }
  for (const op of batch_operations) {
    for (const p of op?.previous_states || []) raiseLastId("contents", p?.id);
    for (const c of op?.changes || []) raiseLastId("contents", c?.id);
    const table = op?.type === "bulk_import" ? "contents" : op?.table;
    if (tables[table]) for (const id of op.item_ids || []) raiseLastId(table, id);
  }
}

const DAY = 86400000;

/** When a record was made, in ms; null if it does not say. */
function madeAt(row: any): number | null {
  // Tokens only store when they expire: 60 days after they were added.
  if (tokens.includes(row)) {
    const t = Date.parse(row.expires_at || "");
    return Number.isFinite(t) ? t - 60 * DAY : null;
  }
  const raw = toLatinDigits(row?.created_at);
  if (/^\d{4}-\d{2}-\d{2}T/.test(raw)) {
    const t = Date.parse(raw);
    return Number.isFinite(t) ? t : null;
  }
  // Some records keep a Jalali date ("1405/10/06", or with a time "1405/10/06, 11:40").
  const m = /^(1[34]\d{2})\/(\d{1,2})\/(\d{1,2})(?:\D+(\d{1,2}):(\d{2}))?/.exec(raw);
  if (!m || !jalaali.isValidJalaaliDate(+m[1], +m[2], +m[3])) return null;
  const g = jalaali.toGregorian(+m[1], +m[2], +m[3]);
  // Without a time the end of that day is taken, so a same-day record is not judged older.
  return (m[4] !== undefined ? new Date(g.gy, g.gm - 1, g.gd, +m[4], +m[5]) : new Date(g.gy, g.gm - 1, g.gd, 23, 59, 59)).getTime();
}

/**
 * Gives a deleted brand a new id when its old one was handed to a newer brand, and moves the
 * deleted brand's records along. The newer brand was made after the deletion, so whatever is
 * older than the deletion belongs to the deleted one. Returns how many records moved.
 */
export function renumberDeletedOrg(binItem: any) {
  const oldId = binItem.data.id;
  const newId = nextId(tables.organizations);
  const deletedAt = Date.parse(binItem.deleted_at || "");
  const older = (row: any) => {
    const at = madeAt(row);
    return at !== null && at < deletedAt;
  };
  let moved = 0;
  if (Number.isFinite(deletedAt)) {
    for (const [name, rows] of Object.entries(tables)) {
      if (NOT_NUMBERED.has(name)) continue;
      for (const row of rows) {
        if (row?.org_id == oldId && older(row)) {
          row.org_id = newId;
          moved++;
        }
      }
    }
    for (const n of notifications) {
      if (n?.role_target === "client" && n.user_id == oldId && older(n)) {
        n.user_id = newId;
        moved++;
      }
    }
    for (const b of recycle_bin) {
      if (b === binItem || b?.data?.org_id != oldId) continue;
      if (Date.parse(b.deleted_at || "") <= deletedAt || older(b.data)) {
        b.data.org_id = newId;
        moved++;
      }
    }
  }
  for (const c of binItem.related_contents || []) if (c?.org_id == oldId) c.org_id = newId;
  for (const rows of Object.values(binItem.related_rows || {})) for (const r of rows as any[]) if (r?.org_id == oldId) r.org_id = newId;
  binItem.data = { ...binItem.data, id: newId };
  return moved;
}

/**
 * Repairs what ids given out twice (before that was prevented) left behind:
 * - a new brand that got a deleted brand's id no longer sees the old one's documents;
 * - an item whose "restore" was reported as done, but was dropped because another record had
 *   its id, can be restored again from the recycle bin.
 * Returns true when anything changed.
 */
export function repairReusedIds() {
  let changed = false;
  // Oldest deletion first: each brand then takes only the records made before its own deletion.
  const oldestFirst = [...recycle_bin].sort((a, b) => (Date.parse(a?.deleted_at || "") || 0) - (Date.parse(b?.deleted_at || "") || 0));
  for (const b of oldestFirst) {
    if (!b?.data) continue;
    const idTaken = () =>
      tables.organizations.some((o) => o.id == b.data.id) ||
      recycle_bin.some((x) => x !== b && x?.table === "organizations" && !x.restored && x.data?.id == b.data.id);
    if (b.table === "organizations" && !b.restored && idTaken()) {
      const from = b.data.id;
      const moved = renumberDeletedOrg(b);
      console.warn(`Brand id ${from} had been used twice; the deleted brand is now ${b.data.id} (${moved} records moved to it).`);
      changed = true;
    }
    if ((b.table === "contents" || b.table === "invoices") && b.restored && b.data.created_at) {
      const live = tables[b.table].find((x) => x.id == b.data.id);
      const same = (x: any) => x?.created_at === b.data.created_at;
      // Back in the live data, or deleted once more (then its newer entry in the bin is the one to use).
      const back = tables[b.table].some(same) || recycle_bin.some((x) => x !== b && x?.table === b.table && same(x.data));
      if (live?.created_at && !back) {
        b.restored = false;
        delete b.restored_at;
        changed = true;
      }
    }
  }
  return changed;
}

/** Replaces the live data with a backup's, without ever going back to ids used since. */
export function applyBackup(data: Snapshot) {
  const before = { ...(id_counters[0] || {}) };
  applySnapshot(data);
  for (const [table, id] of Object.entries(before)) raiseLastId(table, id);
  syncIdCounters();
  repairReusedIds();
}
