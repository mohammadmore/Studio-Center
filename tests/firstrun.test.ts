import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import request from "supertest";
import { useTempDataDir } from "./helpers.js";

// A host where nothing was set up: no session secret, no admin password, no data.
const dataDir = useTempDataDir();
process.env.NODE_ENV = "production";
delete process.env.SESSION_SECRET;
delete process.env.ADMIN_PASSWORD;
const { config } = await import("../src/config.js");
const { initDatabase, closeDatabase } = await import("../src/store/db.js");
const { createApp } = await import("../src/app.js");

const file = path.join(dataDir, "first-login.txt");
let app: any;
before(async () => {
  await initDatabase();
  app = createApp();
});
after(async () => {
  await closeDatabase();
});

describe("first run without any settings", () => {
  it("keeps one session key in the data folder", () => {
    assert.equal(fs.readFileSync(path.join(dataDir, ".session.key"), "utf8"), config.sessionSecret);
    assert.equal(fs.readdirSync(dataDir).filter((f) => f.endsWith(".tmp")).length, 0);
  });

  it("writes the first password to a file until it is changed", async () => {
    const password = /^password: (\S+)$/m.exec(fs.readFileSync(file, "utf8"))![1];
    const agent = request.agent(app);
    const page = await agent.get("/login").expect(200);
    assert.ok(page.text.includes("first-login.txt"));
    assert.ok(!page.text.includes(password));
    await agent.post("/api/login").send({ username: "admin", password }).expect(200);
    await agent.post("/api/change_password").send({ current_password: password, password: "Another-pass-77", password_confirm: "Another-pass-77" }).expect(200);
    assert.ok(!fs.existsSync(file));
    assert.ok(!(await request(app).get("/login")).text.includes("first-login.txt"));
  });
});
