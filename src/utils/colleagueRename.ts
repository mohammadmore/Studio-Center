import { batch_operations, collections, colleagues, contents, recycle_bin } from "../store/state.js";
import { resolveColleagueIds } from "./contentUtils.js";

const norm = (s: unknown) => String(s ?? "").replace(/ي/g, "ی").replace(/ك/g, "ک").replace(/\s+/g, " ").trim();

/** True when cards could not tell this name apart from another colleague's. */
export function isColleagueNameTaken(name: string, exceptId: any) {
  const wanted = norm(name);
  return colleagues.some(
    (c) => c.id != exceptId && (norm(c.full_name) === wanted || norm(c.username).toLowerCase() === wanted.toLowerCase()),
  );
}

export const sameName = (a: unknown, b: unknown) => norm(a) === norm(b);

/**
 * Changes a colleague's name and/or username. Cards and collection defaults store people by
 * name, so the new one is written there too (also in the copies kept for undo and the recycle
 * bin); otherwise the colleague would lose their cards. The activity history is left as
 * written. Returns the number of cards updated.
 */
export function renameColleague(target: any, next: { full_name: string; username: string }) {
  const oldUsername = target.username;
  // Resolved before the change: a name shared with an earlier colleague stands for that one.
  const known = new Map<string, boolean>();
  const isTarget = (ref: unknown) => {
    if (typeof ref !== "string" || !ref.trim() || ref.trim() === String(target.id)) return false;
    if (!known.has(ref)) known.set(ref, resolveColleagueIds([ref])[0] === target.id);
    return known.get(ref)!;
  };
  const renameField = (obj: any, field: string) => {
    if (!obj || !isTarget(obj[field]) || obj[field] === next.full_name) return false;
    obj[field] = next.full_name;
    return true;
  };
  const renameList = (obj: any, field: string) => {
    if (!Array.isArray(obj?.[field]) || !obj[field].some((r: unknown) => isTarget(r) && r !== next.full_name)) return false;
    obj[field] = [...new Set(obj[field].map((r: unknown) => (isTarget(r) ? next.full_name : r)))];
    return true;
  };
  const renameCard = (card: any) => {
    const manager = renameField(card, "project_manager");
    const team = renameList(card, "assigned_colleagues");
    return manager || team;
  };
  const renameDefaults = (col: any) => {
    renameField(col?.defaults, "project_manager");
    renameList(col?.defaults, "team");
  };
  const each = (list: unknown, fn: (x: any) => unknown) => (Array.isArray(list) ? list : []).forEach(fn);

  let cards = 0;
  for (const card of contents) if (renameCard(card)) cards++;
  collections.forEach(renameDefaults);
  for (const item of recycle_bin) {
    if (item?.table === "contents") renameCard(item.data);
    if (item?.table === "collections") renameDefaults(item.data);
    each(item?.related_contents, renameCard);
    each(item?.related_collections, renameDefaults);
  }
  for (const op of batch_operations) {
    each(op?.previous_states, renameCard);
    each(op?.redo_states, renameCard);
    each(op?.changes, (change) => {
      renameCard(change?.before);
      renameCard(change?.after);
    });
  }

  if (next.username !== oldUsername) {
    // Who did an operation or a deletion is kept by username; it decides who may undo it.
    for (const op of batch_operations) {
      if (op?.user === oldUsername) op.user = next.username;
      else if (op?.user && typeof op.user === "object" && op.user.username === oldUsername) op.user.username = next.username;
    }
    for (const item of recycle_bin) if (item?.deleted_by === oldUsername) item.deleted_by = next.username;
  }
  target.full_name = next.full_name;
  target.username = next.username;
  return cards;
}
