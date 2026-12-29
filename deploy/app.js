/*
 * Start file of the ready-to-upload package (cPanel "Setup Node.js App", Passenger, LiteSpeed).
 * It needs no settings and no "Run NPM Install": everything is in dist/server.cjs.
 * Written in plain old JavaScript so that even an old Node version can show what is wrong.
 */
"use strict";
var fs = require("fs");
var os = require("os");
var path = require("path");

process.env.APP_ROOT = process.env.APP_ROOT || __dirname;
process.env.NODE_ENV = process.env.NODE_ENV || "production";
// Data lives in the home folder, beside the program and never under public_html:
// "studio" keeps its data in "~/studio-data". DATA_DIR (if set) wins.
var home = os.homedir();
if (home && home !== "/" && fs.existsSync(home)) {
  process.env.DEFAULT_DATA_DIR = path.join(home, path.basename(__dirname) + "-data");
}

function page(title, text) {
  return '<!DOCTYPE html><html lang="fa" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width">' +
    "<title>" + title + "</title><body style=\"margin:0;font:17px/2 Tahoma,sans-serif;background:#fff;color:#1a1a1a\">" +
    '<main style="max-width:640px;margin:12vh auto;padding:0 20px"><h1 style="font-size:26px">' + title + "</h1><p>" + text + "</p></main></body></html>";
}

function show(title, text) {
  var html = page(title, text);
  require("http").createServer(function (req, res) {
    res.writeHead(503, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(html);
  }).listen(process.env.PORT || 3000);
}

function explain(err) {
  var code = (err && err.code) || "";
  try {
    fs.writeFileSync(path.join(__dirname, "startup-error.txt"), new Date().toISOString() + "\n" + ((err && err.stack) || err) + "\n");
  } catch (e) { /* the page below is enough */ }
  if (code === "ENOSPC" || code === "EDQUOT") return "فضای هاست پر است. مقداری فضا آزاد کنید و بعد در «Setup Node.js App» دکمه‌ی Restart را بزنید.";
  if (code === "EACCES" || code === "EPERM" || code === "EROFS") return "برنامه اجازه‌ی نوشتن در پوشه‌ی داده‌ها را ندارد. از پشتیبانی هاست بخواهید دسترسی نوشتن پوشه‌ی خانه (home) را بررسی کند.";
  if (code === "MODULE_NOT_FOUND" || code === "ENOENT") return "بخشی از فایل‌های برنامه نیست. فایل zip را دوباره در پوشه‌ی خانه Extract کنید و Restart را بزنید.";
  return "علت در فایل startup-error.txt داخل پوشه‌ی برنامه نوشته شده است. متن آن فایل را برای پشتیبان برنامه بفرستید.";
}

var major = parseInt(process.versions.node, 10);
if (major < 20) {
  show("نسخه‌ی Node.js قدیمی است", "این برنامه به نسخه‌ی ۲۰ یا بالاتر نیاز دارد و نسخه‌ی فعلی " + process.versions.node + " است. در «Setup Node.js App» نسخه را روی ۲۲ بگذارید، Save و بعد Restart را بزنید.");
} else {
  global.asvaStartupError = function (err) { show("برنامه بالا نیامد", explain(err)); };
  try {
    fs.rmSync(path.join(__dirname, "startup-error.txt"), { force: true });
    require("./dist/server.cjs");
  } catch (err) {
    global.asvaStartupError(err);
  }
}
