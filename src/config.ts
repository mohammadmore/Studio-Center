import crypto from "crypto";
import dotenv from "dotenv";
import fs from "fs";
import path from "path";

const env = process.env;

// The folder holding views/ and center/. Hosting panels don't always start the
// app from its own directory, so fall back to the location of the entry script.
function findAppRoot() {
  if (env.APP_ROOT) return path.resolve(env.APP_ROOT);
  const candidates = [process.cwd()];
  if (process.argv[1]) {
    const scriptDir = path.dirname(path.resolve(process.argv[1]));
    candidates.push(scriptDir, path.dirname(scriptDir));
  }
  return candidates.find((dir) => fs.existsSync(path.join(dir, "views"))) || process.cwd();
}

const appRoot = findAppRoot();

// .env next to the app (or in the working directory) fills in unset variables.
dotenv.config({ path: [path.join(appRoot, ".env"), path.resolve(".env")], quiet: true });

// "Today" is the studio's day: a host running on UTC was a day behind until 03:30.
process.env.TZ = env.APP_TIMEZONE || "Asia/Tehran";

const isProduction = env.NODE_ENV === "production";

function bool(value: string | undefined, fallback: boolean) {
  if (value === undefined || value === "") return fallback;
  return value === "true" || value === "1";
}

// DEFAULT_DATA_DIR comes from the start file of the host package (deploy/app.js).
const dataDir = path.resolve(appRoot, env.DATA_DIR || env.DEFAULT_DATA_DIR || "data");

/** The key that signs sessions: from the environment, or made once and kept in the data folder. */
function loadSessionSecret() {
  const given = env.SESSION_SECRET || "";
  if (given.length >= 32) return given;
  if (given) console.warn("WARNING: SESSION_SECRET is shorter than 32 characters and is ignored.");
  if (!isProduction) return crypto.randomBytes(32).toString("hex");
  const file = path.join(dataDir, ".session.key");
  const read = () => {
    try {
      const stored = fs.readFileSync(file, "utf8").trim();
      return /^[0-9a-f]{64}$/i.test(stored) ? stored : "";
    } catch {
      return "";
    }
  };
  const stored = read();
  if (stored) return stored;
  const fresh = crypto.randomBytes(32).toString("hex");
  try {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    // Complete before it gets its name, so another process never reads half a key.
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, fresh, { mode: 0o600 });
    try {
      if (fs.existsSync(file)) fs.rmSync(file, { force: true }); // damaged
      fs.linkSync(tmp, file);
    } catch (e: any) {
      if (e?.code !== "EEXIST") fs.renameSync(tmp, file);
    }
    fs.rmSync(tmp, { force: true });
  } catch (e) {
    console.error("The session key could not be stored; everyone is signed out at each restart:", e);
    return fresh;
  }
  return read() || fresh;
}
const sessionSecret = loadSessionSecret();

// An old version kept database.sqlite in the project root; keep using it if it's there.
function findSqliteFile() {
  const configured = path.resolve(dataDir, env.DB_NAME || "database.sqlite");
  const legacy = path.join(appRoot, env.DB_NAME || "database.sqlite");
  return !fs.existsSync(configured) && fs.existsSync(legacy) ? legacy : configured;
}

/** "/studio", "studio/" or "" -> "/studio" or "" (no trailing slash). */
export function normalizeBasePath(value: string | undefined) {
  const trimmed = String(value || "").trim().replace(/^\/+|\/+$/g, "");
  if (!trimmed) return "";
  if (!/^[A-Za-z0-9._~\-/]+$/.test(trimmed)) {
    console.error(`CRITICAL: BASE_PATH "${value}" contains invalid characters.`);
    process.exit(1);
  }
  return "/" + trimmed;
}

export const config = {
  isProduction,
  appRoot,
  port: parseInt(env.PORT || "3000", 10),
  sessionSecret,
  dataDir,
  // json | sqlite
  storageDriver: (env.STORAGE_DRIVER || "json").toLowerCase(),
  jsonDbPath: path.resolve(dataDir, env.JSON_DB_PATH || "db.json"),
  sqliteDbPath: findSqliteFile(),
  // Behind cPanel/Passenger, nginx or Cloud Run there is one proxy hop.
  trustProxy: env.TRUST_PROXY !== undefined ? env.TRUST_PROXY : "1",
  cookieSecure: bool(env.FORCE_HTTPS ?? env.COOKIE_SECURE, isProduction),
  allowPreviewFrame: bool(env.ALLOW_PREVIEW_FRAME, false),
  // Comma separated list of extra origins allowed to send state-changing requests.
  allowedOrigins: (env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  initialAdminPassword: env.ADMIN_PASSWORD || "",
  // Sub-path the app is served under, e.g. "/studio" for example.com/studio.
  // Passenger (cPanel) announces it in PASSENGER_BASE_URI.
  basePath: normalizeBasePath(env.BASE_PATH ?? env.PASSENGER_BASE_URI),
};
