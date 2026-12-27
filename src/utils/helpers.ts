import * as jalaali from "jalaali-js";
import { lastIdOf, raiseLastId, tableNameOf } from "../store/state.js";

/**
 * Next numeric id for a collection (no spread, so it works for any array size). An id of a
 * stored table is never given out twice, even after its record was deleted: invoices, requests
 * and the recycle bin still refer to it, and a new brand with a deleted brand's id would see
 * the old one's documents.
 */
export function nextId(items: any[]) {
  let max = 0;
  for (const item of items) {
    const id = Number(item?.id);
    if (Number.isFinite(id) && id > max) max = id;
  }
  const table = tableNameOf(items);
  if (table) max = Math.max(max, lastIdOf(table));
  const next = Math.floor(max) + 1;
  if (table) raiseLastId(table, next);
  return next;
}

export function toLatinDigits(value: unknown) {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));
}

/**
 * Normalises a Jalali date such as "۱۴۰۵/۲/۵" or "1405-02-05" to "1405/02/05" so
 * dates compare correctly as strings. Returns "" for anything else.
 */
export function normalizeJalaliDate(value: unknown) {
  const match = /^(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})/.exec(toLatinDigits(value).trim());
  if (!match) return "";
  return `${match[1]}/${match[2].padStart(2, "0")}/${match[3].padStart(2, "0")}`;
}

/**
 * A date typed by a user: "" (no date), or a real Jalali date in any common spelling.
 * Anything else is rejected instead of silently clearing the stored date.
 */
export function parseJalaliInput(value: unknown): { ok: boolean; value: string } {
  const raw = toLatinDigits(value).trim();
  if (!raw) return { ok: true, value: "" };
  const m = /^(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})$/.exec(raw);
  if (!m) return { ok: false, value: "" };
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < 1300 || y > 1500 || !jalaali.isValidJalaaliDate(y, mo, d)) return { ok: false, value: "" };
  return { ok: true, value: `${m[1]}/${m[2].padStart(2, "0")}/${m[3].padStart(2, "0")}` };
}

/** A date cell of a spreadsheet: like parseJalaliInput, but a time after the date is ignored. */
export function parseJalaliCell(value: unknown) {
  return parseJalaliInput(toLatinDigits(value).trim().split(/[\sT]/)[0]);
}

/** The number of days in a Jalali month. */
export function jalaliMonthDays(year: number, month: number) {
  return jalaali.jalaaliMonthLength(year, month);
}

export const INVALID_DATE_MESSAGE = "تاریخ نامعتبر است. آن را به شکل ۱۴۰۵/۰۹/۰۳ بنویسید یا از تقویم انتخاب کنید.";

export function todayJalali(date = new Date()) {
  const j = jalaali.toJalaali(date);
  return `${j.jy}/${String(j.jm).padStart(2, "0")}/${String(j.jd).padStart(2, "0")}`;
}

export function addDaysToJalali(dateStr: string, days: number) {
  const normalized = normalizeJalaliDate(dateStr);
  if (!normalized) return dateStr;
  const [jy, jm, jd] = normalized.split("/").map(Number);
  const { gy, gm, gd } = jalaali.toGregorian(jy, jm, jd);
  const dateObj = new Date(gy, gm - 1, gd);
  dateObj.setDate(dateObj.getDate() + days);
  return todayJalali(dateObj);
}

/** Days from `a` to `b` (both Jalali dates); NaN if either is invalid. */
export function jalaliDiffDays(a: string, b: string) {
  const na = normalizeJalaliDate(a);
  const nb = normalizeJalaliDate(b);
  if (!na || !nb) return NaN;
  const toTime = (s: string) => {
    const [jy, jm, jd] = s.split("/").map(Number);
    const g = jalaali.toGregorian(jy, jm, jd);
    return Date.UTC(g.gy, g.gm - 1, g.gd);
  };
  return Math.round((toTime(nb) - toTime(na)) / 86400000);
}

export function toPersianDigits(num: string | number) {
  const persianDigits = ["۰", "۱", "۲", "۳", "۴", "۵", "۶", "۷", "۸", "۹"];
  return num.toString().replace(/\d/g, (x) => persianDigits[parseInt(x)]);
}

/** Digits and thousands separators as people type them: "۱۲۰٬۰۰۰", "120,000", "۱۲ ۰۰۰". */
function cleanNumberText(value: unknown) {
  return toLatinDigits(value).replace(/[,\u066c\u060c\s\u200c]/g, "").replace(/\u066b/g, ".");
}

export function toInt(value: unknown): number | null {
  const n = parseInt(cleanNumberText(value), 10);
  return Number.isFinite(n) ? n : null;
}

/** An amount or quantity typed in a form (Persian or Latin digits, with separators); 0 if none. */
export function parseAmount(value: unknown) {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  const n = parseFloat(cleanNumberText(value));
  return Number.isFinite(n) ? n : 0;
}

export function escapeHtml(value: unknown) {
  return String(value ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );
}

const SAFE_COLOR = /^(#[0-9a-f]{3,8}|(rgb|hsl)a?\([\d\s.,%]+\)|var\(--[a-z0-9-]+\)|[a-z]{3,20})$/i;

/** Colors end up inside inline styles; anything that isn't a plain color is dropped. */
export function safeColor(value: unknown, fallback = "#6366F1") {
  const color = String(value ?? "").trim();
  return SAFE_COLOR.test(color) ? color : fallback;
}

const UNSAFE_MARKUP =
  /<\s*\/?\s*(script|foreignobject|iframe|object|embed|style|link|meta|a|image|use|animate|set)\b|\bon[a-z]+\s*=|javascript:|data:text|href\s*=/i;

/**
 * Icons are rendered as HTML. Plain text / emoji is kept, inline SVG only when it
 * contains nothing that can run script; anything else is dropped.
 */
export function sanitizeIcon(value: unknown) {
  const icon = String(value ?? "").trim().slice(0, 5000);
  if (!icon.includes("<")) return icon;
  if (/^<svg[\s>][\s\S]*<\/svg>$/i.test(icon) && !UNSAFE_MARKUP.test(icon)) return icon;
  return "";
}

/** Keeps only URLs that are safe to put into src/href: http(s), our uploads, or inline images. */
export function safeUrl(value: unknown) {
  const url = String(value ?? "").trim();
  return /^(https?:\/\/|\/(?!\/)|data:image\/(png|jpe?g|gif|webp);base64,)/i.test(url) ? url : "";
}

/** Drops emoji from a label (old saved values such as media types used to carry one). */
export function noEmoji(v: unknown): string {
  return String(v ?? "")
    .replace(/(?:\p{Extended_Pictographic}|\p{Emoji_Presentation})️?|️/gu, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/** Same rules as searchNorm in center/assets/js/core.js: ي/ی, ك/ک, Persian/Latin digits, spaces and half-spaces. */
export function searchNorm(value: unknown) {
  return String(value ?? "").toLowerCase()
    .replace(/[يى]/g, "ی").replace(/ك/g, "ک").replace(/[ۀة]/g, "ه").replace(/[أإآ]/g, "ا")
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u064b-\u065f\u0670\u0640]/g, "")
    .replace(/[\s\u200c-\u200f()[\]{}«»"'`،,.:;!?؟\-_/\\|#*+=<>~^&%$@]+/g, "");
}

/** Does the value contain the typed words, in any order? */
export function searchMatch(value: unknown, term: string) {
  const hay = searchNorm(value);
  if (!hay) return false;
  const words = term.split(/\s+/).map(searchNorm).filter(Boolean);
  return words.length > 0 && words.every((w) => hay.includes(w));
}
