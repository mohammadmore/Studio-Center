import crypto from "crypto";
import fs from "fs";
import path from "path";
import { config } from "../config.js";

/**
 * On a host without a terminal nobody sees the log, so the generated password of the first
 * admin is also written to a text file in the data folder (outside the web root), and the
 * file is removed as soon as that password is changed.
 */
export const FIRST_LOGIN_FILE = "first-login.txt";
const file = () => path.join(config.dataDir, FIRST_LOGIN_FILE);

export function createFirstPassword() {
  try {
    // Left by a first start that was interrupted before the account was stored.
    const known = /^password: (\S+)$/m.exec(fs.readFileSync(file(), "utf8"));
    if (known) return known[1];
  } catch {
    /* the usual case: no file yet */
  }
  // Letters and digits that cannot be mistaken for one another.
  const letters = "abcdefghjkmnpqrstuvwxyz23456789";
  const pick = () => Array.from({ length: 4 }, () => letters[crypto.randomInt(letters.length)]).join("");
  const password = [pick(), pick(), pick(), pick()].join("-");
  try {
    fs.mkdirSync(config.dataDir, { recursive: true });
    const text = `username: admin\npassword: ${password}\n\nبعد از ورود، رمز را از «امنیت حساب» عوض کنید؛ این فایل خودکار پاک می‌شود.\n`;
    fs.writeFileSync(file(), text, { mode: 0o600 });
  } catch (e) {
    console.error("The first password could not be written to a file:", e);
  }
  return password;
}

export function hasFirstLoginFile() {
  return fs.existsSync(file());
}

/** Call after the password of a staff account changed. */
export function forgetFirstPassword(account: { id: any }) {
  if (account.id == 1) fs.rmSync(file(), { force: true });
}
