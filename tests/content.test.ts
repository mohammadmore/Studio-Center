import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import request from "supertest";
import { PASSWORD, seedData, useTempDataDir } from "./helpers.js";

const dataDir = useTempDataDir();
const seed: any = seedData();
seed.roles.push({ id: 5, name: "ساده", permissions: [] }, { id: 6, name: "درخواست‌ها", permissions: ["requests"] });
const hash = seed.colleagues[0].passwordHash;
seed.colleagues.push(
  { id: 5, username: "sade", passwordHash: hash, full_name: "ساده", role_id: 5, is_active: 1 },
  { id: 6, username: "reqs", passwordHash: hash, full_name: "درخواست", role_id: 6, is_active: 1 },
);
seed.contents.push(
  { id: 10, title: "تکراری", org_id: 1, status: "todo" },
  { id: 11, title: "کار ساده", org_id: 1, status: "done", assigned_colleagues: ["ساده"], caption: "متن", video_link: "https://x.test/v", publish_date: "1405/02/02" },
  { id: 12, title: "مرخصی", org_id: 2, status: "todo", project_manager: "علی", assigned_colleagues: ["ساده"] },
  { id: 13, title: "مرخصی ۲", org_id: 2, status: "todo", project_manager: "مدیر", assigned_colleagues: ["علی"] },
  { id: 14, title: "نوع", org_id: 2, status: "todo", content_type: "پوستر", components_count: { "پوستر": 2 } },
);
seed.contentTemplates = [{ id: 1, name: "ماهانه", items: [{ dayOffset: 31, type: "پوستر", topic: "پایان ماه" }, { dayOffset: 2, type: "پوستر", topic: "الف" }] }];
seed.invoices = [{ id: 1, org_id: 2, invoice_number: "1", status: "issued", total: 10, items: [] }];
seed.collections = [{ id: 1, title: "مجموعه", org_id: 2 }];
seed.requests = [{ id: 1, org_id: 2, title: "درخواست", status: "new" }];
seed.tokens.push({ id: 2, org_id: 2, platform_name: "x", access_token: "T", status: "active" });
seed.smartEventsBank = [
  { id: 1, title: "قمری تعطیل", calendar_type: "ghamari", base_year: 1405, shamsi_month: 4, shamsi_day: 4, is_holiday: 1 },
  { id: 2, title: "میلادی تعطیل", calendar_type: "miladi", base_year: 1405, shamsi_month: 4, shamsi_day: 9, is_holiday: 1 },
];
fs.writeFileSync(path.join(dataDir, "db.json"), JSON.stringify(seed));

const { initDatabase, closeDatabase } = await import("../src/store/db.js");
const { createApp } = await import("../src/app.js");
const state = await import("../src/store/state.js");
const { syncLeaveStatuses } = await import("../src/jobs.js");
const { addDaysToJalali, todayJalali } = await import("../src/utils/helpers.js");
const { updateSettingsForTest } = { updateSettingsForTest: (k: string, v: any) => ((state.settings as any)[k] = v) };

let app: any;
let admin: any;
async function login(username: string) {
  const agent = request.agent(app);
  const res = await agent.post("/api/login").send({ username, password: PASSWORD });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return agent;
}
const card = (id: number) => state.contents.find((c: any) => c.id === id)!;

before(async () => {
  await initDatabase();
  app = createApp();
  admin = await login("admin");
});
after(async () => {
  await closeDatabase();
});

describe("scheduling and dates", () => {
  it("does not repeat the repeats when the same card is scheduled again", async () => {
    const body = { id: 10, publish_date: "1405/02/01", is_recurring: true, recurrence_interval_days: 7, recurrence_count: 4 };
    const repeats = () => state.contents.filter((c: any) => c.parent_id === 10);
    await admin.post("/api/schedule_content").send(body).expect(200);
    assert.equal(repeats().length, 3);
    await admin.post("/api/schedule_content").send(body).expect(200);
    assert.equal(repeats().length, 3);
    // A new start date moves the coming ones; a longer series only adds what is missing.
    await admin.post("/api/schedule_content").send({ ...body, publish_date: "1405/02/02", recurrence_count: 5 }).expect(200);
    assert.deepEqual(repeats().map((c: any) => c.publish_date), ["1405/02/09", "1405/02/16", "1405/02/23", "1405/02/30"]);
    // Scheduling one of the repeats does not start a series of its own.
    await admin.post("/api/schedule_content").send({ ...body, id: repeats()[0].id }).expect(200);
    assert.equal(state.contents.filter((c: any) => c.is_recurrence_instance).length, 4);
  });

  it("refuses statuses that belong to no column", async () => {
    await admin.post("/api/add_content").send({ action: "update_status", id: 1, status: "nonsense" }).expect(400);
    await admin.post("/api/update_content_details").send({ id: 1, status: "nonsense" }).expect(400);
    await admin.post("/api/batch_edit_contents").send({ ids: [1], action: "status", status: "nonsense" }).expect(400);
    await admin.post("/api/schedule_content").send({ id: 1, publish_date: "1405/02/02", status: "nonsense" }).expect(400);
    assert.equal(card(1).status, "raw");
  });

  it("leaves impossible dates out of an Excel import and says so", async () => {
    const r = await admin.post("/api/bulk_import_contents").send({
      items: [{ "عنوان": "الف", "تاریخ انتشار": "1405/13/45" }, { "عنوان": "ب", "تاریخ انتشار": "2026-05-01" }, { "عنوان": "ج", "تاریخ انتشار": "۱۴۰۵/۲/۵ 12:00" }],
    });
    assert.equal(r.body.invalid_dates, 2);
    assert.deepEqual(r.body.data.map((c: any) => c.publish_date), ["", "", "1405/02/05"]);
    const s = await admin.post("/api/bulk_schedule_contents").send({ items: [{ content_id: 1, org_name: "برند یک", publish_date: "1405/07/31" }] });
    assert.equal(s.body.status, "warning");
  });

  it("applies a template once and fits it to the month", async () => {
    const body = { template_id: 1, org_id: 1, year: 1405, month: 8 };
    await admin.post("/api/apply_content_template").send(body).expect(200);
    const again = await admin.post("/api/apply_content_template").send(body);
    assert.equal(again.body.added, 0);
    assert.deepEqual(state.templateSuggestions.map((s: any) => s.day).sort(), [2, 30].sort());
  });

  it("marks lunar and Gregorian holidays", async () => {
    const r = await admin.get("/api/get_events?year=1405&month=4");
    assert.ok(r.body.special_holidays.includes(9), JSON.stringify(r.body.special_holidays));
    assert.ok(r.body.special_holidays.some((d: number) => Math.abs(d - 4) <= 1));
  });

  it("uses Tehran's day whatever the host's clock says", () => {
    assert.equal(todayJalali(new Date("2026-12-27T21:30:00Z")), "1405/10/07");
  });
});

describe("working together", () => {
  it("stops a save that would overwrite someone else's change, field by field", async () => {
    const ali = await login("ali");
    await ali.post("/api/update_content_details").send({ id: 1, caption: "متن علی", expected: { caption: "" } }).expect(200);
    const r = await admin.post("/api/update_content_details").send({ id: 1, caption: "متن مدیر", expected: { caption: null } });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, "conflict");
    assert.match(r.body.message, /علی/);
    assert.equal(card(1).caption, "متن علی");
    // A field nobody touched is saved; so is an overwrite the user confirmed.
    await admin.post("/api/update_content_details").send({ id: 1, title: "تازه", expected: { title: "محتوای یک" } }).expect(200);
    await admin.post("/api/update_content_details").send({ id: 1, caption: "متن مدیر", expected: { caption: null }, force: true }).expect(200);
    assert.equal(card(1).caption, "متن مدیر");
  });

  it("lets a colleague send their own card to the client, and only that", async () => {
    const sade = await login("sade");
    const r = await sade.post("/api/send_to_client").send({ ids: [11, 2] }).expect(200);
    assert.deepEqual(r.body.sent, [11]);
    const brand = await login("brand1");
    await brand.post("/api/send_to_client").send({ ids: [11] }).expect(403);
  });

  it("holds imported cards for internal approval", async () => {
    const { internalApprovalRequired } = await import("../src/utils/workflowUtils.js");
    updateSettingsForTest("workflow", { ...(state.settings as any).workflow, internal_approval_required: true });
    if (!internalApprovalRequired()) return assert.fail("internal approval could not be switched on");
    const ali = await login("ali");
    const r = await ali.post("/api/bulk_import_contents").send({ items: [{ "عنوان": "پرشی", "سازمان": "برند یک", "وضعیت": "ارزیابی کارفرما" }] });
    assert.equal(r.body.data[0].status, "review");
    assert.equal(r.body.held_for_approval, 1);
    updateSettingsForTest("workflow", { ...(state.settings as any).workflow, internal_approval_required: false });
  });

  it("tells everyone in charge of requests, not only the admin", async () => {
    const brand = await login("brand1");
    await brand.post("/api/requests").send({ action: "create", title: "ویدیو نوروز" }).expect(200);
    const told = state.notifications.filter((n: any) => n.type === "request_new");
    assert.ok(told.some((n: any) => n.role_target === "admin"));
    assert.deepEqual(told.filter((n: any) => n.role_target === "colleague").map((n: any) => n.user_id), [6]);
  });

  it("gives work back when a leave ends", async () => {
    const today = todayJalali();
    const saved = await admin.post("/api/save_leave").send({ user_id: 2, substitute_id: 5, start_date: today, end_date: addDaysToJalali(today, 2) });
    assert.equal(saved.status, 200);
    const leave = state.leaves[state.leaves.length - 1];
    await admin.post("/api/update_leave").send({ id: leave.id, status: "approved" }).expect(200);
    assert.equal(card(12).project_manager, "ساده");
    assert.deepEqual(card(13).assigned_colleagues, ["ساده"]);
    syncLeaveStatuses(addDaysToJalali(today, 3));
    assert.equal(card(12).project_manager, "علی");
    assert.deepEqual(card(12).assigned_colleagues, ["ساده"]);
    assert.deepEqual(card(13).assigned_colleagues, ["علی"]);
    // The same when a running leave is deleted.
    syncLeaveStatuses(today);
    assert.equal(card(12).project_manager, "ساده");
    await admin.post("/api/delete_leave").send({ id: leave.id }).expect(200);
    assert.equal(card(12).project_manager, "علی");
  });
});

describe("renames and deletions", () => {
  it("carries a renamed content type to the cards", async () => {
    await admin.post("/api/manage_settings").send({ action: "edit", id: 1, group: "content_type", name: "پوستر تازه" }).expect(200);
    assert.equal(card(14).content_type, "پوستر تازه");
    assert.deepEqual(card(14).components_count, { "پوستر تازه": 2 });
    assert.equal(state.contentTemplates[0].items[0].type, "پوستر تازه");
  });

  it("deletes a brand with everything of its own and brings it back whole", async () => {
    const del = await admin.post("/api/manage_orgs").send({ action: "delete", id: 2 });
    assert.equal(del.status, 200, JSON.stringify(del.body));
    for (const t of ["collections", "requests", "tokens"] as const) assert.ok(!(state as any)[t].some((r: any) => r.org_id === 2), t);
    assert.equal(state.invoices[0].org_name, "برند دو");
    // Its username is taken meanwhile: both accounts must not answer to it.
    await admin.post("/api/manage_orgs").send({ action: "add", org_name: "نو", username: "brand2", password: "Abcd12345", password_confirm: "Abcd12345" }).expect(200);
    const back = await admin.post("/api/recycle_bin").send({ action: "restore", bin_id: del.body.bin_id });
    assert.match(back.body.message, /brand2/);
    assert.equal(state.organizations.filter((o: any) => o.username === "brand2").length, 1);
    for (const t of ["collections", "requests", "tokens"] as const) assert.ok((state as any)[t].some((r: any) => r.org_id === 2), t);
  });
});
