import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import request from "supertest";
import { PASSWORD, seedData, useTempDataDir } from "./helpers.js";

const dataDir = useTempDataDir();
const seed: any = seedData();
seed.roles.push({ id: 4, name: "مدیر هنری", permissions: ["depot", "approve_content"] });
seed.colleagues.push({ id: 4, username: "artdir", passwordHash: seed.colleagues[0].passwordHash, full_name: "مدیر هنری", role_id: 4, is_active: 1 });
seed.contents.push({ id: 3, title: "ویدیو معرفی", org_id: 1, status: "in_progress", stages: ["سناریو", "تدوین"], assigned_colleagues: ["علی"], project_manager: "مدیر" });
seed.leaves = [{ id: 1, user_id: 2, start_date: "1405/03/10", end_date: "1405/03/12", status: "approved" }];
fs.writeFileSync(path.join(dataDir, "db.json"), JSON.stringify(seed));

const { initDatabase, closeDatabase } = await import("../src/store/db.js");
const { createApp } = await import("../src/app.js");
const state = await import("../src/store/state.js");
const { checkStageDeadlines } = await import("../src/utils/workflowUtils.js");
const { plannedDeliveries, updateIntegrationConfig } = await import("../src/utils/notifiers.js");
const { decryptSecret, encryptSecret } = await import("../src/utils/secrets.js");
const { resetLoginLockouts } = await import("../src/routes/api_routes/auth.js");

let app: any;

async function login(username: string) {
  const agent = request.agent(app);
  const res = await agent.post("/api/login").send({ username, password: PASSWORD });
  assert.equal(res.status, 200, `login ${username}: ${JSON.stringify(res.body)}`);
  return agent;
}

const card = (id: number) => state.contents.find((c: any) => c.id === id)!;
const lastNotification = () => state.notifications[state.notifications.length - 1];

before(async () => {
  await initDatabase();
  app = createApp();
});
after(async () => {
  await closeDatabase();
});

describe("chunked uploads", () => {
  it("assembles pieces, resumes after a retried piece and streams with Range", async () => {
    const agent = await login("ali");
    const data = Buffer.alloc(9 * 1024 * 1024 + 123, 7);
    const init = await agent.post("/api/upload_init").send({ name: "clip.mp4", size: data.length });
    assert.equal(init.body.status, "success");
    const { upload_id, chunk_size } = init.body;
    for (let offset = 0; offset < data.length; offset += chunk_size) {
      const piece = data.subarray(offset, offset + chunk_size);
      const r = await agent
        .post(`/api/upload_chunk?upload_id=${upload_id}&offset=${offset}`)
        .set("Content-Type", "application/octet-stream")
        .send(piece);
      assert.equal(r.body.status, "success", JSON.stringify(r.body));
      if (offset === 0) {
        // The same piece sent twice is acknowledged, not appended again.
        const again = await agent
          .post(`/api/upload_chunk?upload_id=${upload_id}&offset=0`)
          .set("Content-Type", "application/octet-stream")
          .send(piece);
        assert.equal(again.body.received, piece.length);
      }
    }
    const done = await agent.post("/api/upload_complete").send({ upload_id });
    assert.equal(done.body.status, "success");
    assert.match(done.body.url, /^\/uploads\/file_.*\.mp4$/);
    const ranged = await agent.get(done.body.url).set("Range", "bytes=0-99");
    assert.equal(ranged.status, 206);
    assert.equal(ranged.headers["content-length"], "100");
  });

  it("refuses executable types and other users' uploads", async () => {
    const agent = await login("ali");
    const bad = await agent.post("/api/upload_init").send({ name: "x.html", size: 10 });
    assert.equal(bad.status, 400);
    const init = await agent.post("/api/upload_init").send({ name: "a.pdf", size: 10 });
    const other = await login("admin");
    const r = await other.post("/api/upload_complete").send({ upload_id: init.body.upload_id });
    assert.equal(r.status, 404);
  });
});

describe("requests and briefs", () => {
  it("lets a brand send a brief that the studio turns into a card", async () => {
    const client = await login("brand1");
    const created = await client.post("/api/requests").send({
      action: "create",
      title: "کمپین نوروز",
      goal: "فروش",
      audience: "جوانان",
      deadline: "۱۴۰۵/۱/۱۵",
      org_id: 2, // ignored: clients always write to their own brand
    });
    assert.equal(created.body.status, "success");
    assert.equal(created.body.data.org_id, 1);
    assert.equal(created.body.data.deadline, "1405/01/15");
    assert.equal(lastNotification().type, "request_new");

    const other = await login("brand2");
    const list2 = await other.get("/api/requests");
    assert.equal(list2.body.data.length, 0);

    const admin = await login("admin");
    const conv = await admin.post("/api/requests").send({ action: "convert", id: created.body.data.id, project_manager_id: 1, stages: ["ایده"] });
    assert.equal(conv.body.status, "success");
    const c = card(conv.body.content.id);
    assert.equal(c.brief.goal, "فروش");
    assert.equal(c.publish_date, "1405/01/15");
    const again = await admin.post("/api/requests").send({ action: "convert", id: created.body.data.id });
    assert.equal(again.status, 400);
    const mine = await client.get("/api/requests");
    assert.equal(mine.body.data[0].status, "converted");
  });

  it("keeps staff without the permission out", async () => {
    const res = await request(app).get("/api/requests");
    assert.equal(res.status, 401);
  });
});

describe("stage owners and deadlines", () => {
  it("assigns stages, warns about leave and hands work over", async () => {
    const admin = await login("admin");
    const res = await admin.post("/api/update_stage_plan").send({
      id: 3,
      plan: { "سناریو": { owner_id: 1, due_date: "1405/03/01" }, "تدوین": { owner_id: 2, due_date: "1405/03/11" } },
    });
    assert.equal(res.body.status, "success");
    assert.ok(res.body.warnings.some((w: string) => w.includes("مرخصی")), JSON.stringify(res.body.warnings));
    const before = state.notifications.length;
    await admin.post("/api/toggle_stage").send({ id: 3, stage: "سناریو", isChecked: true });
    const handoff = state.notifications.slice(before).find((n: any) => n.type === "stage_handoff");
    assert.ok(handoff);
    assert.equal(handoff.user_id, 2);
  });

  it("reminds and escalates overdue stages once a day", () => {
    const before = state.notifications.length;
    assert.equal(checkStageDeadlines("1405/03/14"), true);
    const fresh = state.notifications.slice(before);
    assert.ok(fresh.some((n: any) => n.type === "stage_overdue" && n.role_target === "colleague" && n.user_id === 2));
    assert.ok(fresh.some((n: any) => n.type === "stage_overdue" && n.role_target === "admin"));
    assert.equal(checkStageDeadlines("1405/03/14"), false);
  });
});

describe("review versions and internal approval", () => {
  it("blocks sending to the client until approved internally", async () => {
    const admin = await login("admin");
    await admin.post("/api/workflow_settings").send({ internal_approval_required: true });
    const ali = await login("ali");
    const blocked = await ali.post("/api/add_content").send({ action: "update_status", id: 1, status: "client_review" });
    assert.equal(blocked.status, 400);

    const sub = await ali.post("/api/review_versions").send({ action: "submit", id: 1, files: [{ name: "v1.mp4", url: "/uploads/file_1.mp4" }] });
    assert.equal(sub.body.status, "success");
    assert.equal(card(1).status, "review");

    const client = await login("brand1");
    const hidden = await client.get("/api/review_detail?id=1");
    assert.equal(hidden.body.data.versions.length, 0);

    const notApprover = await ali.post("/api/review_versions").send({ action: "internal", id: 1, decision: "approve" });
    assert.equal(notApprover.status, 403);
    const art = await login("artdir");
    const ok = await art.post("/api/review_versions").send({ action: "internal", id: 1, decision: "approve" });
    assert.equal(ok.body.status, "success");
    assert.equal(card(1).status, "client_review");

    const visible = await client.get("/api/review_detail?id=1");
    assert.equal(visible.body.data.versions.length, 1);
    assert.equal(visible.body.data.versions[0].internal, undefined);
  });

  it("keeps time-coded feedback and every decision, and counts revision rounds", async () => {
    state.organizations.find((o: any) => o.id === 1)!.contract = { revision_limit: 1, quotas: [] };
    const client = await login("brand1");
    const fb = await client.post("/api/review_feedback").send({ id: 1, text: "لوگو کوچک است", timecode: 12.5, x: 40, y: 20 });
    assert.equal(fb.body.feedback.timecode, 12.5);
    const r1 = await client.post("/api/client_review").send({ content_id: 1, action: "reject", comment: "اول" });
    assert.equal(r1.body.over_limit, false);

    const ali = await login("ali");
    await ali.post("/api/review_versions").send({ action: "submit", id: 1, files: [{ name: "v2.mp4", url: "/uploads/file_2.mp4" }] });
    const art = await login("artdir");
    await art.post("/api/review_versions").send({ action: "internal", id: 1, decision: "approve" });
    const r2 = await client.post("/api/client_review").send({ content_id: 1, action: "reject", comment: "دوم" });
    assert.equal(r2.body.revision_rounds, 2);
    assert.equal(r2.body.over_limit, true);
    assert.equal(card(1).client_reviews.length, 2);
    assert.equal(card(1).client_reviews[0].comment, "اول");

    const other = await login("brand2");
    const denied = await other.post("/api/review_feedback").send({ id: 1, text: "x" });
    assert.equal(denied.status, 403);
    const admin = await login("admin");
    await admin.post("/api/workflow_settings").send({ internal_approval_required: false });
  });

  it("asks for caption approval again after the text changes", async () => {
    const client = await login("brand1");
    await client.post("/api/caption_review").send({ id: 1, decision: "approve" });
    assert.equal(card(1).caption_approval.status, "approved");
    const ali = await login("ali");
    const r = await ali.post("/api/update_captions").send({ id: 1, captions: { "اینستاگرام": "متن جدید #نوروز" } });
    assert.equal(r.body.status, "success");
    assert.equal(card(1).platform_captions["اینستاگرام"], "متن جدید #نوروز");
    assert.equal(card(1).caption_approval.status, "pending");
  });

  it("delivers final files to the brand only", async () => {
    const ali = await login("ali");
    await ali.post("/api/deliverables").send({ action: "add", id: 1, files: [{ name: "final.mp4", url: "/uploads/file_9.mp4" }] });
    const d = await ali.post("/api/deliverables").send({ action: "deliver", id: 1 });
    assert.ok(d.body.delivered_at);
    assert.equal(lastNotification().type, "delivery");
    const client = await login("brand1");
    const files = await client.get("/api/client_deliverables");
    assert.equal(files.body.data[0].files[0].name, "final.mp4");
    const other = await login("brand2");
    assert.equal((await other.get("/api/client_deliverables")).body.data.length, 0);
  });
});

describe("contracts and quotes", () => {
  it("compares the package with what was delivered and bills the difference", async () => {
    const admin = await login("admin");
    await admin.post("/api/manage_contract").send({
      org_id: 2,
      contract: { title: "پکیج طلایی", monthly_fee: 1000, quotas: [{ content_type: "پوستر", count: 2, unit_price: 100 }], credit_shortfall: true },
    });
    state.contents.push(
      { id: 50, title: "p1", org_id: 2, content_type: "پوستر", status: "published", publish_date: "1405/02/03" },
      { id: 51, title: "p2", org_id: 2, content_type: "پوستر", status: "todo", publish_date: "1405/02/09" },
    );
    const usage = await admin.get("/api/contract_usage?org_id=2&year=1405&month=2");
    const row = usage.body.data.rows.find((r: any) => r.content_type === "پوستر");
    assert.equal(row.delivered, 1);
    assert.equal(row.planned, 1);
    assert.equal(row.shortfall, 1);
    const inv = await admin.post("/api/contract_invoice").send({ org_id: 2, year: 1405, month: 2, doc_type: "quote" });
    assert.equal(inv.body.status, "success");
    assert.equal(inv.body.data.total, 900);

    const sent = await admin.post("/api/invoices").send({ action: "send_quote", id: inv.body.data.id });
    assert.equal(sent.body.status, "success");
    const client = await login("brand2");
    const quotes = await client.get("/api/client_quotes");
    assert.equal(quotes.body.data[0].doc_type, "quote");
    const acc = await client.post("/api/client_quotes").send({ id: inv.body.data.id, decision: "accept" });
    assert.equal(acc.body.status, "success");
    const invoice = state.invoices.find((i: any) => i.id === acc.body.invoice_id)!;
    assert.equal(invoice.doc_type, "invoice");
    assert.equal(invoice.quote_id, inv.body.data.id);
    const twice = await client.post("/api/client_quotes").send({ id: inv.body.data.id, decision: "accept" });
    assert.equal(twice.status, 400);
  });
});

describe("invoices reach the client only when sent", () => {
  it("hides unsent invoices, sends them, and serves the printable copy to the right people", async () => {
    const admin = await login("admin");
    const saved = await admin.post("/api/invoices").send({
      action: "save", org_id: 1, doc_type: "invoice", status: "issued", issue_date: "1405/08/01", due_date: "1405/08/20",
      items: [{ type: "ریلز معرفی\nبا زیرنویس", platform: "اینستاگرام", qty: 2, unit_price: 1500000, row_total: 3000000 }],
      subtotal: 3000000, tax: 0, discount: 0, total: 3000000, paid_amount: 0, currency: "rial",
      print_options: { theme: "plain", paper: "A5", title: "صورتحساب نهایی", show_signature: false, evil: "<script>" },
    });
    assert.equal(saved.body.status, "success");
    const id = saved.body.data.id;
    assert.equal(saved.body.data.currency, "rial");
    assert.deepEqual(saved.body.data.print_options, { theme: "plain", paper: "A5", title: "صورتحساب نهایی", show_signature: false });

    const client = await login("brand1");
    const before = await client.get("/api/client_quotes");
    assert.ok(!before.body.data.some((i: any) => i.id === id), "issued but unsent invoice must stay hidden");
    assert.equal((await client.get(`/api/invoice_print_data?id=${id}`)).status, 404);

    const sent = await admin.post("/api/invoices").send({ action: "send_invoice", id });
    assert.equal(sent.body.status, "success");
    assert.equal(lastNotification().type, "invoice_sent");
    const after = await client.get("/api/client_quotes");
    const mine = after.body.data.find((i: any) => i.id === id);
    assert.ok(mine);
    assert.equal(mine.currency, "rial");
    const print = await client.get(`/api/invoice_print_data?id=${id}`);
    assert.equal(print.body.status, "success");
    assert.equal(print.body.data.print_options.paper, "A5");
    assert.equal(print.body.organization.id, 1);

    // Saving print options is staff-only; another brand cannot read this document.
    assert.equal((await client.post("/api/invoices").send({ action: "save_print_options", id, print_options: {} })).status, 403);
    const opts = await admin.post("/api/invoices").send({ action: "save_print_options", id, print_options: { theme: "glass", paper: "A4", show_words: false } });
    assert.deepEqual(opts.body.data, { theme: "glass", paper: "A4", show_words: false });
    const other = state.organizations.find((o: any) => o.id !== 1);
    if (other) {
      const inv = state.invoices.find((i: any) => i.id === id);
      inv.org_id = other.id;
      assert.equal((await client.get(`/api/invoice_print_data?id=${id}`)).status, 404);
      inv.org_id = 1;
    }
    const page = await client.get(`/invoice-print?id=${id}`);
    assert.equal(page.status, 200);
  });

  it("saves free invoices and suggests earlier items with their latest price", async () => {
    const admin = await login("admin");
    const free = await admin.post("/api/invoices").send({
      action: "save", org_id: 1, doc_type: "invoice", free: true, currency: "toman",
      items: [{ type: "تیشرت چاپی با لوگو", platform: "", qty: 50, unit_price: 350000, row_total: 17500000 }, { type: "اجاره غرفه نمایشگاه", qty: 1, unit_price: 9000000, row_total: 9000000 }],
      subtotal: 26500000, total: 26500000,
    });
    assert.equal(free.body.data.free, true);
    await admin.post("/api/invoices").send({ action: "save", org_id: 1, free: true, items: [{ type: "تیشرت چاپی با لوگو", qty: 10, unit_price: 380000, row_total: 3800000 }], total: 3800000 });
    const sug = await admin.get("/api/invoice_item_suggestions");
    const shirt = sug.body.data.find((s: any) => s.type === "تیشرت چاپی با لوگو");
    assert.equal(shirt.count, 2);
    assert.equal(shirt.unit_price, 380000);
    assert.equal(shirt.free, true);
    assert.equal(sug.body.data[0].free, true, "items of free invoices come first");
    const loaded = await admin.get(`/api/generate_invoice?invoice_id=${free.body.data.id}`);
    assert.equal(loaded.body.free, true);
    const client = await login("brand1");
    assert.equal((await client.get("/api/invoice_item_suggestions")).status, 403);
  });

  it("keeps every version when saving over an invoice, or issues a new number", async () => {
    const admin = await login("admin");
    const base = { action: "save", org_id: 1, doc_type: "invoice", status: "issued", issue_date: "1405/08/01", currency: "toman" };
    const first = await admin.post("/api/invoices").send({ ...base, items: [{ type: "پوستر", qty: 1, unit_price: 100, row_total: 100 }], subtotal: 100, total: 100 });
    const id = first.body.data.id;
    assert.equal(first.body.data.version, 1);
    const same = await admin.post("/api/invoices").send({ ...base, id, items: [{ type: "پوستر", qty: 1, unit_price: 100, row_total: 100 }], subtotal: 100, total: 100 });
    assert.equal(same.body.data.version, 1, "no change, no new version");
    const second = await admin.post("/api/invoices").send({ ...base, id, items: [{ type: "پوستر", qty: 2, unit_price: 100, row_total: 200 }], subtotal: 200, total: 200 });
    assert.equal(second.body.data.version, 2);
    assert.equal(second.body.data.invoice_number, first.body.data.invoice_number);
    const vers = await admin.get(`/api/invoice_versions?id=${id}`);
    assert.equal(vers.body.current.no, 2);
    assert.equal(vers.body.data.length, 1);
    assert.equal(vers.body.data[0].no, 1);
    assert.equal(vers.body.data[0].data.total, 100);
    const old = await admin.get(`/api/invoice_print_data?id=${id}&version=1`);
    assert.equal(old.body.data.total, 100);
    assert.equal(old.body.viewing_version.latest, 2);
    assert.equal((await admin.get(`/api/invoice_print_data?id=${id}`)).body.data.total, 200);

    const copy = await admin.post("/api/invoices").send({ ...base, id, as_new: true, items: [{ type: "پوستر", qty: 3, unit_price: 100, row_total: 300 }], subtotal: 300, total: 300 });
    assert.notEqual(copy.body.data.id, id);
    assert.notEqual(copy.body.data.invoice_number, first.body.data.invoice_number);
    assert.equal(copy.body.data.based_on, id);
    assert.equal(state.invoices.find((i: any) => i.id === id).total, 200, "the original is untouched");

    // Clients never get earlier versions.
    await admin.post("/api/invoices").send({ action: "send_invoice", id });
    const client = await login("brand1");
    assert.equal((await client.get(`/api/invoice_print_data?id=${id}&version=1`)).body.data.total, 200);
  });

  it("stores several bank accounts and lets an invoice pick one", async () => {
    const admin = await login("admin");
    const saved = await admin.post("/api/save_studio_info").send({ bank_accounts: [
      { id: "mellat", title: "ملت", holder: "الف", card: "6104", shaba: "IR01", is_default: false },
      { id: "saman", title: "سامان", holder: "ب", card: "6219", shaba: "IR02", is_default: true },
      { id: "x<y", title: "", holder: "", card: "", shaba: "" },
    ] });
    assert.equal(saved.body.data.bank_accounts.length, 2);
    assert.equal(saved.body.data.card_number, "6219", "the default account fills the old single fields");
    const info = await admin.get("/api/get_studio_info");
    assert.deepEqual(info.body.data.bank_accounts.map((a: any) => a.id), ["mellat", "saman"]);
    const inv = await admin.post("/api/invoices").send({ action: "save", org_id: 1, items: [], total: 0, bank_account_id: "mellat" });
    assert.equal(inv.body.data.bank_account_id, "mellat");
    await admin.post("/api/invoices").send({ action: "set_bank_account", id: inv.body.data.id, bank_account_id: "saman" });
    assert.equal((await admin.get(`/api/invoice_print_data?id=${inv.body.data.id}`)).body.data.bank_account_id, "saman");
  });

  it("does not show an invoice made from an accepted quote until it is sent", async () => {
    const admin = await login("admin");
    const q = await admin.post("/api/invoices").send({ action: "save", org_id: 1, doc_type: "quote", items: [{ type: "پکیج", qty: 1, unit_price: 100, row_total: 100 }], subtotal: 100, total: 100 });
    await admin.post("/api/invoices").send({ action: "send_quote", id: q.body.data.id });
    const client = await login("brand1");
    const acc = await client.post("/api/client_quotes").send({ id: q.body.data.id, decision: "accept" });
    const invId = acc.body.invoice_id;
    assert.ok(invId);
    const list = (await client.get("/api/client_quotes")).body.data;
    assert.ok(!list.some((i: any) => i.id === invId));
    await admin.post("/api/invoices").send({ action: "send_invoice", id: invId });
    assert.ok((await client.get("/api/client_quotes")).body.data.some((i: any) => i.id === invId));
  });
});

describe("timesheet, workload and profitability", () => {
  it("logs time by hand and with a timer", async () => {
    const ali = await login("ali");
    const add = await ali.post("/api/time_entries").send({ action: "add", content_id: 1, minutes: 90, date: "1405/02/05" });
    assert.equal(add.body.data.org_id, 1);
    await ali.post("/api/timer").send({ action: "start", content_id: 1 });
    const me = state.colleagues.find((c: any) => c.id === 2)!;
    me.running_timer.started_at = new Date(Date.now() - 30 * 60000).toISOString();
    const stop = await ali.post("/api/timer").send({ action: "stop" });
    assert.equal(stop.body.data.minutes, 30);
    const list = await ali.get("/api/time_entries?content_id=1");
    assert.equal(list.body.total_minutes, 120);
  });

  it("reports profit per brand and team workload", async () => {
    const admin = await login("admin");
    await admin.post("/api/hourly_cost").send({ colleague_id: 2, hourly_cost: 200 });
    const p = await admin.get("/api/profitability?from=1405/02/01&to=1405/02/31");
    const brand1 = p.body.data.find((r: any) => r.org_id === 1);
    assert.equal(brand1.labor_cost, 300);
    const ali = await login("ali");
    assert.equal((await ali.get("/api/profitability")).status, 403);
    const w = await admin.get("/api/workload?from=1405/03/10&to=1405/03/12");
    const aliRow = w.body.data.find((r: any) => r.colleague_id === 2);
    assert.equal(aliRow.days[0].on_leave, true);
    assert.ok(aliRow.open_cards >= 1);
  });
});

describe("shoots and equipment", () => {
  it("refuses double-booked equipment and warns about crew clashes", async () => {
    const admin = await login("admin");
    const cam = await admin.post("/api/equipment").send({ action: "save", name: "Sony FX3" });
    const base = { action: "save", date: "1405/04/01", start_time: "10:00", end_time: "14:00", equipment_ids: [cam.body.data.id], crew: [{ colleague_id: 2, role: "فیلمبردار" }] };
    const s1 = await admin.post("/api/shoots").send({ ...base, title: "شوت یک" });
    assert.equal(s1.body.status, "success");
    assert.equal(lastNotification().type, "shoot_assigned");
    const clash = await admin.post("/api/shoots").send({ ...base, title: "شوت دو", start_time: "13:00", end_time: "15:00" });
    assert.equal(clash.status, 409);
    const crewOnly = await admin.post("/api/shoots").send({ ...base, title: "شوت سه", equipment_ids: [], start_time: "12:00" });
    assert.equal(crewOnly.body.status, "warning");
    const forced = await admin.post("/api/shoots").send({ ...base, title: "شوت سه", equipment_ids: [], start_time: "12:00", force: true });
    assert.equal(forced.body.status, "success");
    const later = await admin.post("/api/shoots").send({ ...base, title: "شوت عصر", start_time: "15:00", end_time: "18:00", crew: [] });
    assert.equal(later.body.status, "success");
  });
});

describe("brand kit, snippets, saved views", () => {
  it("stores a brand kit the brand can read but not change", async () => {
    const admin = await login("admin");
    const r = await admin.post("/api/brand_kit").send({ org_id: 1, kit: { colors: [{ name: "اصلی", hex: "#ff0000" }, { hex: "red;background:url(x)" }], dos: ["لحن صمیمی"], logos: [{ name: "logo", url: "javascript:alert(1)" }] } });
    assert.equal(r.body.data.colors.length, 1);
    assert.equal(r.body.data.logos.length, 0);
    const client = await login("brand1");
    const kit = await client.get("/api/brand_kit?org_id=2");
    assert.equal(kit.body.data.org_id, 1);
    assert.equal(kit.body.can_edit, false);
    assert.equal((await client.post("/api/brand_kit").send({ org_id: 1, kit: {} })).status, 403);
  });

  it("keeps snippets and per-user saved views", async () => {
    const ali = await login("ali");
    const s = await ali.post("/api/snippets").send({ action: "save", text: "#نوروز #عید", kind: "hashtag", org_id: 1 });
    assert.equal(s.body.data.kind, "hashtag");
    const v = await ali.post("/api/saved_views").send({ page: "depot", name: "ریلز هفته", filters: { org: "1" } });
    assert.equal(v.body.data.length, 1);
    const admin = await login("admin");
    assert.equal((await admin.get("/api/saved_views?page=depot")).body.data.length, 0);
  });
});

describe("external notifications, calendars and reports", () => {
  it("masks secrets and routes notifications to the right contacts", async () => {
    const admin = await login("admin");
    await admin.post("/api/integrations").send({ config: { sms: { enabled: true, api_key: "SECRET-KEY-1234" } } });
    const cfg = await admin.get("/api/integrations");
    // Not even part of a secret goes back to the page: only that it is set.
    assert.equal(cfg.body.data.sms.api_key, "");
    assert.equal(cfg.body.data.sms.api_key_set, true);
    assert.doesNotMatch(JSON.stringify(cfg.body), /1234/);
    await admin.post("/api/integrations").send({ config: { sms: { api_key: "" } } });
    // The panel password filled in by the browser is refused.
    const autofilled = await admin.post("/api/integrations").send({ config: { email: { user: "admin", pass: PASSWORD } } });
    assert.equal(autofilled.status, 400);
    // Stored encrypted, kept when the masked value comes back, and readable by the server.
    assert.match(state.integrations[0].sms.api_key, /^enc:v1:/);
    assert.doesNotMatch(JSON.stringify(state.integrations), /SECRET-KEY-1234/);
    assert.equal(decryptSecret(state.integrations[0].sms.api_key), "SECRET-KEY-1234");
    state.organizations.find((o: any) => o.id === 1)!.phone_number = "۰۹۱۲۱۲۳۴۵۶۷";
    const planned = plannedDeliveries({ role_target: "client", user_id: 1, type: "client_review" });
    assert.deepEqual(planned, [{ channel: "sms", to: "09121234567" }]);
    assert.deepEqual(plannedDeliveries({ role_target: "client", user_id: 1, type: "something_else" }), []);
    const ali = await login("ali");
    assert.equal((await ali.get("/api/integrations")).status, 403);
    updateIntegrationConfig({ sms: { enabled: false } });
  });

  it("serves a private calendar feed", async () => {
    const ali = await login("ali");
    const link = await ali.get("/api/ics_link");
    const url = new URL(link.body.url);
    const feed = await request(app).get(url.pathname);
    assert.equal(feed.status, 200);
    assert.match(feed.headers["content-type"], /text\/calendar/);
    assert.match(feed.text, /BEGIN:VEVENT/);
    assert.match(feed.text, /DTSTART;TZID=Asia\/Tehran:20260622T100000/);
    assert.equal((await request(app).get("/ics/not-a-real-token-at-all-xx.ics")).status, 404);
  });

  it("keeps calendar tokens and labour cost out of lists", async () => {
    const admin = await login("admin");
    await admin.get("/api/ics_link");
    const orgs = await admin.get("/api/get_orgs");
    assert.ok(orgs.body.data.every((o: any) => !("ics_token" in o)));
    const ali = await login("ali");
    await ali.get("/api/ics_link");
    const list = await ali.get("/api/get_colleagues");
    assert.ok(list.body.users.every((c: any) => !("hourly_cost" in c) && !("ics_token" in c) && !("saved_views" in c)));
    const full = await admin.get("/api/get_colleagues");
    assert.equal(full.body.users.find((c: any) => c.id === 2).hourly_cost, 200);
  });

  it("builds the monthly report for the brand", async () => {
    card(50).platform_metrics = { "اینستاگرام": { views: 1200, likes: 30 } };
    const client = await login("brand2");
    const r = await client.get("/api/monthly_report_data?year=1405&month=2&org_id=1");
    assert.equal(r.body.data.org.id, 2);
    assert.equal(r.body.data.delivered.length, 1);
    assert.equal(r.body.data.totals.views, 1200);
    assert.equal(r.body.data.next_month.length, 0);
  });
});

describe("settings page", () => {
  it("lists every permission as a checkbox in the role editor", async () => {
    const admin = await login("admin");
    const res = await admin.get("/settings");
    assert.equal(res.status, 200);
    for (const perm of ["depot", "approve_content", "requests", "integrations"]) {
      assert.match(res.text, new RegExp(`name="perms" value="${perm}"`), perm);
    }
    assert.match(res.text, /گردش کار تولید/);
  });

  it("always offers the seven week days as days off, Friday by default", async () => {
    const admin = await login("admin");
    const res = await admin.get("/api/manage_settings");
    const days = res.body.data.routine_holidays;
    assert.equal(days.length, 7);
    assert.equal(days[0].setting_key, "شنبه");
    assert.deepEqual(days.filter((d: any) => d.is_active === 1).map((d: any) => d.id), [5]);
    await admin.post("/api/manage_settings").send({ action: "edit", group: "routine_holidays", id: 6, key: "شنبه", is_active: 1 });
    const after = await admin.get("/api/manage_settings");
    assert.equal(after.body.data.routine_holidays.find((d: any) => d.id === 6).is_active, 1);
  });
});

describe("brand panel preview", () => {
  it("lets studio managers see a brand's panel read-only and come back", async () => {
    const admin = await login("admin");
    const start = await admin.get("/client-preview/1");
    assert.equal(start.headers.location, "/client-dashboard");
    const dash = await admin.get("/client-dashboard");
    assert.equal(dash.status, 200);
    assert.match(dash.text, /در حال مشاهده‌ی پنل «برند یک»/);
    const data = await admin.get("/api/get_client_data");
    assert.ok(data.body.pending.every((c: any) => c.org_id == 1));
    const write = await admin.post("/api/client_review").send({ content_id: 1, action: "approve" });
    assert.equal(write.status, 403);
    const exit = await admin.get("/client-preview/exit");
    assert.equal(exit.headers.location, "/client-portal");
    assert.equal((await admin.get("/depot")).status, 200);
  });

  it("is refused to staff without client permissions", async () => {
    const ali = await login("ali");
    assert.equal((await ali.get("/client-preview/1")).status, 403);
    const dash = await ali.get("/client-dashboard");
    assert.notEqual(dash.status, 200);
  });
});

describe("bulk imports", () => {
  it("skip items that already exist and can be undone from the history", async () => {
    const admin = await login("admin");
    const cols = [{ title: "مجموعه الف", org_username: "brand1" }, { title: "مجموعه ب" }];
    const first = await admin.post("/api/manage_collections").send({ action: "batch_add", cols });
    assert.equal(first.body.added, 2);
    const again = await admin.post("/api/manage_collections").send({ action: "batch_add", cols });
    assert.equal(again.body.added, 0);
    assert.equal(again.body.duplicates, 2);
    assert.equal(state.collections.filter((c: any) => c.title === "مجموعه الف").length, 1);

    const ops = await admin.get("/api/get_batch_operations");
    const op = ops.body.data.find((o: any) => o.type === "bulk_add" && o.table === "collections");
    assert.ok(op, "the import is in the activity history");
    assert.deepEqual(op.item_titles, ["مجموعه الف", "مجموعه ب"]);
    await admin.post("/api/undo_batch_operation").send({ batch_id: op.id });
    assert.equal(state.collections.some((c: any) => c.title === "مجموعه الف"), false);
    assert.ok(state.recycle_bin.some((b: any) => b.table === "collections" && b.item_title === "مجموعه الف"));
    await admin.post("/api/redo_batch_operation").send({ batch_id: op.id });
    assert.equal(state.collections.filter((c: any) => c.title === "مجموعه الف").length, 1);
  });

  it("records template, media and organisation imports too", async () => {
    const admin = await login("admin");
    await admin.post("/api/manage_content_template").send({ action: "batch_add", templates: [{ name: "قالب گروهی", items: [{ type: "پوستر", count: 2 }] }] });
    await admin.post("/api/save_media").send({ action: "batch_add", media: [{ asset_name: "لوگو گروهی", file_url: "https://example.com/l.png" }] });
    await admin.post("/api/manage_orgs").send({ action: "batch_add", orgs: [{ org_name: "برند گروهی" }] });
    const ops = (await admin.get("/api/get_batch_operations")).body.data.filter((o: any) => o.type === "bulk_add");
    for (const table of ["contentTemplates", "mediaAssets", "organizations"]) assert.ok(ops.some((o: any) => o.table === table), table);
    const media = ops.find((o: any) => o.table === "mediaAssets");
    await admin.post("/api/undo_batch_operation").send({ batch_id: media.id });
    assert.equal(state.mediaAssets.some((m: any) => m.asset_name === "لوگو گروهی"), false);
    await admin.post("/api/redo_batch_operation").send({ batch_id: media.id });
    assert.equal(state.mediaAssets.some((m: any) => m.asset_name === "لوگو گروهی"), true);
  });
});

describe("comment threads", () => {
  it("notifies the author of the comment that was answered", async () => {
    const ali = await login("ali");
    const first = await ali.post("/api/contents/1/comments").send({ text: "نظر اول" });
    const admin = await login("admin");
    await admin.post("/api/contents/1/comments").send({ text: "پاسخ", parent_id: first.body.comment.id });
    const n = lastNotification();
    assert.equal(n.user_id, 2);
    assert.equal(card(1).comments[1].parent_id, first.body.comment.id);
  });
});

describe("first-run setup checklist", () => {
  it("lists the remaining steps for admins and can be hidden", async () => {
    const admin = await login("admin");
    const res = await admin.get("/api/setup_status");
    assert.equal(res.status, 200);
    const steps = res.body.data.steps;
    assert.ok(steps.find((s: any) => s.id === "orgs").done);
    assert.ok(steps.find((s: any) => s.id === "content_types").done);
    assert.equal(steps.find((s: any) => s.id === "integrations").done, false);
    assert.equal(res.body.data.dismissed, false);
    await admin.post("/api/save_studio_info").send({ setup_dismissed: true }).expect(200);
    assert.equal((await admin.get("/api/setup_status")).body.data.dismissed, true);
    await admin.post("/api/save_studio_info").send({ setup_dismissed: false }).expect(200);
  });
  it("is not shown to staff without the settings permission", async () => {
    const ali = await login("ali");
    assert.equal((await ali.get("/api/setup_status")).status, 403);
  });
});

describe("activity log", () => {
  it("names the action in Persian and skips page assets and unknown paths", async () => {
    const admin = await login("admin");
    const before = state.audit_logs.length;
    await admin.get("/assets/js/core.js");
    await admin.get("/api/get_orgs");
    await admin.post("/api/requests").send({ action: "create", org_id: 1, title: "درخواست تست لاگ" }).expect(200);
    // The entry is written under the storage lock right after the response.
    await new Promise((r) => setTimeout(r, 150));
    const added = state.audit_logs.slice(before);
    assert.equal(added.length, 1, JSON.stringify(added));
    assert.doesNotMatch(JSON.stringify(added[0]), /\/api\/requests/);
  });
});

describe("Excel imports follow their guides", () => {
  it("contents: exact status names, collection, platforms and exact colleague names", async () => {
    state.settings.platform = [{ id: 9, setting_key: "Instagram", is_active: 1 }];
    const admin = await login("admin");
    const res = await admin.post("/api/bulk_import_contents").send({
      items: [
        { title: "ایمپورت ۱", org_name: "برند یک", collection: "کمپین تست", publish_platforms: ["instagram"], status: "ارزیابی کارفرما", assigned_colleagues: ["علی"], publish_date: "۱۴۰۵/۲/۵" },
        { title: "ایمپورت ۲", status: "در صف انتظار" },
        { title: "ایمپورت ۳", status: "تایید کارفرما" },
      ],
    });
    assert.equal(res.body.status, "success", JSON.stringify(res.body));
    const [c1, c2, c3] = ["ایمپورت ۱", "ایمپورت ۲", "ایمپورت ۳"].map((t) => state.contents.find((c: any) => c.title === t)!);
    assert.equal(c1.status, "client_review");
    assert.equal(c2.status, "todo");
    assert.equal(c3.status, "approved_by_client");
    assert.deepEqual(c1.publish_platforms, ["Instagram"]);
    assert.deepEqual(c1.assigned_colleagues, ["علی"]);
    assert.equal(c1.publish_date, "1405/02/05");
    const col = state.collections.find((c: any) => c.id === c1.collection_id);
    assert.equal(col?.title, "کمپین تست");
    assert.equal(col?.org_id, 1);
  });

  it("collections: brand by name and parent by title, even when the parent comes later", async () => {
    const admin = await login("admin");
    const res = await admin.post("/api/manage_collections").send({
      action: "batch_add",
      cols: [
        { title: "زیر پوشه", org: "برند دو", parent: "پوشه اصلی" },
        { title: "پوشه اصلی", org: "brand2" },
        { title: "بی‌برند", org: "ناموجود" },
      ],
    });
    assert.equal(res.body.status, "success");
    assert.match(res.body.message, /پیدا نشد/);
    const child = state.collections.find((c: any) => c.title === "زیر پوشه")!;
    const parent = state.collections.find((c: any) => c.title === "پوشه اصلی")!;
    assert.equal(child.org_id, 2);
    assert.equal(parent.org_id, 2);
    assert.equal(child.parent_id, parent.id);
    assert.equal(state.collections.find((c: any) => c.title === "بی‌برند")!.org_id, null);
  });

  it("smart events: header rows with Persian digits, no duplicates, unknown brands are not created", async () => {
    const admin = await login("admin");
    const orgCount = state.organizations.length;
    const rows = [
      { title: "روز تست", calendar: "شمسی", day: "۱", month: "۶", holiday: false },
      { title: "سالگرد برند", calendar: "میلادی", day: 15, month: 8, org: "برند یک", holiday: true },
      { title: "مناسبت برند ناموجود", calendar: "قمری", day: 2, month: 3, org: "برندی که نیست" },
      { title: "بد", calendar: "شمسی", day: 40, month: 1 },
    ];
    const first = await admin.post("/api/upload_smart_events").send({ rows });
    assert.equal(first.body.status, "success", JSON.stringify(first.body));
    assert.equal(first.body.added, 3);
    assert.equal(state.organizations.length, orgCount);
    const ev = state.smartEventsBank.find((e: any) => e.title === "سالگرد برند")!;
    assert.equal(ev.org_id, 1);
    assert.equal(ev.calendar_type, "miladi");
    assert.equal(ev.is_holiday, 1);
    assert.equal(state.smartEventsBank.find((e: any) => e.title === "مناسبت برند ناموجود")!.org_id, null);
    const again = await admin.post("/api/upload_smart_events").send({ rows });
    assert.equal(again.body.added, 0);
    assert.match(again.body.message, /تکراری/);
  });

  it("media: brand by name", async () => {
    const admin = await login("admin");
    await admin.post("/api/save_media").send({ action: "batch_add", media: [{ asset_name: "لوگوی تست", asset_type: "تصویر / لوگو 🖼️", file_url: "https://example.com/l.png", org: "برند یک" }] }).expect(200);
    assert.equal(state.mediaAssets.find((m: any) => m.asset_name === "لوگوی تست")!.org_id, 1);
  });
});

describe("collections as folders", () => {
  it("deleting a folder takes its sub-folders and content to the recycle bin, and restore brings all back", async () => {
    const admin = await login("admin");
    const mk = async (title: string, parent_id?: number) =>
      (await admin.post("/api/manage_collections").send({ action: "add", title, org_id: 1, parent_id: parent_id ?? "" })).body.data.id as number;
    const a = await mk("پوشه الف");
    const b = await mk("پوشه ب", a);
    const c = await mk("پوشه ج", b);
    state.contents.push({ id: 9001, title: "در ب", org_id: 1, collection_id: b, status: "raw" }, { id: 9002, title: "در ج", org_id: 1, collection_id: c, status: "raw" }, { id: 9003, title: "در الف", org_id: 1, collection_id: a, status: "raw" });
    // A folder cannot move into its own sub-folder.
    const loop = await admin.post("/api/manage_collections").send({ action: "edit", id: a, parent_id: c });
    assert.equal(loop.status, 400);
    const del = await admin.post("/api/manage_collections").send({ action: "delete", id: b });
    assert.equal(del.body.status, "success");
    assert.equal(del.body.removed_collections, 1);
    assert.equal(del.body.removed_contents, 2);
    assert.ok(!state.collections.some((x: any) => x.id === b || x.id === c));
    assert.ok(!state.contents.some((x: any) => x.id === 9001 || x.id === 9002));
    assert.ok(state.contents.some((x: any) => x.id === 9003), "content of the parent folder stays");
    const restore = await admin.post("/api/recycle_bin").send({ action: "restore", bin_id: del.body.bin_id });
    assert.equal(restore.body.status, "success", JSON.stringify(restore.body));
    assert.equal(state.collections.find((x: any) => x.id === c)?.parent_id, b);
    assert.equal(state.collections.find((x: any) => x.id === b)?.parent_id, a);
    assert.ok(state.contents.some((x: any) => x.id === 9001) && state.contents.some((x: any) => x.id === 9002));
  });
  it("a sub-folder needs an existing parent", async () => {
    const admin = await login("admin");
    const res = await admin.post("/api/manage_collections").send({ action: "add", title: "یتیم", parent_id: 999999 });
    assert.equal(res.status, 400);
  });
});

describe("security hardening", () => {
  it("encrypts social tokens and never returns them", async () => {
    const admin = await login("admin");
    await admin.post("/api/save_token").send({ org_id: 1, platform_name: "instagram", account_username: "brand", access_token: "IGQVJ-very-secret-token-9876" }).expect(200);
    const t = state.tokens[state.tokens.length - 1];
    assert.match(t.access_token, /^enc:v1:/);
    assert.equal(decryptSecret(t.access_token), "IGQVJ-very-secret-token-9876");
    const list = await admin.get("/api/get_tokens");
    assert.doesNotMatch(JSON.stringify(list.body), /very-secret|enc:v1/);
    assert.match(JSON.stringify(list.body), /IGQV••••9876/);
  });

  it("an unreadable stored secret reads as empty instead of breaking", () => {
    assert.equal(decryptSecret("enc:v1:AAAAinvalid"), "");
    assert.equal(decryptSecret(encryptSecret("abc")), "abc");
    assert.equal(decryptSecret("plain-old-value"), "plain-old-value");
  });

  it("refuses short, simple or username-equal passwords for new and changed accounts", async () => {
    const admin = await login("admin");
    for (const [password, why] of [["Ab12345", /۸ کاراکتر/], ["12345678", /ساده/], ["aaaaaaaaaa", /ساده/], ["newperson1", /نام کاربری/]]) {
      const r = await admin.post("/api/save_user").send({ username: "newperson1", password, full_name: "تست", role_id: 3 });
      assert.equal(r.status, 400, String(password));
      assert.match(r.body.message, why as RegExp);
    }
    const ok = await admin.post("/api/save_user").send({ username: "newperson1", password: "Studio-Pass-2026", full_name: "تست", role_id: 3 });
    assert.equal(ok.body.status, "success", JSON.stringify(ok.body));
    const org = await admin.post("/api/manage_orgs").send({ action: "add", org_name: "برند رمز کوتاه", username: "shortpw", password: "abc123" });
    assert.equal(org.status, 400);
  });

  it("locks unknown devices after 5 wrong passwords, but the owner's own devices keep working", async () => {
    resetLoginLockouts();
    // Ali logged in from his laptop before: that browser is a trusted device for "ali".
    const laptop = request.agent(app);
    assert.equal((await laptop.post("/api/login").set("X-Forwarded-For", "10.30.0.1").send({ username: "ali", password: PASSWORD })).status, 200);
    // Someone else, knowing only the username, tries 5 wrong passwords from several addresses.
    let last: any;
    for (let i = 0; i < 5; i++) {
      last = await request(app).post("/api/login").set("X-Forwarded-For", `10.20.0.${i}`).send({ username: "ali", password: "wrong-pass-" + i });
    }
    assert.equal(last.status, 429);
    assert.match(last.body.message, /بسته شده/);
    // Unknown devices stay locked even with the right password...
    assert.equal((await request(app).post("/api/login").set("X-Forwarded-For", "10.20.1.1").send({ username: "ali", password: PASSWORD })).status, 429);
    // ...but Ali's laptop still gets in.
    assert.equal((await laptop.post("/api/login").set("X-Forwarded-For", "10.30.0.1").send({ username: "ali", password: PASSWORD })).status, 200);
    // A forged or edited device cookie is ignored.
    const forged = await request(app).post("/api/login").set("X-Forwarded-For", "10.20.2.1").set("Cookie", "asva_td=eyJkIjoieCIsInUiOlsiYWxpIl19.fake").send({ username: "ali", password: PASSWORD });
    assert.equal(forged.status, 429);
    // Admins and Ali himself are told.
    assert.ok(state.notifications.some((n: any) => n.title === "قفل موقت حساب کاربری" && n.role_target === "admin"));
    assert.ok(state.notifications.some((n: any) => n.type === "security" && n.role_target === "colleague" && n.user_id === 2));
    // A trusted device that keeps getting the password wrong is limited on its own.
    for (let i = 0; i < 5; i++) last = await laptop.post("/api/login").set("X-Forwarded-For", "10.30.0.1").send({ username: "ali", password: "typo-" + i });
    assert.equal(last.status, 429);
    // An unknown username behaves the same, so the lock does not reveal which names exist.
    for (let i = 0; i < 5; i++) last = await request(app).post("/api/login").set("X-Forwarded-For", `10.21.0.${i}`).send({ username: "ghost-user", password: "wrong-pass" });
    assert.equal(last.status, 429);
  });

  it("typos by others on a shared office IP do not block a colleague's trusted browser", async () => {
    resetLoginLockouts();
    const office = "10.50.0.1";
    const laptop = request.agent(app);
    assert.equal((await laptop.post("/api/login").set("X-Forwarded-For", office).send({ username: "artdir", password: PASSWORD })).status, 200);
    let last: any;
    for (let i = 0; i < 12; i++) last = await request(app).post("/api/login").set("X-Forwarded-For", office).send({ username: "someone" + (i % 3), password: "typo-" + i });
    assert.equal(last.status, 429, "the office IP is limited for unknown browsers");
    assert.equal((await laptop.post("/api/login").set("X-Forwarded-For", office).send({ username: "artdir", password: PASSWORD })).status, 200);
  });

  it("lets user managers see and lift login locks, nobody else", async () => {
    resetLoginLockouts();
    for (let i = 0; i < 5; i++) await request(app).post("/api/login").set("X-Forwarded-For", `10.40.0.${i}`).send({ username: "ali", password: "wrong-" + i });
    const admin = await login("admin");
    const locks = await admin.get("/api/login_locks");
    assert.deepEqual(locks.body.data.map((x: any) => [x.username, x.kind]), [["ali", "colleague"]]);
    const artdir = await login("artdir");
    assert.equal((await artdir.post("/api/unlock_login").send({ username: "ali" })).status, 403);
    assert.equal((await admin.post("/api/unlock_login").send({ username: "ali" })).status, 200);
    assert.equal((await admin.get("/api/login_locks")).body.data.length, 0);
    assert.equal((await request(app).post("/api/login").set("X-Forwarded-For", "10.40.1.1").send({ username: "ali", password: PASSWORD })).status, 200);
  });

  it("makes backups that only admins can list and download", async () => {
    const admin = await login("admin");
    const made = await admin.post("/api/backups").send({});
    assert.equal(made.body.status, "success", JSON.stringify(made.body));
    const list = await admin.get("/api/backups");
    assert.ok(list.body.data.some((b: any) => b.name === made.body.data.name));
    const dl = await admin.get("/api/backups/download?name=" + made.body.data.name).buffer(true).parse((res, cb) => { const chunks: Buffer[] = []; res.on("data", (c: Buffer) => chunks.push(c)); res.on("end", () => cb(null, Buffer.concat(chunks))); });
    assert.equal(dl.status, 200);
    const zlib = await import("zlib");
    const parsed = JSON.parse(zlib.gunzipSync(dl.body).toString("utf8"));
    assert.equal(parsed.format, "asva-studio-backup");
    assert.ok(parsed.data.contents.length > 0);
    assert.doesNotMatch(JSON.stringify(parsed), /IGQVJ-very-secret/, "credentials stay encrypted inside backups");
    assert.equal((await admin.get("/api/backups/download?name=../db.json")).status, 404);
    const ali = await login("ali");
    assert.equal((await ali.get("/api/backups")).status, 403);
    assert.equal((await ali.post("/api/backups").send({})).status, 403);
  });
});

describe("passwords and keyboard layouts", () => {
  it("treats Persian and Latin digits in a password as the same", async () => {
    resetLoginLockouts();
    const admin = await login("admin");
    const made = await admin.post("/api/save_user").send({ username: "layout1", password: "Asva-۱۴۰۵-pass", full_name: "تست", role_id: 3 });
    assert.equal(made.body.status, "success", JSON.stringify(made.body));
    for (const pw of ["Asva-1405-pass", "Asva-۱۴۰۵-pass", "  Asva-1405-pass  "]) {
      const r = await request(app).post("/api/login").set("X-Forwarded-For", "10.60.0.1").send({ username: "layout1", password: pw });
      assert.equal(r.status, 200, pw);
    }
  });

  it("still accepts a password saved with Persian digits by an older version, and upgrades it", async () => {
    resetLoginLockouts();
    const bcrypt = (await import("bcryptjs")).default;
    state.colleagues.push({ id: 77, username: "legacy1", passwordHash: bcrypt.hashSync("Studio۱۲۳۴", 4), full_name: "قدیمی", role_id: 3, is_active: 1 });
    const r = await request(app).post("/api/login").set("X-Forwarded-For", "10.61.0.1").send({ username: "legacy1", password: "Studio1234" });
    assert.equal(r.status, 200);
    const acc = state.colleagues.find((c: any) => c.id === 77);
    assert.ok(bcrypt.compareSync("Studio1234", acc.passwordHash), "stored again in the normalized form");
  });

  it("changing your own password keeps you signed in", async () => {
    resetLoginLockouts();
    const admin = await login("admin");
    const r = await admin.post("/api/manage_users").send({ action: "edit", id: 1, password: "Fresh-Admin-77", current_password: PASSWORD });
    assert.equal(r.body.status, "success", JSON.stringify(r.body));
    assert.equal((await admin.get("/api/get_colleagues")).status, 200, "same browser stays signed in");
    assert.equal((await request(app).post("/api/login").set("X-Forwarded-For", "10.62.0.1").send({ username: "admin", password: "Fresh-Admin-77" })).status, 200);
    const bcrypt = (await import("bcryptjs")).default;
    state.colleagues.find((c: any) => c.id === 1).passwordHash = bcrypt.hashSync(PASSWORD, 4);
  });
});

describe("password repeat field", () => {
  it("refuses a new password when its repeat does not match", async () => {
    const admin = await login("admin");
    const bad = await admin.post("/api/save_user").send({ username: "twice1", password: "Twice-Pass-11", password_confirm: "Twice-Pass-12", full_name: "تست", role_id: 3 });
    assert.equal(bad.status, 400);
    assert.match(bad.body.message, /تکرار/);
    const good = await admin.post("/api/save_user").send({ username: "twice1", password: "Twice-Pass-۱۱", password_confirm: "Twice-Pass-11", full_name: "تست", role_id: 3 });
    assert.equal(good.body.status, "success", JSON.stringify(good.body));
    const orgBad = await admin.post("/api/manage_orgs").send({ action: "add", org_name: "برند تکرار", username: "twiceorg", password: "Brand-Pass-77", password_confirm: "Brand-Pass-78" });
    assert.equal(orgBad.status, 400);
  });
});

describe("creating a complete card in one step", () => {
  it("stores collection, platforms, status, date, caption and links on create", async () => {
    const admin = await login("admin");
    const r = await admin.post("/api/add_content").send({
      title: "کارت کامل", org_id: 1, type: "پوستر", status: "todo", publish_date: "۱۴۰۵/۹/۳", publish_time: "18:30",
      publish_platforms: ["Instagram"], caption: "متن کپشن", video_link: "https://example.com/v.mp4", cover_link: "https://example.com/c.jpg",
      collection_id: "کمپین پاییز",
    });
    assert.equal(r.body.status, "success", JSON.stringify(r.body));
    const c = state.contents.find((x: any) => x.id === r.body.data.id);
    assert.equal(c.status, "todo");
    assert.equal(c.publish_date, "1405/09/03");
    assert.equal(c.publish_time, "18:30");
    assert.deepEqual(c.publish_platforms, ["Instagram"]);
    assert.equal(c.caption, "متن کپشن");
    assert.equal(c.video_link, "https://example.com/v.mp4");
    const col = state.collections.find((x: any) => x.id === c.collection_id);
    assert.equal(col.title, "کمپین پاییز");
    assert.equal(col.org_id, 1);
    // An existing collection by id; an unknown status falls back to «ورودی خام».
    const r2 = await admin.post("/api/add_content").send({ title: "کارت دوم", org_id: 1, collection_id: col.id, status: "nonsense" });
    const c2 = state.contents.find((x: any) => x.id === r2.body.data.id);
    assert.equal(c2.collection_id, col.id);
    assert.equal(c2.status, "raw");
  });

  it("does not let a new card skip internal approval by being created in client review", async () => {
    state.settings.workflow = { ...(state.settings.workflow || {}), internal_approval_required: true };
    const art = await login("ali");
    const r = await art.post("/api/add_content").send({ title: "مستقیم برای کارفرما", org_id: 1, status: "client_review" });
    assert.ok(r.status === 400 || r.status === 403, String(r.status));
    state.settings.workflow.internal_approval_required = false;
  });
});

describe("quick fill", () => {
  it("queues incomplete cards (own work first) with only their empty parts, and fills them", async () => {
    state.contents.push(
      { id: 901, title: "کارت خام بی‌نوع", org_id: 1, status: "raw" },
      { id: 902, title: "کارت در تولید", org_id: 1, status: "in_progress", content_type: "ریلز", project_manager: "مدیر", stages: ["سناریو", "تدوین"], publish_date: "1405/09/01" },
      { id: 903, title: "کارت منتشرشده", org_id: 2, status: "published", content_type: "پوستر", collection_id: null, caption: "متن", publish_platforms: ["اینستاگرام"] },
    );
    const admin = await login("admin");
    // Published cards come only when asked for (?published=1).
    const q = await admin.get("/api/quick_fill?published=1");
    assert.equal(q.body.status, "success");
    const byId = (id: number) => q.body.items.find((x: any) => x.id === id);
    // A raw card is not asked for a video link; a published one is.
    assert.deepEqual(byId(901).missing, ["content_type", "collection"]);
    assert.ok(!byId(901).missing.includes("media"));
    assert.ok(byId(903).missing.includes("media"));
    assert.ok(byId(902).missing.includes("team") && byId(902).missing.includes("stage_owners") && byId(902).missing.includes("publish_date"));
    // Own cards (admin manages 902) come before the others.
    const firstOther = q.body.items.findIndex((x: any) => !x.mine);
    const lastMine = q.body.items.map((x: any) => x.mine).lastIndexOf(true);
    assert.ok(lastMine < firstOther || firstOther === -1);
    assert.equal(byId(902).manager.name, "مدیر");

    // Only empty fields are written; a filled field is left alone.
    const save = await admin.post("/api/quick_fill_save").send({ id: 901, values: { content_type: "پوستر", collection: "کمپین زمستان", caption: "نباید نوشته شود" } });
    assert.equal(save.body.status, "success");
    const c901 = card(901);
    assert.equal(c901.content_type, "پوستر");
    assert.ok(c901.collection_id);
    assert.equal(c901.caption, undefined);
    assert.equal(save.body.completed, 1);
    assert.equal(state.batch_operations[0].title, "تکمیل سریع");

    // Same value for several cards at once; stage owners and time.
    await admin.post("/api/quick_fill_save").send({ id: 902, values: { team: ["علی"], stage_owners: { "سناریو": 2, "تدوین": 2 }, publish_time: "18:30" } });
    assert.deepEqual(card(902).assigned_colleagues, ["علی"]);
    assert.equal(card(902).stage_plan["تدوین"].owner_id, 2);
    assert.equal(card(902).publish_time, "18:30");

    // "Later" hides a card until tomorrow, for this user only.
    await admin.post("/api/quick_fill_snooze").send({ id: 903 });
    assert.ok(!(await admin.get("/api/quick_fill?published=1")).body.items.some((x: any) => x.id === 903));
    const ali = await login("ali");
    assert.ok((await ali.get("/api/quick_fill?published=1")).body.items.some((x: any) => x.id === 903));
  });

  it("follows the rules from settings and keeps managers' fields from other colleagues", async () => {
    const admin = await login("admin");
    await admin.post("/api/quick_fill_rules").send({ rules: { collection: "off", media: "raw" } });
    const rules = await admin.get("/api/quick_fill_rules");
    assert.equal(rules.body.data.collection, "off");
    assert.equal(rules.body.data.media, "raw");
    state.contents.push({ id: 904, title: "کارت نویسنده", org_id: 1, status: "raw", assigned_colleagues: ["نویسنده"] });
    state.roles.push({ id: 9, name: "نویسنده", permissions: ["timesheet"] });
    state.colleagues.push({ id: 9, username: "writer", passwordHash: state.colleagues[0].passwordHash, full_name: "نویسنده", role_id: 9, is_active: 1 });
    const writer = await login("writer");
    const q = await writer.get("/api/quick_fill");
    const it = q.body.items.find((x: any) => x.id === 904);
    assert.ok(it, "assigned card is in the writer's queue");
    assert.ok(!q.body.items.some((x: any) => x.id === 901), "cards of others are not");
    assert.ok(!it.missing.includes("project_manager") && !it.missing.includes("collection"));
    assert.ok(it.missing.includes("media"));
    assert.equal((await writer.post("/api/quick_fill_rules").send({ rules: {} })).status, 403);
    await admin.post("/api/quick_fill_rules").send({ rules: {} });
    const client = await login("brand1");
    assert.equal((await client.get("/api/quick_fill")).status, 403);
  });

  it("continues after the cards already seen; seen ones come back oldest first", async () => {
    const admin = await login("admin");
    const ali = await login("ali");
    const ids = async (agent: any) => (await agent.get("/api/quick_fill")).body.items.map((x: any) => x.id);
    const start = await ids(admin);
    assert.ok(start.length >= 3);
    const [a, b] = start;
    await admin.post("/api/quick_fill_seen").send({ id: a });
    await admin.post("/api/quick_fill_seen").send({ id: b });
    const next = await ids(admin);
    // The unseen cards keep their order and come first; then a (seen earlier), then b.
    assert.deepEqual(next.slice(0, start.length - 2), start.slice(2));
    assert.deepEqual(next.slice(-2), [a, b]);
    const items = (await admin.get("/api/quick_fill")).body.items;
    assert.equal(items.find((x: any) => x.id === a).seen, true);
    assert.equal(items[0].seen, false);
    // Per person: another colleague's queue is unaffected.
    const aliIds = await ids(ali);
    if (aliIds.includes(a)) assert.equal((await ali.get("/api/quick_fill")).body.items.find((x: any) => x.id === a).seen, false);
    assert.equal((await admin.post("/api/quick_fill_seen").send({ id: 999999 })).status, 404);
  });
});

describe("renaming a stage in settings", () => {
  it("renames it on every card and wherever else it is stored", async () => {
    const admin = await login("admin");
    state.settings.stages = state.settings.stages || [];
    state.settings.stages.push({ id: 7701, setting_key: "مونتاژ", is_active: 1 });
    state.contents.push({ id: 7702, title: "کارت مونتاژ", org_id: 1, status: "in_progress", stages: ["سناریو", "مونتاژ "], completed_stages: ["مونتاژ"], stage_plan: { "مونتاژ": { owner_id: 2, due_date: "1405/09/01" } } });
    state.contents.push({ id: 7703, title: "کارت دیگر", org_id: 1, status: "todo", stages: ["سناریو"] });
    state.time_entries.push({ id: 7704, colleague_id: 2, content_id: 7702, stage: "مونتاژ", minutes: 30, date: "1405/08/01" });
    state.collections.push({ id: 7705, title: "مجموعه مونتاژ", org_id: 1, defaults: { stages: ["مونتاژ"], stage_owners: { "مونتاژ": 2 } } });
    state.batch_operations.unshift({ id: "b7706", type: "batch_edit", previous_states: [{ id: 7702, stages: ["مونتاژ"] }] });
    const res = await admin.post("/api/manage_settings").send({ action: "edit", group: "stages", id: 7701, key: "تدوین نهایی" });
    assert.equal(res.body.status, "success");
    assert.equal(res.body.renamed_cards, 1);
    const c = card(7702);
    assert.deepEqual(c.stages, ["سناریو", "تدوین نهایی"]);
    assert.deepEqual(c.completed_stages, ["تدوین نهایی"]);
    assert.deepEqual(c.stage_plan, { "تدوین نهایی": { owner_id: 2, due_date: "1405/09/01" } });
    assert.deepEqual(card(7703).stages, ["سناریو"]);
    assert.equal(state.time_entries.find((e: any) => e.id === 7704).stage, "تدوین نهایی");
    const col = state.collections.find((x: any) => x.id === 7705);
    assert.deepEqual(col.defaults, { stages: ["تدوین نهایی"], stage_owners: { "تدوین نهایی": 2 } });
    assert.deepEqual(state.batch_operations.find((o: any) => o.id === "b7706").previous_states[0].stages, ["تدوین نهایی"]);
    // Other setting groups are not touched by this.
    const other = await admin.post("/api/manage_settings").send({ action: "edit", group: "stages", id: 7701, key: "تدوین نهایی" });
    assert.equal(other.body.renamed_cards, 0);
  });
});

describe("collection defaults", () => {
  it("stores cleaned defaults, inherits them in sub-collections and hides them from clients", async () => {
    const admin = await login("admin");
    const add = await admin.post("/api/manage_collections").send({
      action: "add", title: "سری پیش‌فرض", org_id: 1,
      defaults: { content_type: "ریلز", project_manager: "سارا", team: ["سارا", "علی", ""], stages: ["سناریو"], stage_owners: { "سناریو": 2, "تدوین": 1 }, platforms: ["اینستاگرام"], publish_time: "18:00", junk: "x" },
    });
    assert.equal(add.body.status, "success");
    const parent = state.collections.find((c: any) => c.id === add.body.data.id);
    // The manager is not in the default team; the system account is never a default owner.
    assert.deepEqual(parent.defaults, { content_type: "ریلز", project_manager: "سارا", team: ["علی"], stages: ["سناریو"], platforms: ["اینستاگرام"], publish_time: "18:00", stage_owners: { "سناریو": 2 } });
    const child = await admin.post("/api/manage_collections").send({ action: "add", title: "فصل دوم", org_id: 1, parent_id: parent.id, defaults: { content_type: "پوستر" } });
    const list = (await admin.get("/api/get_collections")).body.data;
    const eff = list.find((c: any) => c.id === child.body.data.id).effective_defaults;
    assert.equal(eff.content_type, "پوستر");
    assert.equal(eff.project_manager, "سارا");
    assert.equal(eff._from.project_manager, "سری پیش‌فرض");
    // Clearing every field removes the defaults.
    await admin.post("/api/manage_collections").send({ action: "edit", id: child.body.data.id, defaults: { content_type: "" } });
    assert.equal(state.collections.find((c: any) => c.id === child.body.data.id).defaults, undefined);
    const client = await login("brand1");
    const seen = (await client.get("/api/get_collections")).body.data;
    assert.ok(seen.every((c: any) => c.defaults === undefined && c.effective_defaults === undefined));
  });
});

describe("project manager and team", () => {
  it("leaves the main admin out of people lists and never lists the manager as a team member", async () => {
    const admin = await login("admin");
    // Another person with the admin role is a real colleague and is offered.
    state.colleagues.push({ id: 32, username: "boss", passwordHash: state.colleagues[0].passwordHash, full_name: "مدیر استودیو", role_id: 1, is_active: 1 });
    const list = await admin.get("/api/get_colleagues");
    assert.ok(!list.body.users.some((c: any) => c.id === 1), "the system account is not offered");
    assert.ok(list.body.users.some((c: any) => c.id === 32), "other admins are offered");
    state.colleagues.push({ id: 31, username: "sara", passwordHash: state.colleagues[0].passwordHash, full_name: "سارا", role_id: 3, is_active: 1 });
    state.contents.push({ id: 931, title: "کارت تیم", org_id: 1, status: "todo", project_manager: "علی", assigned_colleagues: ["سارا"] });
    // The new manager leaves the team; the old one is free to be picked again.
    await admin.post("/api/update_content_details").send({ id: 931, project_manager: "سارا", assigned_colleagues: ["سارا", "علی"] });
    assert.equal(card(931).project_manager, "سارا");
    assert.deepEqual(card(931).assigned_colleagues, ["علی"]);
    // Same rule for a new card and for a batch change of manager.
    const created = await admin.post("/api/add_content").send({ title: "کارت تازه", org_id: 1, project_manager: "علی", assigned_colleagues: ["علی ", "سارا"] });
    assert.deepEqual(created.body.data.assigned_colleagues, ["سارا"]);
    await admin.post("/api/batch_edit_contents").send({ ids: [931], action: "manager", project_manager: "علی" });
    assert.deepEqual(card(931).assigned_colleagues, []);
  });
  it("adds a stage owner to the card's team", async () => {
    const admin = await login("admin");
    state.contents.push({ id: 932, title: "کارت مراحل", org_id: 1, status: "todo", project_manager: "سارا", assigned_colleagues: [], stages: ["سناریو", "تدوین", "تصویربرداری"] });
    const res = await admin.post("/api/update_stage_plan").send({
      id: 932,
      plan: { "سناریو": { owner_id: 1 }, "تدوین": { owner_id: 2 }, "تصویربرداری": { owner_id: 31 } },
    });
    assert.equal(res.body.status, "success");
    const owner2 = state.colleagues.find((c: any) => c.id === 2).full_name;
    // The system account and the project manager stay out; the other owner joins once.
    assert.deepEqual(card(932).assigned_colleagues, [owner2]);
    assert.deepEqual(res.body.assigned_colleagues, [owner2]);
    await admin.post("/api/update_stage_plan").send({ id: 932, plan: { "تدوین": { owner_id: 2 } } });
    assert.deepEqual(card(932).assigned_colleagues, [owner2]);
  });
});

describe("field-test fixes", () => {
  it("keeps stored names and choices trimmed and dates in one format", async () => {
    const { tidyAll } = await import("../src/utils/tidy.js");
    state.contents.push({ id: 9501, title: " موناکو ", org_id: 1, status: "todo", content_type: "ریلز ", project_manager: " علی", assigned_colleagues: ["سارا ", "سارا"], publish_date: "۱۴۰۵/۹/۳", publish_time: "9:05", components_count: { "ریلز ": 1, "استوری": 2 } });
    assert.equal(tidyAll(), true);
    const c = card(9501);
    assert.equal(c.content_type, "ریلز");
    assert.equal(c.title, "موناکو");
    assert.equal(c.project_manager, "علی");
    assert.deepEqual(c.assigned_colleagues, ["سارا"]);
    assert.equal(c.publish_date, "1405/09/03");
    assert.equal(c.publish_time, "09:05");
    assert.deepEqual(c.components_count, { "ریلز": 1, "استوری": 2 });
    assert.equal(tidyAll(), false);
  });

  it("rejects an impossible date instead of clearing the stored one", async () => {
    const admin = await login("admin");
    state.contents.push({ id: 9502, title: "تاریخ", org_id: 1, status: "todo", publish_date: "1405/09/03" });
    const bad = await admin.post("/api/update_content_details").send({ id: 9502, publish_date: "1405/13/40" });
    assert.equal(bad.status, 400);
    assert.equal(card(9502).publish_date, "1405/09/03");
    const typed = await admin.post("/api/update_content_details").send({ id: 9502, publish_date: "۱۴۰۵-۱۰-۱" });
    assert.equal(typed.body.status, "success");
    assert.equal(card(9502).publish_date, "1405/10/01");
    // Fields that were not sent stay as they were.
    await admin.post("/api/update_content_details").send({ id: 9502, title: "تاریخ ۲" });
    assert.equal(card(9502).publish_date, "1405/10/01");
    assert.equal((await admin.post("/api/add_content").send({ title: "بد", publish_date: "فردا" })).status, 400);
  });

  it("ticks every stage at once, offers publishing, and a published card has all stages done", async () => {
    const admin = await login("admin");
    state.contents.push({ id: 9503, title: "مراحل", org_id: 1, status: "in_progress", stages: ["نگارش", "تدوین", "انتشار"], completed_stages: [] });
    const one = await admin.post("/api/toggle_stage").send({ id: 9503, stage: "نگارش", isChecked: true });
    assert.equal(one.body.suggest_publish, false);
    const pub = await admin.post("/api/toggle_stage").send({ id: 9503, stage: "انتشار", isChecked: true });
    assert.equal(pub.body.suggest_publish, true);
    const all = await admin.post("/api/toggle_stage").send({ id: 9503, all: true });
    assert.deepEqual(all.body.completed_stages.sort(), ["انتشار", "تدوین", "نگارش"].sort());
    assert.equal((await admin.post("/api/toggle_stage").send({ id: 9503, stage: "ناموجود", isChecked: true })).status, 400);
    state.contents.push({ id: 9504, title: "منتشرشده", org_id: 1, status: "todo", stages: ["نگارش", "تدوین"], completed_stages: [] });
    await admin.post("/api/add_content").send({ action: "update_status", id: 9504, status: "published" });
    assert.deepEqual(card(9504).completed_stages, ["نگارش", "تدوین"]);
  });
});

describe("field-test fixes, part 2", () => {
  it("lists stage names missing from the list and merges one into a listed stage", async () => {
    const admin = await login("admin");
    state.settings.stages = state.settings.stages || [];
    if (!state.settings.stages.some((s: any) => s.setting_key === "کاور")) state.settings.stages.push({ id: 9601, setting_key: "کاور", is_active: 1 });
    state.contents.push({ id: 9602, title: "کاور قدیمی", org_id: 1, status: "todo", stages: ["طراحی کاور"], completed_stages: ["طراحی کاور"], stage_plan: { "طراحی کاور": { owner_id: 2 } } });
    const list = await admin.get("/api/unlisted_stages");
    assert.ok(list.body.data.some((r: any) => r.name === "طراحی کاور" && r.cards >= 1));
    assert.equal((await admin.post("/api/merge_stage").send({ from: "طراحی کاور", to: "ناموجود" })).status, 400);
    const merged = await admin.post("/api/merge_stage").send({ from: "طراحی کاور", to: "کاور" });
    assert.equal(merged.body.status, "success");
    assert.deepEqual(card(9602).stages, ["کاور"]);
    assert.deepEqual(card(9602).completed_stages, ["کاور"]);
    assert.equal(card(9602).stage_plan["کاور"].owner_id, 2);
    assert.ok(!(await admin.get("/api/unlisted_stages")).body.data.some((r: any) => r.name === "طراحی کاور"));
  });

  it("quick fill leaves published cards out unless asked, and never calls them overdue", async () => {
    const admin = await login("admin");
    state.contents.push({ id: 9603, title: "منتشرشده بی‌مدیر", org_id: 1, status: "published", content_type: "پوستر", publish_date: "1400/01/03" });
    const normal = await admin.get("/api/quick_fill");
    assert.ok(!normal.body.items.some((x: any) => x.id === 9603));
    assert.ok(normal.body.published_hidden >= 1);
    const withPub = await admin.get("/api/quick_fill?published=1");
    const it = withPub.body.items.find((x: any) => x.id === 9603);
    assert.ok(it);
    assert.equal(it.overdue, false);
  });
});

describe("field-test fixes, part 3", () => {
  it("gives stages default due dates counted back from the publish date, keeping manual ones", async () => {
    const { applyDefaultStageDues } = await import("../src/utils/tidy.js");
    const c: any = { id: 9701, status: "in_progress", content_type: "ریلز", publish_date: "1499/01/10", stages: ["نگارش", "تدوین", "انتشار"], completed_stages: [], stage_plan: { "تدوین": { owner_id: 2, due_date: "1499/01/01" } } };
    applyDefaultStageDues(c, "1405/01/01");
    assert.equal(c.stage_plan["نگارش"].due_date, "1499/01/08");
    assert.equal(c.stage_plan["تدوین"].due_date, "1499/01/01"); // set by hand: kept
    assert.equal(c.stage_plan["انتشار"].due_date, "1499/01/10");
    c.publish_date = "1499/01/20";
    applyDefaultStageDues(c, "1405/01/01");
    assert.equal(c.stage_plan["انتشار"].due_date, "1499/01/20"); // automatic ones follow the date
    const old: any = { status: "in_progress", publish_date: "1400/01/01", stages: ["نگارش"], stage_plan: {} };
    assert.equal(applyDefaultStageDues(old, "1405/01/01"), false); // past date: no flood of overdue alerts
  });

  it("counts open work one way and leaves finished cards out", async () => {
    const { openWorkOf } = await import("../src/utils/workflowUtils.js");
    state.contents.push(
      { id: 9702, title: "باز", org_id: 1, status: "in_progress", stages: ["الف", "ب"], completed_stages: ["الف"], stage_plan: { "الف": { owner_id: 2 }, "ب": { owner_id: 2 } } },
      { id: 9703, title: "منتشر", org_id: 1, status: "published", stages: ["الف"], stage_plan: { "الف": { owner_id: 2 } } },
    );
    const w = openWorkOf(2);
    assert.ok(w.stages.some((s) => s.card.id === 9702 && s.stage === "ب"));
    assert.ok(!w.stages.some((s) => s.card.id === 9702 && s.stage === "الف"));
    assert.ok(!w.stages.some((s) => s.card.id === 9703));
    const admin = await login("admin");
    const row = (await admin.get("/api/workload")).body.data.find((r: any) => r.colleague_id === 2);
    assert.equal(row.open_work, row.open_stages + row.team_cards);
    assert.ok(row.no_date <= row.open_stages);
  });

  it("report cards name their scope and compare clients only when there is something to compare", async () => {
    const admin = await login("admin");
    const month = await admin.get("/api/get_dashboard_stats?filter=month");
    assert.equal(month.body.kpis.scope_label, "محتواهای این ماه");
    assert.ok(month.body.kpis.system_total >= month.body.kpis.total_content);
    const all = await admin.get("/api/get_dashboard_stats?filter=all");
    if (all.body.kpis.best_org && all.body.kpis.worst_org) assert.notEqual(all.body.kpis.best_org, all.body.kpis.worst_org);
  });
});

describe("field-test fixes, part 4", () => {
  it("offers every active brand in the forms, whatever form its active flag was stored in", async () => {
    const admin = await login("admin");
    state.organizations.push({ id: 9801, org_name: "استارزفمیلی", is_active: "1" }, { id: 9802, org_name: "خاموش", is_active: 0 });
    const list = (await admin.get("/api/get_orgs")).body.data;
    assert.ok(list.some((o: any) => o.id === 9801));
    assert.ok(!list.some((o: any) => o.id === 9802));
    const { tidyAll } = await import("../src/utils/tidy.js");
    tidyAll();
    assert.equal(state.organizations.find((o: any) => o.id === 9801)!.is_active, 1);
  });
});

describe("numbers typed in forms", () => {
  it("reads Persian digits and thousands separators everywhere amounts are saved", async () => {
    const { parseAmount, toInt } = await import("../src/utils/helpers.js");
    assert.equal(parseAmount("۱۲۰٬۰۰۰"), 120000);
    assert.equal(parseAmount("120,000"), 120000);
    assert.equal(parseAmount("۲٫۵"), 2.5);
    assert.equal(toInt("۱۲٬۰۰۰"), 12000);
    const admin = await login("admin");
    await admin.post("/api/manage_settings").send({ action: "add", group: "content_type", name: "تعرفه آزمون", price: "120,000" });
    assert.equal(state.settings.content_type.find((x: any) => x.setting_key === "تعرفه آزمون").base_price, 120000);
    const saved = await admin.post("/api/invoices").send({ action: "save", org_id: 1, items: [], subtotal: 100000, tax: 0, discount: 12000, total: 88000, paid_amount: "۵٬۰۰۰", status: "draft" });
    const inv = state.invoices.find((i: any) => i.id === saved.body.data.id);
    assert.equal(inv.discount, 12000);
    assert.equal(inv.paid_amount, 5000);
  });
});

describe("smoother client review", () => {
  const addCard = (extra: any) => {
    const id = 9900 + state.contents.length;
    state.contents.push({ id, title: "کارت " + id, org_id: 1, status: "in_progress", stages: ["طراحی"], stage_plan: { "طراحی": { owner_id: 2 } }, assigned_colleagues: ["علی"], ...extra });
    return id;
  };

  it("sends a complete card to the brand and lists what an incomplete one lacks", async () => {
    const admin = await login("admin");
    const ready = addCard({ caption: "کپشن", publish_date: "1405/12/01", cover_link: "https://example.com/a.jpg" });
    const bare = addCard({});
    const r = await admin.post("/api/send_to_client").send({ ids: [ready, bare] });
    assert.deepEqual(r.body.sent, [ready]);
    assert.equal(card(ready).status, "client_review");
    const gaps = r.body.blocked.find((b: any) => b.id === bare).gaps;
    assert.ok(gaps.includes("کپشن") && gaps.includes("تاریخ انتشار") && gaps.includes("فایل یا لینک محتوا"));
    assert.equal(card(bare).status, "in_progress");
    const forced = await admin.post("/api/send_to_client").send({ ids: [bare], force: true });
    assert.deepEqual(forced.body.sent, [bare]);
  });

  it("needs a reason for a change request, routes it to the stage owner and can be taken back", async () => {
    const brand = await login("brand1");
    const id = addCard({ status: "client_review" });
    const none = await brand.post("/api/client_review").send({ content_id: id, action: "reject", comment: "" });
    assert.equal(none.status, 400);
    const r = await brand.post("/api/client_review").send({ content_id: id, action: "reject", comment: "لوگو بزرگ‌تر", tags: ["رنگ"] });
    assert.equal(r.body.status, "success");
    assert.equal(card(id).status, "needs_revision");
    assert.match(card(id).client_comment, /رنگ.*لوگو بزرگ‌تر/);
    const toOwner = state.notifications.filter((n: any) => n.target_id === id && n.role_target === "colleague");
    assert.ok(toOwner.some((n: any) => n.user_id == 2), JSON.stringify(toOwner.slice(-3)));
    const undo = await brand.post("/api/client_review_undo").send({ content_id: id });
    assert.equal(undo.body.status, "success");
    assert.equal(card(id).status, "client_review");
    // The other brand can neither approve nor read it.
    const other = await login("brand2");
    assert.equal((await other.post("/api/client_review_bulk").send({ ids: [id] })).body.approved, 0);
    assert.equal((await other.get("/api/content_thread?id=" + id)).status, 403);
  });

  it("approves in bulk, keeps a conversation and counts what waits on the brand", async () => {
    const brand = await login("brand1");
    const a = addCard({ status: "client_review" });
    const b = addCard({ status: "client_review" });
    const todo = await brand.get("/api/client_todo");
    assert.ok(todo.body.data.review >= 2);
    const bulk = await brand.post("/api/client_review_bulk").send({ ids: [a, b] });
    assert.equal(bulk.body.approved, 2);
    assert.equal(card(a).status, "approved_by_client");
    await brand.post("/api/content_thread").send({ id: a, text: "سؤال درباره کپشن" });
    const ali = await login("ali");
    const today = await ali.get("/api/my_today");
    assert.ok(today.body.data.messages.some((m: any) => m.id === a));
    const thread = await ali.get("/api/content_thread?id=" + a);
    assert.equal(thread.body.data[0].author_type, "client");
    assert.equal(card(a).thread[0].read_by_staff, true);
  });

  it("reminds the brand after two days and warns the studio near the publish date", async () => {
    const { remindPendingClientReviews } = await import("../src/utils/workflowUtils.js");
    const id = addCard({ status: "client_review", publish_date: "1405/03/11", client_review_since: new Date(Date.now() - 3 * 86400000).toISOString() });
    assert.equal(remindPendingClientReviews("1405/03/10"), true);
    const mine = state.notifications.filter((n: any) => n.target_id === id);
    assert.ok(mine.some((n: any) => n.role_target === "client" && n.type === "client_review"));
    assert.ok(mine.some((n: any) => n.role_target === "admin" && n.type === "client_review_late"));
    const count = state.notifications.length;
    remindPendingClientReviews("1405/03/10");
    assert.equal(state.notifications.filter((n: any) => n.target_id === id).length, mine.length, "once a day only");
    assert.ok(state.notifications.length >= count);
  });
});
