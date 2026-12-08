import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import zlib from "zlib";
import request from "supertest";
import { PASSWORD, seedData, useTempDataDir } from "./helpers.js";

const dataDir = useTempDataDir();
const seed: any = seedData();
seed.roles.push({ id: 5, name: "کم‌دسترسی", permissions: ["my-projects"] });
seed.colleagues.push({ id: 5, username: "low", passwordHash: seed.colleagues[0].passwordHash, full_name: "کم", role_id: 5, is_active: 1, phone: "09120000000", email: "low@example.com" });
seed.colleagues[1].phone = "09121111111";
seed.contents.push({ id: 10, title: "کارت کم", org_id: 1, status: "in_progress", assigned_colleagues: ["کم"], caption: "x", video_link: "https://x.test/v", publish_date: "1405/03/20" });
fs.writeFileSync(path.join(dataDir, "db.json"), JSON.stringify(seed));
fs.mkdirSync(path.join(dataDir, "uploads"), { recursive: true });
const brandFile = "file_1700000000000_brandone.png";
const otherFile = "file_1700000000000_brandtwo.png";
for (const f of [brandFile, otherFile]) fs.writeFileSync(path.join(dataDir, "uploads", f), "png");

const { initDatabase, closeDatabase } = await import("../src/store/db.js");
const { createApp } = await import("../src/app.js");
const state = await import("../src/store/state.js");
const { currentTotp } = await import("../src/utils/totp.js");
const { resetLoginLockouts } = await import("../src/routes/api_routes/auth.js");
const { archiveOldHistory, archiveDir } = await import("../src/utils/archive.js");
const { createBackup, listBackups } = await import("../src/utils/backups.js");

let app: any;
async function login(username: string, extra: Record<string, unknown> = {}) {
  const agent = request.agent(app);
  const res = await agent.post("/api/login").send({ username, password: PASSWORD, ...extra });
  assert.equal(res.body.status, "success", `login ${username}: ${JSON.stringify(res.body)}`);
  return agent;
}
const card = (id: number) => state.contents.find((c: any) => c.id === id)!;

before(async () => {
  await initDatabase();
  app = createApp();
  card(1).review_versions = [{ id: 1, files: ["/uploads/" + brandFile] }];
  card(2).review_versions = [{ id: 1, files: ["/uploads/" + otherFile] }];
});
after(async () => {
  await closeDatabase();
});

describe("card conversations and sending to the brand", () => {
  it("are limited to the card's team for colleagues without board-wide access", async () => {
    const low = await login("low");
    assert.equal((await low.get("/api/content_thread?id=1")).status, 403);
    assert.equal((await low.post("/api/content_thread").send({ id: 1, text: "سلام" })).status, 403);
    assert.equal((await low.get("/api/content_thread?id=10")).status, 200);
    const sent = await low.post("/api/send_to_client").send({ ids: [1], force: true });
    assert.deepEqual(sent.body.sent || [], []);
    assert.equal(card(1).status, "raw");
  });
});

describe("colleague contact details", () => {
  it("are only listed for people who manage the team", async () => {
    const low = await login("low");
    const list = (await low.get("/api/get_colleagues")).body.data;
    assert.ok(list.length > 1);
    assert.ok(list.every((c: any) => c.phone === undefined && c.email === undefined));
    const admin = await login("admin");
    const full = (await admin.get("/api/get_colleagues")).body.data;
    assert.equal(full.find((c: any) => c.id === 2).phone, "09121111111");
  });
});

describe("two-step login", () => {
  it("asks for the app's code, refuses a reused or wrong one and accepts a recovery code once", async () => {
    resetLoginLockouts();
    const ali = await login("ali");
    const setup = await ali.post("/api/twofa_setup").send({});
    assert.match(setup.body.data.qr, /<svg/);
    const secret = setup.body.data.secret;
    const wrong = await ali.post("/api/twofa_enable").send({ code: "000000" === currentTotp(secret) ? "111111" : "000000" });
    assert.equal(wrong.status, 400);
    const on = await ali.post("/api/twofa_enable").send({ code: currentTotp(secret) });
    assert.equal(on.body.status, "success");
    const codes: string[] = on.body.data.backup_codes;
    assert.equal(codes.length, 10);
    // The browser that turned it on stays signed in.
    assert.equal((await ali.get("/api/check_auth")).body.status, "success");
    assert.equal(JSON.stringify((await ali.get("/api/manage_users")).body).includes(secret), false);

    const step1 = await request(app).post("/api/login").send({ username: "ali", password: PASSWORD });
    assert.equal(step1.body.status, "need_2fa");
    const bad = await request(app).post("/api/login").send({ username: "ali", password: PASSWORD, code: "12345" });
    assert.equal(bad.status, 401);
    // The code used to turn it on cannot be used again.
    const replay = await request(app).post("/api/login").send({ username: "ali", password: PASSWORD, code: currentTotp(secret) });
    assert.equal(replay.status, 401);
    resetLoginLockouts();
    await login("ali", { code: codes[0].toUpperCase() });
    const again = await request(app).post("/api/login").send({ username: "ali", password: PASSWORD, code: codes[0] });
    assert.equal(again.status, 401, "a recovery code works once");
    assert.equal(state.colleagues.find((c: any) => c.id === 2).totp_backup.length, 9);

    // A manager can turn it off for someone who lost their phone.
    resetLoginLockouts();
    const admin = await login("admin");
    await admin.post("/api/reset_account_security").send({ kind: "colleague", id: 2, disable_2fa: true });
    assert.equal((await ali.get("/api/check_auth")).body.status, "error", "old sessions end");
    await login("ali");
  });
});

describe("sign out other devices", () => {
  it("ends every other session but keeps this one", async () => {
    resetLoginLockouts();
    const phone = await login("brand1");
    const laptop = await login("brand1");
    assert.equal((await laptop.post("/api/logout_everywhere").send({})).body.status, "success");
    assert.equal((await laptop.get("/api/check_auth")).body.status, "success");
    assert.equal((await phone.get("/api/check_auth")).body.status, "error");
  });
});

describe("uploaded files", () => {
  it("open only for signed-in people they belong to, or with an unexpired share link", async () => {
    resetLoginLockouts();
    assert.equal((await request(app).get("/uploads/" + brandFile)).status, 401);
    const ali = await login("ali");
    assert.equal((await ali.get("/uploads/" + brandFile)).status, 200);
    const brand = await login("brand1");
    assert.equal((await brand.get("/uploads/" + brandFile)).status, 200);
    assert.equal((await brand.get("/uploads/" + otherFile)).status, 404);
    const share = await ali.post("/api/share_file_link").send({ url: "/uploads/" + brandFile });
    const rel = new URL(share.body.url).pathname + new URL(share.body.url).search;
    assert.equal((await request(app).get(rel)).status, 200);
    assert.equal((await request(app).get(rel.replace(/.$/, (c) => (c === "A" ? "B" : "A")))).status, 401);
    assert.equal((await brand.post("/api/share_file_link").send({ url: "/uploads/" + brandFile })).status, 403);
    // The studio logo is public (login page).
    state.settings.studio_info = { ...(state.settings.studio_info || {}), logo: "/uploads/" + otherFile };
    assert.equal((await request(app).get("/uploads/" + otherFile)).status, 200);
  });
});

describe("board list and history", () => {
  it("sends cards without their history and loads it per card", async () => {
    card(1).activity_log = [{ user: "x", action: "y", timestamp: "z" }];
    const admin = await login("admin");
    const list = (await admin.get("/api/get_depot_contents")).body.data;
    const one = list.find((c: any) => c.id === 1);
    assert.equal(one.activity_log, undefined);
    assert.equal(one.activity_count, 1);
    const hist = await admin.get("/api/content_history?id=1");
    assert.equal(hist.body.data.activity_log.length, 1);
    const low = await login("low");
    assert.equal((await low.get("/api/content_history?id=1")).status, 403);
  });

  it("archives old history to disk instead of deleting it", () => {
    card(1).activity_log = Array.from({ length: 620 }, (_, i) => ({ user: "u", action: "a" + i, timestamp: "t" }));
    state.batch_operations.push({ id: 99, timestamp: new Date(Date.now() - 40 * 86400000).toISOString(), previous_states: [] });
    assert.equal(archiveOldHistory(), true);
    assert.equal(card(1).activity_log.length, 500);
    assert.equal(card(1).activity_archived, 120);
    assert.ok(!state.batch_operations.some((op: any) => op.id === 99));
    const lines = zlib.gunzipSync(fs.readFileSync(path.join(archiveDir(), "card-activity.jsonl.gz"))).toString().trim().split("\n");
    assert.equal(lines.length, 120);
    assert.equal(JSON.parse(lines[0]).card_id, 1);
    const ops = zlib.gunzipSync(fs.readFileSync(path.join(archiveDir(), "batch-operations.jsonl.gz"))).toString();
    assert.match(ops, /"id":99/);
  });
});

describe("restoring a backup", () => {
  it("needs the typed confirmation and saves the current data first", async () => {
    resetLoginLockouts();
    const backup = createBackup(true);
    const before = listBackups().length;
    card(2).title = "تغییر بعد از پشتیبان";
    const admin = await login("admin");
    assert.equal((await admin.post("/api/backups/restore").send({ name: backup.name, confirm: "بله" })).status, 400);
    const low = await login("low");
    assert.equal((await low.post("/api/backups/restore").send({ name: backup.name, confirm: "بازگردانی" })).status, 403);
    const r = await admin.post("/api/backups/restore").send({ name: backup.name, confirm: "بازگردانی" });
    assert.equal(r.body.status, "success", JSON.stringify(r.body));
    assert.equal(card(2).title, "محتوای دو");
    assert.equal(listBackups().length, before + 1);
  });
});

describe("request size", () => {
  it("refuses big bodies on ordinary saves", async () => {
    resetLoginLockouts();
    const admin = await login("admin");
    const big = "x".repeat(3 * 1024 * 1024);
    assert.equal((await admin.post("/api/manage_settings").send({ action: "noop", pad: big })).status, 413);
    assert.notEqual((await admin.post("/api/upload_image").send({ image: "data:image/png;base64," + big })).status, 413);
  });
});
