import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import request from "supertest";
import { PASSWORD, seedData, useTempDataDir } from "./helpers.js";

const dataDir = useTempDataDir();
const seed: any = seedData();
const hash = seed.colleagues[0].passwordHash;
seed.roles = [
  { id: 1, name: "مدیر کل", permissions: ["admin"] },
  { id: 7, name: "منابع انسانی", permissions: ["manage_roles", "add-user", "team"] },
  { id: 8, name: "طراح", permissions: ["depot"] },
];
seed.colleagues[1].role_id = 8;
seed.colleagues.push({ id: 7, username: "hrman", passwordHash: hash, full_name: "منابع", role_id: 7, is_active: 1 });
seed.colleagues.push({ id: 8, username: "two", passwordHash: hash, full_name: "دو مرحله", role_id: 8, is_active: 1, totp_enabled: false, totp_pending: "JBSWY3DPEHPK3PXP" });
seed.contents[0].deliverables = [{ id: 1, url: "/uploads/final.zip", name: "final.zip" }];
seed.settings.studio_info = { name: "استودیو", bank_accounts: [{ id: "a", title: "ملت", card: "6104", is_default: true }, { id: "b", title: "ملی", card: "6037" }] };
seed.invoices = [{ id: 1, org_id: 1, invoice_number: "1", status: "issued", sent_at: "2026-01-01T00:00:00Z", total: 10, items: [] }];
fs.writeFileSync(path.join(dataDir, "db.json"), JSON.stringify(seed));

const { initDatabase, closeDatabase } = await import("../src/store/db.js");
const { createApp } = await import("../src/app.js");
const state = await import("../src/store/state.js");

let app: any;
async function login(username: string, password = PASSWORD) {
  const agent = request.agent(app);
  const res = await agent.post("/api/login").send({ username, password });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return agent;
}
before(async () => {
  await initDatabase();
  app = createApp();
});
after(async () => {
  await closeDatabase();
});

describe("access", () => {
  it("lets a role manager hand out only what they have", async () => {
    const hr = await login("hrman");
    await hr.post("/api/manage_roles").send({ action: "edit", id: 7, permissions: ["manage_roles", "add-user", "team", "finance"] }).expect(403);
    await hr.post("/api/manage_roles").send({ action: "add", name: "میان‌بر", permissions: ["finance"] }).expect(403);
    await hr.post("/api/manage_roles").send({ action: "edit", id: 8, permissions: ["depot", "settings"] }).expect(403);
    // What a role already has may stay; what they have may be added.
    await hr.post("/api/manage_roles").send({ action: "edit", id: 8, permissions: ["depot", "team"] }).expect(200);
    assert.deepEqual(state.roles.find((r: any) => r.id === 7).permissions, ["manage_roles", "add-user", "team"]);
  });

  it("gives a new colleague a role that exists", async () => {
    const admin = await login("admin");
    await admin.post("/api/manage_users").send({ action: "add", full_name: "نو", username: "newone", password: "Abcd12345" }).expect(200);
    const made = state.colleagues.find((c: any) => c.username === "newone");
    assert.ok(state.roles.some((r: any) => r.id === made.role_id && r.id !== 1), `role ${made.role_id}`);
    await admin.post("/api/manage_users").send({ action: "add", full_name: "نو۲", username: "newtwo", role_id: 99 }).expect(400);
  });

  it("lets everyone change their own password, knowing the old one", async () => {
    const ali = await login("ali");
    const other = await login("ali");
    await ali.post("/api/change_password").send({ current_password: "wrong", password: "Taze-12345", password_confirm: "Taze-12345" }).expect(400);
    await ali.post("/api/change_password").send({ current_password: PASSWORD, password: "Taze-12345", password_confirm: "x" }).expect(400);
    await ali.post("/api/change_password").send({ current_password: PASSWORD, password: "Taze-12345", password_confirm: "Taze-12345" }).expect(200);
    await ali.get("/api/get_my_projects").expect(200);
    await other.get("/api/get_my_projects").expect(401);
    await login("ali", "Taze-12345");
    const brand = await login("brand2");
    await brand.post("/api/change_password").send({ current_password: PASSWORD, password: "Taze-54321" }).expect(200);
    // The team page asks for it as well.
    const hr = await login("hrman");
    const r = await hr.post("/api/manage_users").send({ action: "edit", id: 7, password: "Taze-99999" });
    assert.equal(r.body.code, "current_password");
  });

  it("keeps bank accounts, prices and undelivered files from people who don't need them", async () => {
    const admin = await login("admin");
    const two = await login("two");
    const brand = await login("brand1");
    assert.equal((await admin.get("/api/get_studio_info")).body.data.bank_accounts.length, 2);
    for (const who of [two, brand]) {
      for (const url of ["/api/get_studio_info", "/api/manage_settings"]) {
        const body = JSON.stringify((await who.get(url)).body);
        assert.ok(!/6104|6037|"price"/.test(body), url + body);
      }
    }
    assert.ok(/"price"/.test(JSON.stringify((await admin.get("/api/manage_settings")).body)));
    const inv = await brand.get("/api/invoice_print_data?id=1").expect(200);
    assert.deepEqual(inv.body.bank_accounts.map((a: any) => a.id), ["a"]);
    const card = state.contents.find((c: any) => c.id === 1);
    const seen = async () => JSON.stringify([(await brand.get("/api/get_client_data")).body, (await brand.get("/api/review_detail?id=1")).body]);
    assert.ok(!(await seen()).includes("final.zip"));
    card.delivered_at = "2026-01-01T00:00:00Z";
    assert.ok((await seen()).includes("final.zip"));
  });

  it("stores two-step keys encrypted", async () => {
    const two = state.colleagues.find((c: any) => c.id === 8);
    assert.match(two.totp_pending, /^enc:v1:/);
    const agent = await login("two");
    const setup = await agent.post("/api/twofa_setup").send({});
    assert.match(setup.body.data.secret, /^[A-Z2-7]+$/);
    assert.match(two.totp_pending, /^enc:v1:/);
  });

  it("changes nothing of a brand when part of the form is refused", async () => {
    const admin = await login("admin");
    await admin.post("/api/manage_orgs").send({ action: "edit", id: 1, username: "renamed", password: "1" }).expect(400);
    assert.equal(state.organizations.find((o: any) => o.id === 1).username, "brand1");
  });
});
