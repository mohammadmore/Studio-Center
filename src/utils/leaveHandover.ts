import { colleagues, contents, leaves } from "../store/state.js";
import { normalizeJalaliDate, todayJalali } from "./helpers.js";
import { dropManagerFromTeam, resolveColleagueIds } from "./contentUtils.js";

const CLOSED = ["published", "archived"];
const isPerson = (ref: unknown, person: any) => resolveColleagueIds([ref])[0] === person.id;

/** Puts the substitute in the absent colleague's place, noting each change so it can be taken back. */
function handOver(leave: any) {
  const person = colleagues.find((c) => c.id == leave.user_id);
  const sub = colleagues.find((c) => c.id == leave.substitute_id);
  const handover: any[] = [];
  if (person && sub) {
    for (const card of contents) {
      if (CLOSED.includes(card.status)) continue;
      const entry: any = { content_id: card.id };
      const team: unknown[] = Array.isArray(card.assigned_colleagues) ? card.assigned_colleagues : [];
      const subWasIn = team.some((r) => isPerson(r, sub));
      if (card.project_manager && isPerson(card.project_manager, person)) {
        card.project_manager = sub.full_name;
        entry.manager = true;
        // The manager is not listed in the team as well; the substitute returns there afterwards.
        if (subWasIn) entry.sub_was_in_team = true;
      }
      if (team.some((r) => isPerson(r, person))) {
        card.assigned_colleagues = [...new Set(team.map((r) => (isPerson(r, person) ? sub.full_name : r)))];
        entry.team = true;
        if (subWasIn) entry.sub_was_in_team = true;
      }
      if (entry.manager || entry.team) {
        if (card.project_manager && isPerson(card.project_manager, sub)) entry.sub_is_manager = !entry.manager;
        dropManagerFromTeam(card);
        handover.push(entry);
      }
    }
  }
  leave.handover = handover;
}

/** Gives the work back when the leave is over or cancelled; places changed by hand since are left alone. */
export function returnWork(leave: any) {
  if (!Array.isArray(leave.handover)) return false;
  const person = colleagues.find((c) => c.id == leave.user_id);
  const sub = colleagues.find((c) => c.id == leave.substitute_id);
  if (person && sub) {
    for (const entry of leave.handover) {
      const card = contents.find((c) => c.id == entry.content_id);
      if (!card) continue;
      if (!Array.isArray(card.assigned_colleagues)) card.assigned_colleagues = [];
      const inTeam = () => card.assigned_colleagues.some((r: unknown) => isPerson(r, sub));
      if (entry.manager && isPerson(card.project_manager, sub)) {
        card.project_manager = person.full_name;
        if (entry.sub_was_in_team && !inTeam()) card.assigned_colleagues.push(sub.full_name);
      }
      if (entry.team && (inTeam() || entry.sub_is_manager)) {
        if (!entry.sub_was_in_team) card.assigned_colleagues = card.assigned_colleagues.filter((r: unknown) => !isPerson(r, sub));
        if (!card.assigned_colleagues.some((r: unknown) => isPerson(r, person))) card.assigned_colleagues.push(person.full_name);
      }
      dropManagerFromTeam(card);
    }
  }
  delete leave.handover;
  leave.work_returned = true;
  return true;
}

/** The substitute holds the work only while the approved leave is running. */
export function syncLeaveHandovers(today = todayJalali()) {
  let changed = false;
  for (const leave of leaves) {
    if (!leave.substitute_id) continue;
    const running =
      leave.status === "approved" &&
      normalizeJalaliDate(leave.start_date) <= today &&
      normalizeJalaliDate(leave.end_date || leave.start_date) >= today;
    if (running && !leave.handover) {
      handOver(leave);
      changed = true;
    } else if (!running && leave.handover) {
      returnWork(leave);
      changed = true;
    }
  }
  return changed;
}
