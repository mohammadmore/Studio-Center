import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import zlib from "zlib";
import request from "supertest";
import { PASSWORD, seedData, useTempDataDir } from "./helpers.js";

const dataDir = useTempDataDir();
const seed: any = seedData();
seed.tokens = [];
seed.contents[0].publish_date = "1405/02/11";
seed.contents[0].activity_log = [{ action: "x", user: "ali", date: "2026-01-01" }];
seed.contents[0].cover_link = "/uploads/used.png";
seed.recycle_bin = [{ id: 1, type: "media", deleted_at: new Date().toISOString(), data: { id: 50, file_url: "/uploads/binned.png" } }];
fs.writeFileSync(path.join(dataDir, "db.json"), JSON.stringify(seed));
const uploads = path.join(dataDir, "uploads");
fs.mkdirSync(uploads, { recursive: true });
const old = new Date(Date.now() - 20 * 86400000);
for (const name of ["used.png", "binned.png", "orphan.png", "fresh.png"]) {
  fs.writeFileSync(path.join(uploads, name), "data");
  if (name !== "fresh.png") fs.utimesSync(path.join(uploads, name), old, old);
}

const { initDatabase, closeDatabase } = await import("../src/store/db.js");
const { createApp } = await import("../src/app.js");
const state = await import("../src/store/state.js");
const { tendUploadTrash, uploadSpaceProblem } = await import("../src/utils/uploadCleanup.js");
const { addAuditLog } = await import("../src/utils/logger.js");
const { auditArchivePath } = await import("../src/utils/archive.js");

let admin: any;
before(async () => {
  await initDatabase();
  admin = request.agent(createApp());
  await admin.post("/api/login").send({ username: "admin", password: PASSWORD }).expect(200);
});
after(async () => {
  await closeDatabase();
});

describe("upkeep", () => {
  it("sends the calendar without card history and leaves the card itself alone", async () => {
    const res = await admin.get("/api/get_events?year=1405&month=2").expect(200);
    const text = JSON.stringify(res.body);
    assert.ok(text.includes("history_lazy"));
    assert.ok(!text.includes("activity_log"));
    assert.equal(state.contents[0].activity_log.length >= 1, true);
  });

  it("sets aside only old files that nothing mentions, and brings them back when needed", async () => {
    const usage = (await admin.get("/api/storage_usage").expect(200)).body.data;
    assert.equal(usage.unused_files, 1);
    const done = (await admin.post("/api/storage_cleanup").send({}).expect(200)).body.data;
    assert.equal(done.files, 1);
    assert.deepEqual(fs.readdirSync(uploads).sort(), ["binned.png", "fresh.png", "used.png"]);
    state.contents[0].cover_link = "/uploads/orphan.png";
    await tendUploadTrash();
    assert.ok(fs.existsSync(path.join(uploads, "orphan.png")));
  });

  it("deletes set-aside files for good after 30 days", async () => {
    state.contents[0].cover_link = "/uploads/used.png";
    fs.utimesSync(path.join(uploads, "orphan.png"), old, old);
    await admin.post("/api/storage_cleanup").send({}).expect(200);
    await tendUploadTrash(Date.now() + 29 * 86400000);
    const find = () => fs.readdirSync(dataDir, { recursive: true }).filter((f) => String(f).endsWith("orphan.png"));
    assert.equal(find().length, 1);
    await tendUploadTrash(Date.now() + 31 * 86400000);
    assert.equal(find().length, 0);
  });

  it("refuses uploads over the quota", async () => {
    process.env.UPLOADS_QUOTA_MB = "1";
    assert.ok(await uploadSpaceProblem(2 * 1024 * 1024));
    assert.equal(await uploadSpaceProblem(1000), null);
    delete process.env.UPLOADS_QUOTA_MB;
  });

  it("archives old activity records instead of dropping them", () => {
    for (let i = 0; i < 2300; i++) addAuditLog("u", `کار ${i}`, "");
    assert.ok(state.audit_logs.length < 2200);
    const lines = zlib.gunzipSync(fs.readFileSync(auditArchivePath()!)).toString().trim().split("\n");
    const all = [...lines, ...state.audit_logs.map((l: any) => JSON.stringify(l))].join("\n");
    for (const i of [0, 150, 2299]) assert.ok(all.includes(`کار ${i}"`), String(i));
  });

  it("finds text whatever keyboard it was typed on", async () => {
    state.contents[0].title = "کیک تولد ۱۴۰۴";
    for (const q of ["كيك", "1404", "تولد کیک"]) {
      const res = await admin.get("/api/global_search").query({ q }).expect(200);
      assert.equal(res.body.results.contents.length, 1, q);
    }
  });

  it("replaces, expires and deletes account tokens", async () => {
    const send = (body: any) => admin.post("/api/save_token").send(body).expect(200);
    const account = { org_id: 1, platform_name: "اینستاگرام", account_username: "a" };
    await send({ ...account, access_token: "first-token" });
    await send({ ...account, access_token: "second-token" });
    await send({ org_id: 1, platform_name: "یوتیوب", account_username: "y", access_token: "key" });
    const list = async () => (await admin.get("/api/get_tokens").expect(200)).body.tokens;
    assert.equal((await list()).length, 2);
    assert.equal((await list())[1].expires_at, null);
    const token = state.tokens[0];
    token.expires_at = "2020-01-01T00:00:00Z";
    assert.equal((await list())[0].status, "expired");
    await send({ id: token.id, access_token: "third-token" });
    assert.equal((await list())[0].status, "active");
    await admin.post("/api/delete_token").send({ id: token.id }).expect(200);
    assert.equal((await list()).length, 1);
  });
});
