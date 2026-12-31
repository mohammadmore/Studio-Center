import crypto from "crypto";
import ejs from "ejs";
import express from "express";
import fs from "fs";
import "express-async-errors";
import compression from "compression";
import helmet from "helmet";
import hpp from "hpp";
import morgan from "morgan";
import path from "path";
import rateLimit from "express-rate-limit";
import { config } from "./config.js";
import pwaRouter from "./routes/pwa.js";
import apiRouter from "./routes/api.js";
import mediaRouter from "./routes/media.js";
import viewsRouter from "./routes/views.js";
import icsRouter from "./routes/ics.js";
import { loadSessionUser } from "./middleware/auth.js";
import { sessionMiddleware } from "./middleware/session.js";
import { auditRequest } from "./middleware/audit.js";
import { acquireStorageLock, discardUnsavedChanges, flushDatabase, isDatabaseReady, saveDatabase, syncFromStorage, syncWithin } from "./store/db.js";
import { settings } from "./store/state.js";
import { isSafeFileName } from "./utils/files.js";
import { emitCacheBust } from "./utils/socket.js";
import { isTrustedLogin } from "./routes/api_routes/auth.js";

/** Changes whenever a file under center/assets changes, so browsers can cache assets for long. */
function computeAssetVersion() {
  const hash = crypto.createHash("sha1");
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((x, y) => x.name.localeCompare(y.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        const stat = fs.statSync(full);
        hash.update(`${full}:${stat.size}:${stat.mtimeMs}`);
      }
    }
  };
  walk(path.join(config.appRoot, "center", "assets"));
  return hash.digest("hex").slice(0, 10);
}
const ASSET_VERSION = computeAssetVersion();
const BASE = config.basePath;
const NOT_SAVED = "ذخیره نشد: سرور نتوانست اطلاعات را بنویسد و این تغییر ثبت نشد. چند لحظه بعد دوباره امتحان کنید.";
const NOT_SAVED_DISK_FULL = "ذخیره نشد: فضای هاست پر است و این تغییر ثبت نشد. بعد از آزاد کردن فضا دوباره انجام دهید.";

/** True when a request path is under the base path ("/studio", "/studio/x", "/studio?x"). */
export function hasBasePath(url: string) {
  return !!BASE && (url === BASE || url.startsWith(BASE + "/") || url.startsWith(BASE + "?"));
}

/** Absolute app path -> public URL ("/depot" -> "/studio/depot"). */
export function withBase(url: string) {
  if (!BASE || !url.startsWith("/") || url.startsWith("//") || hasBasePath(url)) return url;
  return BASE + url;
}

/**
 * First segments of every route the app serves. Absolute links to them in the
 * rendered pages (and in their inline scripts) get the base path.
 */
function appSegments() {
  const views = fs.existsSync(path.join(config.appRoot, "views"))
    ? fs.readdirSync(path.join(config.appRoot, "views")).filter((f) => f.endsWith(".ejs")).map((f) => f.slice(0, -4))
    : [];
  const fixed = ["api", "assets", "uploads", "fonts", "socket\\.io", "ics", "healthz", "index", "login", "client-brand-kit", "client-preview"];
  return [...new Set([...fixed, ...views.map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))])].sort((a, b) => b.length - a.length);
}
const APP_LINK = new RegExp(`(["'\`(=])\\/(?=(?:${appSegments().join("|")})(?:[/?#"'\`)\\s]|$))`, "g");
const ROOT_LINK = /((?:href=|location(?:\.href)?\s*=\s*)["'`])\/(?=["'`?#])/g;

function addBasePath(html: string) {
  if (!BASE) return html;
  return html.replace(APP_LINK, `$1${BASE}/`).replace(ROOT_LINK, `$1${BASE}/`);
}

/** Points every asset reference at the current version and loads core.js first. */
function prepareHtml(html: string) {
  html = html.replace(
    /((?:src|href)=["'])\/?assets\/([^"'?#]+)(?:\?[^"'#]*)?(["'])/g,
    (_m, start, file, end) => `${start}/assets/${file}?v=${ASSET_VERSION}${end}`,
  );
  // style.css used to be linked twice on some pages.
  let seenStyle = false;
  html = html.replace(/<link[^>]+assets\/css\/style\.css[^>]*>\s*/g, (tag) => {
    if (seenStyle) return "";
    seenStyle = true;
    return tag;
  });
  html = addBasePath(html);
  const core =
    (BASE ? `<script>window.ASVA_BASE=${JSON.stringify(BASE)};</script>` : "") +
    `<link rel="manifest" href="${BASE}/manifest.webmanifest"><link rel="apple-touch-icon" href="${BASE}/assets/icons/apple-touch-icon.png">` +
    `<meta name="theme-color" content="#6366f1"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-capable" content="yes">` +
    `<script src="${BASE}/assets/js/core.js?v=${ASSET_VERSION}"></script>`;
  // Glass layer and the shared button look; placed last in <head> so they win over page styles.
  // The studio's main colour (the letterhead colour) tints the glass backdrop.
  const accent = /^#[0-9a-f]{6}$/i.test(String(settings?.studio_info?.report_accent || "")) ? settings.studio_info.report_accent : "#6366f1";
  const look =
    `<style id="asva-accent">:root{--studio-accent:${accent}}</style>` +
    `<link rel="stylesheet" href="${BASE}/assets/css/glass.css?v=${ASSET_VERSION}">` +
    `<link rel="stylesheet" href="${BASE}/assets/css/buttons.css?v=${ASSET_VERSION}">`;
  if (/<\/head>/i.test(html)) html = html.replace(/<\/head>/i, (m) => look + m);
  if (/<meta charset="UTF-8">/i.test(html)) return html.replace(/<meta charset="UTF-8">/i, (m) => m + core);
  if (html.includes("<head>")) return html.replace("<head>", `<head><meta charset="UTF-8">${core}`);
  return core + html;
}

function fontInjection() {
  const font = settings?.active_font;
  const families =
    "*, body, button, input, select, textarea, .asva-menu-link, .btn-primary, .btn-outline, .form-control, .s-tab, .tab-btn";
  if (font && font !== "vazirmatn" && isSafeFileName(font)) {
    return `
<link rel="preload" href="${BASE}/fonts/${font}" as="font" crossorigin>
<style>
@font-face { font-family: 'AppCustomFont'; src: url('${BASE}/fonts/${font}'); font-display: swap; }
${families} { font-family: 'AppCustomFont', Tahoma, sans-serif !important; }
</style>`;
  }
  return `
<style>
${families} { font-family: 'Vazirmatn', Tahoma, sans-serif !important; }
</style>`;
}

/** Top bar shown while a staff member previews a brand's panel. */
function addPreviewBanner(html: string, org: any) {
  const name = String(org?.org_name || "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const bar =
    `<div role="status" style="position:sticky;top:0;z-index:2147483646;background:#1e293b;color:#fff;padding:8px 14px;display:flex;gap:10px;align-items:center;justify-content:center;flex-wrap:wrap;font-size:.9rem;font-family:inherit">` +
    `<span><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="vertical-align:-3px;margin-left:6px"><path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/></svg>در حال مشاهده‌ی پنل «${name}» از نگاه کارفرما — فقط مشاهده، تغییری ثبت نمی‌شود</span>` +
    `<a href="/client-preview/exit" style="background:#fff;color:#1e293b;border-radius:8px;padding:4px 12px;text-decoration:none;font-weight:bold">بازگشت به پنل استودیو</a></div>`;
  return /<body[^>]*>/i.test(html) ? html.replace(/<body[^>]*>/i, (m) => m + bar) : bar + html;
}

/** Rejects cross-site state-changing requests (CSRF) based on Origin / Referer. */
function sameOriginGuard(req: any, res: any, next: any) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  const source = req.get("origin") || req.get("referer");
  if (!source) return next();
  let origin: string;
  try {
    origin = new URL(source).origin;
  } catch {
    return res.status(403).json({ status: "error", message: "درخواست نامعتبر" });
  }
  const host = req.get("x-forwarded-host") || req.get("host");
  const allowed =
    origin === `${req.protocol}://${host}` ||
    origin === `https://${host}` ||
    origin === `http://${host}` ||
    config.allowedOrigins.includes(origin);
  if (!allowed) {
    return res.status(403).json({ status: "error", message: "درخواست از مبدأ غیرمجاز" });
  }
  next();
}

export function createApp() {
  const app = express();
  app.disable("x-powered-by");

  // Under a sub-path the app sees "/studio/depot"; routes are defined without
  // the prefix. Requests that already arrive without it (a proxy that strips
  // the prefix) are accepted as they are.
  if (BASE) {
    app.use((req: any, res: any, next) => {
      if (hasBasePath(req.url)) req.url = req.url.slice(BASE.length) || "/";
      if (!req.url.startsWith("/")) req.url = "/" + req.url;
      const redirect = res.redirect.bind(res);
      res.redirect = (...args: any[]) => {
        const i = typeof args[0] === "number" ? 1 : 0;
        if (typeof args[i] === "string") args[i] = withBase(args[i]);
        return redirect(...args);
      };
      next();
    });
  }
  const trustProxy = config.trustProxy;
  app.set(
    "trust proxy",
    trustProxy === "true" ? true : trustProxy === "false" ? false : /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy,
  );
  // Given explicitly: Express would look it up by name, which a bundled build cannot do.
  app.engine("ejs", ejs.renderFile);
  app.set("view engine", "ejs");
  app.set("views", path.join(config.appRoot, "views"));

  const frameAncestors = config.allowPreviewFrame
    ? ["'self'", "https://aistudio.google.com"]
    : ["'self'"];
  app.use(
    helmet({
      frameguard: config.allowPreviewFrame ? false : { action: "sameorigin" },
      crossOriginEmbedderPolicy: false,
      crossOriginResourcePolicy: { policy: "same-site" },
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          defaultSrc: ["'self'"],
          // The views rely on inline scripts and handlers.
          scriptSrc: ["'self'", "'unsafe-inline'"],
          scriptSrcAttr: ["'unsafe-inline'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          fontSrc: ["'self'", "data:"],
          imgSrc: ["'self'", "data:", "blob:", "https:"],
          mediaSrc: ["'self'", "data:", "blob:", "https:"],
          connectSrc: ["'self'"],
          workerSrc: ["'self'", "blob:"],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"],
          frameAncestors,
          ...(config.cookieSecure ? { upgradeInsecureRequests: [] } : {}),
        },
      },
      hsts: config.cookieSecure,
    }),
  );
  app.use(compression());
  // The access log never stores secrets that travel in links: calendar feed tokens and
  // file share signatures are replaced with "***".
  morgan.token("safe-url", (req: any) =>
    String(req.originalUrl || req.url || "")
      .replace(/(\/ics\/)[^/?#.]+/g, "$1***")
      .replace(/([?&](?:s|token|key|code|password)=)[^&#]*/gi, "$1***"),
  );
  if (process.env.NODE_ENV !== "test") {
    app.use(morgan(':remote-addr - :remote-user [:date[clf]] ":method :safe-url HTTP/:http-version" :status :res[content-length] ":referrer" ":user-agent"'));
  }

  app.get("/healthz", (req, res) => {
    res.status(isDatabaseReady() ? 200 : 503).send(isDatabaseReady() ? "OK" : "starting");
  });

  const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5000,
    standardHeaders: true,
    legacyHeaders: false,
    message: { status: "error", message: "تعداد درخواست‌ها بیش از حد مجاز است. لطفا بعدا تلاش کنید." },
  });
  const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    // A colleague's own trusted browser is not held back by other people's typos on the same
    // office IP; it still has its own limit of 5 failures (see auth.ts).
    skip: (req: any) => isTrustedLogin(req),
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    handler: (req: any, res) => {
      const reset = req.rateLimit?.resetTime ? new Date(req.rateLimit.resetTime).getTime() : Date.now() + 15 * 60 * 1000;
      const minutes = Math.max(1, Math.ceil((reset - Date.now()) / 60000));
      res.status(429).json({
        status: "error",
        message: `تلاش‌های ناموفق ورود بیش از حد مجاز است. ${minutes.toLocaleString("fa-IR")} دقیقه دیگر دوباره تلاش کنید.`,
        retry_after_minutes: minutes,
      });
    },
  });
  const uploadLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 50,
    standardHeaders: true,
    legacyHeaders: false,
    message: { status: "error", message: "درخواست‌های آپلود بیش از حد مجاز است. لطفا بعدا تلاش کنید." },
  });
  app.use("/api", apiLimiter);
  for (const p of [
    "/api/upload_image",
    "/api/upload_file",
    "/api/upload_font",
    "/api/bulk_import_contents",
    "/api/upload_smart_events",
  ]) {
    app.use(p, uploadLimiter);
  }

  // Versioned asset URLs never change content, so they can be cached for a year.
  app.use("/assets", (req, res, next) => {
    res.setHeader(
      "Cache-Control",
      req.query.v ? "public, max-age=31536000, immutable" : "public, max-age=3600",
    );
    next();
  });
  app.use("/", pwaRouter);
  app.use(express.static(path.join(config.appRoot, "center"), { index: false, cacheControl: false }));
  // Ordinary saves are small; only uploads sent as text (images, fonts) and imports can be big.
  const bigBody = /^\/api\/(upload_|bulk_|import|restore_|quick_fill)/;
  const bigJson = express.json({ limit: "15mb" });
  const smallJson = express.json({ limit: "2mb" });
  const bigForm = express.urlencoded({ limit: "15mb", extended: true });
  const smallForm = express.urlencoded({ limit: "2mb", extended: true });
  app.use((req, res, next) => (bigBody.test(req.path) ? bigJson : smallJson)(req, res, next));
  app.use((req, res, next) => (bigBody.test(req.path) ? bigForm : smallForm)(req, res, next));
  app.use(hpp());
  // After the body parser: the limit needs the username to recognise a trusted browser.
  app.use("/api/login", loginLimiter);

  // Fresh data for every request (another process may have changed it), and every change
  // under the shared write lock, stored before the response is sent (see store/db.ts).
  app.use(async (req: any, res: any, next) => {
    const write = !["GET", "HEAD", "OPTIONS"].includes(req.method) && !/^\/api\/(upload_|fetch_live_stats\b|push_test\b|backups\/uploads\b)/.test(req.path);
    try {
      if (!write) {
        await syncFromStorage();
        return next();
      }
      // Read here: inside the routers req.path is shortened.
      const isLogin = /^\/api\/login\b/.test(req.path);
      const release = await acquireStorageLock();
      let done = false;
      let notSaved: any = null;
      const finishUp = () => {
        if (done) return Promise.resolve();
        done = true;
        return flushDatabase()
          .catch(async (e) => {
            console.error("Saving after a change failed:", e);
            // Logging in must keep working with a full disk (somebody has to free it); what it
            // stores is only a log line, written with the next successful save.
            if (isLogin) return;
            notSaved = e;
            await discardUnsavedChanges().catch((err) => console.error("Reloading the stored data failed:", err));
          })
          .finally(release);
      };
      // The response goes out only after the change is stored, so the next request (served
      // by this or another process) already sees it. If it could not be stored, the user is
      // told so instead of getting the "saved" answer prepared by the route.
      const end = res.end;
      res.end = function (...args: any[]) {
        finishUp().finally(() => {
          if (!notSaved || res.headersSent || res.statusCode >= 400) return end.apply(res, args);
          const full = ["ENOSPC", "EDQUOT"].includes(notSaved?.code);
          const body = JSON.stringify({ status: "error", code: "not_saved", message: full ? NOT_SAVED_DISK_FULL : NOT_SAVED });
          for (const h of ["ETag", "Location", "Content-Encoding"]) res.removeHeader(h);
          res.statusCode = full ? 507 : 500;
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.setHeader("Content-Length", Buffer.byteLength(body));
          end.call(res, body, "utf8");
        });
        return res;
      };
      res.on("close", () => void finishUp());
      await syncWithin();
      next();
    } catch (e) {
      next(e);
    }
  });

  app.use(sessionMiddleware());
  app.use(loadSessionUser);
  app.use("/api", sameOriginGuard);

  app.use((req, res, next) => {
    res.locals.STUDIO_NAME = settings?.studio_info?.name || "استودیو اسوا";
    res.locals.STUDIO_LOGO = settings?.studio_info?.logo_light || settings?.studio_info?.logo || "";
    res.locals.settings = settings;
    res.locals.BASE_URL = BASE;
    const originalRender = res.render.bind(res);
    (res as any).render = (view: string, options?: any, callback?: any) => {
      if (typeof options === "function") {
        callback = options;
        options = {};
      }
      originalRender(view, options, (err: any, html: string) => {
        if (err) return callback ? callback(err, "") : next(err);
        if (typeof html === "string") {
          if ((req as any).previewBy) html = addPreviewBanner(html, (req as any).account);
          const injection = fontInjection();
          html = prepareHtml(
            html.includes("</head>") ? html.replace("</head>", injection + "</head>") : injection + html,
          );
          // The user's "reduce transparency" choice, applied before the first paint.
          const prefs = (req as any).account?.ui_prefs;
          if (prefs && typeof prefs.reduce_glass === "boolean") {
            const flag = `<script>window.ASVA_REDUCE_GLASS=${prefs.reduce_glass ? 1 : 0};</script>`;
            html = /<meta charset="UTF-8">/i.test(html) ? html.replace(/<meta charset="UTF-8">/i, (m) => m + flag) : flag + html;
          }
        }
        if (callback) callback(null, html);
        else res.send(html);
      });
    };
    next();
  });

  const CACHE_NEUTRAL_API = /^\/api\/(login|logout|upload_|timer|heartbeat|push_|mark_notification|read_notification)/;
  app.use(auditRequest);
  app.use((req, res, next) => {
    // Routers rewrite req.url while handling, so remember the path the request came in on.
    const path = req.path;
    res.on("finish", () => {
      if (req.method !== "GET" && path.startsWith("/api/") && res.statusCode < 500) {
        // The change itself was stored before the response went out; uploads run outside
        // the lock (they stream large bodies) and are saved here.
        if (/^\/api\/upload_/.test(path)) saveDatabase();
        // Other open pages drop their cached lists so they show this change.
        if (res.statusCode < 400 && !CACHE_NEUTRAL_API.test(path)) emitCacheBust();
      }
    });
    next();
  });

  app.use("/api", apiRouter);
  app.all("/api/*", (req, res) =>
    res.status(404).json({ status: "error", message: "API route not found" }),
  );
  app.use("/", mediaRouter);
  app.use("/", icsRouter);
  app.use("/", viewsRouter);
  app.get("*", (req, res) => res.redirect("/"));

  app.use((err: any, req: any, res: any, next: any) => {
    if (err?.code === "LIMIT_FILE_SIZE") {
      return res.status(400).json({ status: "error", message: "حجم فایل بیش از حد مجاز است" });
    }
    if (err?.type === "entity.too.large") {
      return res.status(413).json({ status: "error", message: "حجم درخواست بیش از حد مجاز است" });
    }
    if (err?.type === "entity.parse.failed") {
      return res.status(400).json({ status: "error", message: "داده ارسالی نامعتبر است" });
    }
    console.error("Unhandled Error:", err);
    if (res.headersSent) return next(err);
    res.status(500).json({
      status: "error",
      message: "خطای سرور رخ داده است. لطفا دوباره تلاش کنید.",
    });
  });

  return app;
}
