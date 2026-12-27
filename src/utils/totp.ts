import { decryptSecret } from "./secrets.js";
import crypto from "crypto";

/** Time-based one-time codes (RFC 6238), as shown by Google Authenticator and similar apps. */

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const STEP_SECONDS = 30;

function base32Encode(buf: Buffer) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(text: string) {
  const clean = String(text || "").toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    value = (value << 5) | ALPHABET.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function newTotpSecret() {
  return base32Encode(crypto.randomBytes(20));
}

function codeAt(secret: string, step: number) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = crypto.createHmac("sha1", base32Decode(secret)).update(counter).digest();
  const offset = mac[mac.length - 1] & 15;
  const num = (mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return String(num).padStart(6, "0");
}

export function currentTotp(secret: string, now = Date.now()) {
  return codeAt(secret, Math.floor(now / 1000 / STEP_SECONDS));
}

/** Persian/Arabic digits and spaces are accepted, as people type them. */
export function cleanCode(code: unknown) {
  return String(code ?? "")
    .replace(/[۰-۹]/g, (d) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(d)))
    .replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)))
    .replace(/[\s-]/g, "")
    .toLowerCase();
}

/**
 * The time step the code belongs to (one step either side allowed for clock drift), or
 * null. A step at or before `lastStep` was already used and is refused.
 */
export function verifyTotp(secret: string, code: unknown, lastStep = -1, now = Date.now()) {
  const c = cleanCode(code);
  if (!/^\d{6}$/.test(c) || !secret) return null;
  const step = Math.floor(now / 1000 / STEP_SECONDS);
  for (const s of [step - 1, step, step + 1]) {
    if (s <= lastStep) continue;
    const expected = codeAt(secret, s);
    if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(c))) return s;
  }
  return null;
}

export function otpauthUrl(secret: string, account: string, issuer: string) {
  const label = encodeURIComponent(`${issuer}:${account}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

const hashBackup = (code: string) => crypto.createHash("sha256").update(cleanCode(code)).digest("hex");

/** Ten single-use recovery codes: the plain ones are shown once, only their hashes are kept. */
export function newBackupCodes() {
  const plain = Array.from({ length: 10 }, () => {
    const raw = crypto.randomBytes(5).toString("hex");
    return `${raw.slice(0, 5)}-${raw.slice(5)}`;
  });
  return { plain, hashes: plain.map(hashBackup) };
}

/** Uses up a recovery code; true when it was one of the account's unused codes. */
export function consumeBackupCode(account: any, code: unknown) {
  const list: string[] = Array.isArray(account?.totp_backup) ? account.totp_backup : [];
  const h = hashBackup(String(code ?? ""));
  const i = list.indexOf(h);
  if (i === -1) return false;
  list.splice(i, 1);
  account.totp_backup = list;
  return true;
}

/** One check for the login and for turning protection off: an app code or a recovery code. */
export function checkSecondFactor(account: any, code: unknown) {
  if (!account?.totp_enabled) return true;
  const step = verifyTotp(decryptSecret(account.totp_secret), code, Number(account.totp_last_step ?? -1));
  if (step !== null) {
    account.totp_last_step = step;
    return true;
  }
  return consumeBackupCode(account, code);
}
