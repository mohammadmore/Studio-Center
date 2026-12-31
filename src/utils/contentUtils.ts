import { archiveBatchOperations, BATCH_KEEP_MAX } from "./archive.js";
import {
  batch_operations,
  clientSelections,
  colleagues,
  collections,
  contentTemplates,
  contents,
  expenses,
  invoices,
  mediaAssets,
  organizations,
  recycle_bin,
  requests,
  roles,
  smartEventsBank,
  snippets,
  templateSuggestions,
  tokens,
} from "../store/state.js";
import { nextId } from "./helpers.js";
import { renumberDeletedOrg } from "./ids.js";

/** Content cards reference colleagues by id, username or full name; resolve them to ids. */
export function resolveColleagueIds(refs: unknown): number[] {
  const list = Array.isArray(refs) ? refs : refs ? [refs] : [];
  const ids = new Set<number>();
  for (const ref of list) {
    const value = String(ref ?? "").trim();
    if (!value) continue;
    // Names are compared without stray spaces and with Arabic/Persian letter forms unified.
    const norm = (s: unknown) => String(s ?? "").replace(/ي/g, "ی").replace(/ك/g, "ک").replace(/\s+/g, " ").trim();
    const wanted = norm(value);
    const found = colleagues.find(
      (c) =>
        String(c.id) === value ||
        norm(c.full_name) === wanted ||
        (typeof c.username === "string" && c.username.toLowerCase() === value.toLowerCase()),
    );
    if (found) ids.add(found.id);
  }
  return [...ids];
}

/** The project manager is never also listed among the card's team members. */
export function dropManagerFromTeam(card: any) {
  if (!card || !Array.isArray(card.assigned_colleagues) || !card.project_manager) return card;
  const managerIds = resolveColleagueIds([card.project_manager]);
  const norm = (s: unknown) => String(s ?? "").replace(/ي/g, "ی").replace(/ك/g, "ک").replace(/\s+/g, " ").trim();
  const managerName = norm(card.project_manager);
  card.assigned_colleagues = card.assigned_colleagues.filter((n: unknown) => {
    if (norm(n) === managerName) return false;
    const ids = resolveColleagueIds([n]);
    return !(ids.length && managerIds.length && ids[0] === managerIds[0]);
  });
  return card;
}

/**
 * People made responsible for a stage are also members of the card's team (added once,
 * never the project manager). Returns the names that were added.
 */
export function addStageOwnersToTeam(card: any) {
  const plan = card?.stage_plan && typeof card.stage_plan === "object" ? card.stage_plan : {};
  if (!Array.isArray(card.assigned_colleagues)) card.assigned_colleagues = [];
  const managerIds = card.project_manager ? resolveColleagueIds([card.project_manager]) : [];
  const teamIds = new Set(resolveColleagueIds(card.assigned_colleagues));
  const added: string[] = [];
  for (const stage of Array.isArray(card.stages) ? card.stages : []) {
    const ownerId = Number(plan[stage]?.owner_id);
    // The built-in system account (id 1) never joins a team.
    if (!ownerId || ownerId === 1 || teamIds.has(ownerId) || managerIds.includes(ownerId)) continue;
    const owner = colleagues.find((c) => c.id == ownerId);
    if (!owner) continue;
    const name = String(owner.full_name || owner.username || "").trim();
    if (!name) continue;
    card.assigned_colleagues.push(name);
    teamIds.add(ownerId);
    added.push(name);
  }
  return added;
}

export function cardColleagueIds(card: any) {
  return resolveColleagueIds([...(card.assigned_colleagues || []), card.project_manager].filter(Boolean));
}

const RESTORE_TARGETS: Record<string, any[]> = {
  contents,
  organizations,
  smartEventsBank,
  contentTemplates,
  collections,
  invoices,
  roles,
  mediaAssets,
  expenses,
};

/** Arrays a bulk import can add to (and an undo can take back out of). */
export function bulkTarget(table: string) {
  return RESTORE_TARGETS[table] || null;
}

/**
 * Records a bulk import in the activity history so it can be undone (the
 * added items move to the recycle bin) and redone.
 */
export function recordBulkAdd(user: any, table: string, items: any[], title: string, titleOf: (x: any) => string) {
  if (!items.length) return null;
  const op = {
    id: "batch_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
    type: "bulk_add",
    table,
    title,
    description: `تعداد ${items.length} مورد به صورت گروهی اضافه شد.`,
    item_ids: items.map((x) => x.id),
    item_titles: items.slice(0, 200).map(titleOf),
    user: user?.username || "system",
    timestamp: new Date().toISOString(),
    is_undone: false,
  };
  batch_operations.unshift(op);
  // Beyond the limit, the oldest are archived (not dropped); see utils/archive.ts.
  if (batch_operations.length > BATCH_KEEP_MAX) archiveBatchOperations();
  return op;
}

export function newBinId() {
  let id = Date.now();
  while (recycle_bin.some((b) => b.id === id)) id++;
  return id;
}

export function moveToRecycleBin(table: string, data: any, title: string, user: any, extra: any = {}) {
  const id = newBinId();
  recycle_bin.unshift({
    id,
    table,
    item_title: title,
    data,
    deleted_at: new Date().toISOString(),
    deleted_by: user?.username || user?.full_name || "سیستم",
    ...extra,
  });
  return id;
}

/** What belongs to a brand alone and goes into the bin with it. */
const ORG_TABLES: Record<string, any[]> = { collections, requests, tokens, clientSelections, templateSuggestions, smartEventsBank, snippets };

export function takeOrgRows(orgId: any) {
  const out: Record<string, any[]> = {};
  for (const [name, rows] of Object.entries(ORG_TABLES)) {
    const mine = rows.filter((r) => r?.org_id == orgId);
    if (!mine.length) continue;
    out[name] = mine;
    for (let i = rows.length - 1; i >= 0; i--) if (rows[i]?.org_id == orgId) rows.splice(i, 1);
  }
  return out;
}

const hasId = (rows: any[], id: unknown) => rows.some((x) => x.id == id);

/**
 * Puts a recycle-bin item back where it came from. Returns false if it was restored already.
 * If its id belongs to another record by now (older data could reuse ids), the item comes back
 * under a new id instead of being dropped.
 */
export function restoreBinItem(binItem: any) {
  if (!binItem || binItem.restored || !binItem.data) return false;
  const target = RESTORE_TARGETS[binItem.table];
  if (!target) return false;
  const oldId = binItem.data.id;
  if (hasId(target, oldId)) {
    if (binItem.table === "organizations") renumberDeletedOrg(binItem);
    else binItem.data = { ...binItem.data, id: nextId(target) };
  }
  const newId = binItem.data.id;
  if (binItem.table === "organizations" && binItem.data.username) {
    // The username may have been given to someone else since; two accounts must not share one.
    const wanted = String(binItem.data.username).trim().toLowerCase();
    const taken = [...organizations, ...colleagues].some((x) => String(x.username || "").trim().toLowerCase() === wanted);
    if (taken) {
      binItem.freed_username = binItem.data.username;
      binItem.data = { ...binItem.data, username: "" };
    }
  }
  target.unshift(binItem.data);
  for (const [name, rows] of Object.entries(binItem.related_rows || {})) {
    const table = ORG_TABLES[name];
    if (table) for (const row of rows as any[]) table.push(hasId(table, row.id) ? { ...row, id: nextId(table) } : row);
  }

  // Deleting a collection also removed its sub-collections; bring them back too.
  const colIds = new Map<unknown, unknown>();
  if (binItem.table === "collections" && newId !== oldId) colIds.set(oldId, newId);
  const relatedCols: any[] = binItem.related_collections || [];
  for (const col of relatedCols) {
    if (hasId(collections, col.id)) {
      const id = nextId(collections);
      colIds.set(col.id, id);
      col.id = id;
    }
    collections.push(col);
  }
  for (const col of relatedCols) if (colIds.has(col.parent_id)) col.parent_id = colIds.get(col.parent_id);

  // Deleting an organisation or a collection also removed its content cards; bring them back too.
  for (const card of binItem.related_contents || []) {
    if (colIds.has(card.collection_id)) card.collection_id = colIds.get(card.collection_id);
    if (hasId(contents, card.id)) card.id = nextId(contents);
    contents.push(card);
  }
  // Deleting a role moved its members to another role; give them their role back.
  if (binItem.table === "roles") {
    for (const c of colleagues) {
      if ((binItem.moved_colleague_ids || []).includes(c.id)) c.role_id = newId;
    }
  }
  binItem.restored = true;
  binItem.restored_at = new Date().toISOString();
  return true;
}

/** Undoes restoreBinItem (used by redo of a deletion). */
export function reDeleteBinItem(binItem: any) {
  if (!binItem || !binItem.restored) return false;
  const target = RESTORE_TARGETS[binItem.table];
  if (!target) return false;
  const idx = target.findIndex((x) => x.id === binItem.data?.id);
  // Deleted again in the meantime: it already has its own, newer entry in the bin.
  if (idx === -1) return false;
  binItem.data = target[idx];
  target.splice(idx, 1);
  // What goes back into the bin is each record as it is now, with the edits made since.
  const takeOut = (rows: any[], wanted: (x: any) => boolean) => {
    const out: any[] = [];
    for (let i = rows.length - 1; i >= 0; i--) if (wanted(rows[i])) out.unshift(...rows.splice(i, 1));
    return out;
  };
  if (binItem.related_collections) {
    const ids = new Set(binItem.related_collections.map((c: any) => c.id));
    binItem.related_collections = takeOut(collections, (c) => ids.has(c.id));
  }
  if (binItem.table === "organizations") binItem.related_rows = takeOrgRows(binItem.data.id);
  if (binItem.related_contents) {
    const ids = new Set(binItem.related_contents.map((c: any) => c.id));
    // Cards added to a brand after it was restored go with it as well.
    const orgId = binItem.table === "organizations" ? binItem.data.id : null;
    binItem.related_contents = takeOut(contents, (c) => ids.has(c.id) || (orgId !== null && c.org_id == orgId));
  }
  binItem.restored = false;
  return true;
}

const looseName = (v: unknown) =>
  String(v ?? "")
    .replace(/[‌ ]/g, " ")
    .replace(/ي/g, "ی")
    .replace(/ك/g, "ک")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

/** A brand named in an Excel cell: its id, exact name or panel username (spacing and Arabic letters ignored). */
export function findOrgByRef(ref: unknown) {
  const v = looseName(ref);
  if (!v || v === "0") return undefined;
  return organizations.find((o) => String(o.id) === v || looseName(o.org_name) === v || (o.username && looseName(o.username) === v));
}

export const PRIORITY_NAMES: Record<string, string> = { urgent: "فوری", high: "مهم", normal: "عادی" };

export function cleanPriority(v: unknown): "urgent" | "high" | "normal" {
  return v === "urgent" || v === "high" ? v : "normal";
}

/** Sort key: urgent first. */
export function priorityRank(v: unknown) {
  return v === "urgent" ? 0 : v === "high" ? 1 : 2;
}
