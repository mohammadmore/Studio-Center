import fs from "fs";
import path from "path";
import { contents, tokens } from "../store/state.js";
import { getBlobStore, saveDatabase, syncFromStorage, withStorageLock } from "../store/db.js";
import { mimeForFile } from "./files.js";
import { shareLink } from "./fileAccess.js";
import { normalizeJalaliDate, toLatinDigits } from "./helpers.js";
import { addNotification, logContentActivity } from "./logger.js";
import { getIntegrationConfig } from "./notifiers.js";
import { decryptSecret } from "./secrets.js";
import { managerId } from "./workflowUtils.js";
import * as jalaali from "jalaali-js";

/**
 * Publishing a post by itself at its date and time: Telegram and Bale channels (a bot that is
 * an admin of the channel) and Instagram business accounts (Meta Graph API). Always asked for
 * on the card, never on by default.
 */

const TIMEOUT_MS = 120_000;
const TELEGRAM_FILE_LIMIT = 50 * 1024 * 1024;
const CAPTION_LIMIT = 1024;
const MESSAGE_LIMIT = 4096;
/** A post whose time passed longer ago than this is not sent on its own any more. */
const LATE_LIMIT_MS = 6 * 3600 * 1000;
const STUCK_MS = 60 * 60 * 1000;
/** Instagram may take this long to prepare all files of one post. */
const PREPARE_LIMIT_MS = 25 * 60 * 1000;
const READY = ["approved_by_client", "ready_to_publish", "scheduled"];

export type PublishKind = "telegram" | "bale" | "instagram" | "";

export function publishKind(name: unknown): PublishKind {
  const s = String(name || "").toLowerCase();
  if (/insta|اینستا/.test(s)) return "instagram";
  if (/telegram|تلگرام/.test(s)) return "telegram";
  if (/^bale|^بله/.test(s.trim())) return "bale";
  return "";
}

function findConnection(orgId: any, kind: PublishKind) {
  return tokens.find((t) => t.org_id == orgId && t.status === "active" && publishKind(t.platform_name) === kind && (!t.expires_at || new Date(t.expires_at).getTime() > Date.now())) || null;
}

export interface Media { name: string; url: string; type: "image" | "video"; file: string | null }

const extOf = (s: string) => /\.([a-z0-9]{2,5})(?:[?#]|$)/i.exec(s)?.[1]?.toLowerCase() || "";
function mediaType(s: string): "image" | "video" | "" {
  const ext = extOf(s);
  return /^(jpe?g|png|webp)$/.test(ext) ? "image" : /^(mp4|mov|m4v)$/.test(ext) ? "video" : "";
}

/** The files that go out: the final delivery, else the last approved version, else the card's links. */
export function publishMedia(card: any): Media[] {
  const versions = Array.isArray(card.review_versions) ? card.review_versions : [];
  const last = [...versions].reverse().find((v: any) => v?.client?.status !== "rejected" && v?.internal?.status !== "rejected" && (v?.files || []).length);
  const sources: any[][] = [
    Array.isArray(card.deliverables) ? card.deliverables : [],
    last?.files || [],
    [card.video_link || card.cover_link || ""].join(" ").split(/[\s,]+/).filter(Boolean).map((url: string) => ({ url })),
  ];
  for (const list of sources) {
    const media = list
      .map((f: any): Media | null => {
        const url = String(f?.url || "");
        const type = mediaType(url) || mediaType(String(f?.name || ""));
        if (!type) return null;
        const local = /(?:^|\/)uploads\/([^?#/]+)/.exec(url)?.[1];
        const upload = local && !/^https?:/i.test(url) ? decodeURIComponent(local) : null;
        if (!upload && !/^https:\/\//i.test(url)) return null;
        return { name: String(f?.name || "").trim() || upload || url.split("/").pop() || "file", url, type, file: upload };
      })
      .filter((m): m is Media => !!m);
    if (media.length) return media.slice(0, 10);
  }
  return [];
}

export function captionFor(card: any, platform: string) {
  return String(card.platform_captions?.[platform] || card.caption || "").trim();
}

/** The moment a card is to be published, in the studio's time zone. */
export function publishMoment(card: any): number | null {
  const d = /^(\d{4})\/(\d{2})\/(\d{2})$/.exec(normalizeJalaliDate(card.publish_date) || "");
  const t = /^(\d{1,2}):(\d{2})/.exec(toLatinDigits(String(card.publish_time || "")).trim());
  if (!d || !t) return null;
  const g = jalaali.toGregorian(Number(d[1]), Number(d[2]), Number(d[3]));
  return new Date(g.gy, g.gm - 1, g.gd, Number(t[1]), Number(t[2])).getTime();
}

const publicBase = () => String(getIntegrationConfig().base_url || "").replace(/\/+$/, "");

/** Why a platform of this card cannot be published by itself (empty when it can). */
export function publishProblem(card: any, platform: string): string {
  const kind = publishKind(platform);
  if (!kind) return "انتشار خودکار برای این شبکه پشتیبانی نمی‌شود";
  const token = findConnection(card.org_id, kind);
  if (!token) return "حساب این شبکه برای این برند وصل نیست (صفحه‌ی «اتصال شبکه‌ها»)";
  const media = publishMedia(card);
  if (kind === "instagram") {
    if (!/^https:\/\//.test(publicBase())) return "آدرس https سایت در «اعلان‌های خارجی و گردش کار» وارد نشده است";
    if (!media.length) return "فایل عکس یا ویدیوی نهایی در کارت نیست";
    if (media.some((m) => m.type === "image" && !/^jpe?g$/.test(extOf(m.file || m.url)))) return "اینستاگرام فقط عکس JPG می‌پذیرد";
    return "";
  }
  if (!botChat(token)) return "شناسه‌ی کانال (مثل ‎@channel) در اتصال این شبکه وارد نشده است";
  if (!media.length && !captionFor(card, platform)) return "کارت نه فایل دارد و نه کپشن";
  return "";
}

function botChat(token: any) {
  const id = String(token.account_username || "").trim().replace(/^https?:\/\/(t\.me|ble\.ir)\//i, "");
  if (/^-?\d{5,}$/.test(id)) return id;
  return /^@?[A-Za-z][A-Za-z0-9_]{3,}$/.test(id) ? "@" + id.replace(/^@/, "") : "";
}

// ───────────────────────────── Telegram and Bale ─────────────────────────────

const BOT_API: Record<string, string> = { telegram: "https://api.telegram.org", bale: "https://tapi.bale.ai" };

async function botCall(kind: string, token: string, method: string, body: FormData | object) {
  const form = body instanceof FormData;
  let res: Response;
  try {
    res = await fetch(`${BOT_API[kind]}/bot${token}/${method}`, {
      method: "POST",
      ...(form ? {} : { headers: { "Content-Type": "application/json" } }),
      body: form ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e: any) {
    // The address holds the bot's token, so the original error is not passed on.
    throw new Error(e?.name === "TimeoutError" ? "پاسخی از شبکه نرسید؛ پیش از تلاش دوباره کانال را ببینید" : "اتصال هاست به این شبکه برقرار نشد");
  }
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) throw new Error(String(data.description || `HTTP ${res.status}`).slice(0, 200));
  return data.result;
}

async function publishToChannel(kind: "telegram" | "bale", card: any, platform: string, token: any): Promise<{ link: string }> {
  const secret = decryptSecret(token.access_token);
  const chat = botChat(token);
  const media = publishMedia(card);
  const caption = captionFor(card, platform);
  const inCaption = caption.length <= CAPTION_LIMIT;
  let result: any;
  const linkOf = (r: any) => {
    const first = Array.isArray(r) ? r[0] : r;
    const username = first?.chat?.username || (chat.startsWith("@") ? chat.slice(1) : "");
    return kind === "telegram" && username && first?.message_id ? `https://t.me/${username}/${first.message_id}` : "";
  };
  const attach = async (form: FormData, field: string, m: Media) => {
    if (!m.file) return form.set(field, m.url);
    const local = getBlobStore().localPath?.("uploads", m.file);
    if (!local) throw new Error(`فایل «${m.name}» پیدا نشد`);
    if (fs.statSync(local).size > TELEGRAM_FILE_LIMIT) throw new Error(`فایل «${m.name}» از ۵۰ مگابایت بزرگ‌تر است و ربات نمی‌تواند آن را بفرستد`);
    form.set(field, await fs.openAsBlob(local, { type: mimeForFile(m.file) }), path.basename(m.file));
  };
  if (!media.length) {
    if (caption.length > MESSAGE_LIMIT) throw new Error("متن از ۴۰۹۶ حرف بلندتر است");
    return { link: linkOf(await botCall(kind, secret, "sendMessage", { chat_id: chat, text: caption })) };
  }
  if (!inCaption && caption.length > MESSAGE_LIMIT) throw new Error("متن از ۴۰۹۶ حرف بلندتر است");
  const form = new FormData();
  form.set("chat_id", chat);
  if (media.length === 1) {
    const [m] = media;
    if (caption && inCaption) form.set("caption", caption);
    await attach(form, m.type === "image" ? "photo" : "video", m);
    result = await botCall(kind, secret, m.type === "image" ? "sendPhoto" : "sendVideo", form);
  } else {
    const group: any[] = [];
    for (const [i, m] of media.entries()) {
      if (m.file) await attach(form, `file${i}`, m);
      group.push({ type: m.type === "image" ? "photo" : "video", media: m.file ? `attach://file${i}` : m.url, ...(i === 0 && caption && inCaption ? { caption } : {}) });
    }
    form.set("media", JSON.stringify(group));
    result = await botCall(kind, secret, "sendMediaGroup", form);
  }
  // A caption longer than a file may carry follows as its own message.
  if (caption && !inCaption) await botCall(kind, secret, "sendMessage", { chat_id: chat, text: caption });
  return { link: linkOf(result) };
}

// ───────────────────────────── Instagram ─────────────────────────────

let pollEveryMs = 5000;
export function setPublishPolling(ms: number) {
  pollEveryMs = ms;
}

async function publishToInstagram(card: any, platform: string, token: any): Promise<{ link: string }> {
  const secret = decryptSecret(token.access_token);
  const base = secret.startsWith("IG") ? "https://graph.instagram.com/v21.0" : "https://graph.facebook.com/v21.0";
  const call = async (method: "GET" | "POST", route: string, params: Record<string, string> = {}) => {
    const query = new URLSearchParams({ ...params, access_token: secret });
    let res: Response;
    try {
      res = await fetch(`${base}/${route}${method === "GET" ? `?${query}` : ""}`, { method, ...(method === "POST" ? { body: query } : {}), signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (e: any) {
      throw new Error(e?.name === "TimeoutError" ? "پاسخی از اینستاگرام نرسید؛ پیش از تلاش دوباره صفحه را ببینید" : "اتصال هاست به اینستاگرام برقرار نشد");
    }
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok || data.error) throw new Error(String(data.error?.error_user_msg || data.error?.message || `HTTP ${res.status}`).slice(0, 200));
    return data;
  };
  let user = [token.account_id, token.account_username].map((v) => String(v || "").trim()).find((v) => /^\d+$/.test(v)) || "";
  if (!user) {
    if (base.includes("graph.instagram.com")) user = "me";
    else {
      const pages = await call("GET", "me/accounts", { fields: "instagram_business_account" });
      user = (pages.data || []).map((p: any) => p.instagram_business_account?.id).find(Boolean) || "";
      if (!user) throw new Error("حساب کسب‌وکار اینستاگرام به این توکن متصل نیست");
    }
  }
  // Instagram fetches the file itself, so an uploaded one gets a link that works for a day.
  const media = publishMedia(card).map((m) => ({ ...m, url: m.file ? publicBase() + shareLink(m.file, 1).url : m.url }));
  const caption = captionFor(card, platform);
  const story = /استوری|story/i.test(String(card.content_type || ""));
  const started = Date.now();
  const waitFor = async (id: string) => {
    while (Date.now() - started < PREPARE_LIMIT_MS) {
      const s = await call("GET", id, { fields: "status_code,status" });
      if (s.status_code === "FINISHED") return;
      if (s.status_code === "ERROR" || s.status_code === "EXPIRED") throw new Error(`اینستاگرام فایل را نپذیرفت: ${String(s.status || s.status_code).slice(0, 150)}`);
      await new Promise((r) => setTimeout(r, pollEveryMs));
    }
    throw new Error("آماده‌سازی فایل در اینستاگرام بیش از حد طول کشید");
  };
  const container = async (m: Media, extra: Record<string, string>) => {
    const c = await call("POST", `${user}/media`, { [m.type === "image" ? "image_url" : "video_url"]: m.url, ...extra });
    await waitFor(c.id);
    return String(c.id);
  };
  let id: string;
  if (media.length === 1 || story) {
    const [m] = media;
    id = await container(m, story ? { media_type: "STORIES" } : { caption, ...(m.type === "video" ? { media_type: "REELS" } : {}) });
  } else {
    const children: string[] = [];
    for (const m of media) children.push(await container(m, { is_carousel_item: "true", ...(m.type === "video" ? { media_type: "VIDEO" } : {}) }));
    const c = await call("POST", `${user}/media`, { media_type: "CAROUSEL", children: children.join(","), caption });
    await waitFor(c.id);
    id = c.id;
  }
  const done = await call("POST", `${user}/media_publish`, { creation_id: id });
  const post = await call("GET", String(done.id), { fields: "permalink" }).catch(() => ({ permalink: "" }));
  return { link: String(post.permalink || "") };
}

export async function publishPlatform(card: any, platform: string) {
  const problem = publishProblem(card, platform);
  if (problem) throw new Error(problem);
  const kind = publishKind(platform);
  const token = findConnection(card.org_id, kind);
  return kind === "instagram" ? publishToInstagram(card, platform, token) : publishToChannel(kind as "telegram" | "bale", card, platform, token);
}

// ───────────────────────────── The schedule ─────────────────────────────

const stateOf = (card: any, platform: string) => card.auto_publish?.state?.[platform] || null;
const isOut = (card: any, platform: string) => card.platform_metrics?.[platform]?.status === "published" || (card.published_platforms || []).includes(platform);

function tell(card: any, title: string, line: string, type: string) {
  const pm = managerId(card);
  if (pm) addNotification(title, line, "colleague", pm, "/my-projects", type, card.id);
  addNotification(title, line, "admin", null, "/depot", type, card.id);
}

function setState(card: any, platform: string, state: any) {
  card.auto_publish.state = { ...(card.auto_publish.state || {}), [platform]: state };
}

/** Takes the next post whose time has come. Claimed under the lock, so no two processes send one twice. */
function claimNext(now: number) {
  let job: { id: number; platform: string; card: any } | null = null;
  let changed = false;
  for (const card of contents) {
    if (job) break;
    const auto = card.auto_publish;
    if (!auto || card.is_archived || card.status === "archived") continue;
    // Only networks the card still has.
    const own = Array.isArray(card.publish_platforms) ? card.publish_platforms : [];
    for (const platform of (Array.isArray(auto.platforms) ? auto.platforms : []).filter((p: string) => own.includes(p))) {
      const state = stateOf(card, platform);
      if (state?.status === "sending") {
        // The app stopped halfway: whether the post went out is not known, so it is not repeated.
        if (now - new Date(state.at).getTime() > STUCK_MS) {
          setState(card, platform, { status: "failed", at: new Date(now).toISOString(), error: "ارسال نیمه‌کاره ماند؛ شبکه را ببینید و اگر منتشر نشده دوباره بفرستید" });
          tell(card, "انتشار خودکار نامشخص", `انتشار «${card.title}» در ${platform} نیمه‌کاره ماند؛ شبکه را بررسی کنید.`, "publish_failed");
          changed = true;
        }
        continue;
      }
      if (isOut(card, platform) || state?.status === "done") continue;
      let due = state?.status === "queued";
      if (!due && auto.enabled && !state && READY.includes(card.status)) {
        const at = publishMoment(card);
        due = at !== null && at <= now && now - at <= LATE_LIMIT_MS;
      }
      if (!due) continue;
      setState(card, platform, { status: "sending", at: new Date(now).toISOString() });
      changed = true;
      job = { id: card.id, platform, card: JSON.parse(JSON.stringify(card)) };
      break;
    }
  }
  if (changed) saveDatabase();
  return job;
}

/** One round: claims each due post, sends it without holding the storage, then stores the result. */
export async function runAutoPublish(now = Date.now()) {
  await syncFromStorage();
  if (!contents.some((c) => c.auto_publish && (c.auto_publish.enabled || Object.values(c.auto_publish.state || {}).some((s: any) => s?.status === "queued" || s?.status === "sending")))) return 0;
  let count = 0;
  for (;;) {
    const job = await withStorageLock(() => claimNext(now));
    if (!job) return count;
    count++;
    let link = "";
    let error = "";
    try {
      link = (await publishPlatform(job.card, job.platform)).link;
    } catch (e: any) {
      error = String(e?.message || e).slice(0, 300);
    }
    await withStorageLock(() => {
      const card = contents.find((c) => c.id == job.id);
      if (!card?.auto_publish) return;
      const at = new Date().toISOString();
      if (error) {
        setState(card, job.platform, { status: "failed", at, error });
        logContentActivity(card, null, `انتشار خودکار در ${job.platform} انجام نشد: ${error}`);
        tell(card, "انتشار خودکار انجام نشد", `«${card.title}» در ${job.platform} منتشر نشد: ${error}`, "publish_failed");
      } else {
        setState(card, job.platform, { status: "done", at, ...(link ? { link } : {}) });
        card.platform_metrics = card.platform_metrics || {};
        card.platform_metrics[job.platform] = { ...(card.platform_metrics[job.platform] || {}), status: "published", ...(link ? { post_link: link } : {}) };
        card.published_platforms = [...new Set([...(card.published_platforms || []), job.platform])];
        logContentActivity(card, null, `در ${job.platform} خودکار منتشر شد`);
        const all: string[] = Array.isArray(card.publish_platforms) && card.publish_platforms.length ? card.publish_platforms : card.auto_publish.platforms;
        if (all.every((p) => isOut(card, p))) card.status = "published";
        tell(card, "منتشر شد", `«${card.title}» در ${job.platform} خودکار منتشر شد.`, "published");
      }
      saveDatabase();
    });
  }
}

let running = false;
export async function autoPublishTick() {
  if (running) return;
  running = true;
  try {
    await runAutoPublish();
  } catch (e: any) {
    console.error("Auto publish failed:", e?.message || e);
  } finally {
    running = false;
  }
}
