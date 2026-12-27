import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import request from "supertest";
import { PASSWORD, seedData, useTempDataDir } from "./helpers.js";

const dir = useTempDataDir();
fs.writeFileSync(path.join(dir, "db.json"), JSON.stringify(seedData()));
let app: any, state: any, db: any, jobs: any;
before(async () => {
  db = await import("../src/store/db.js");
  await db.initDatabase();
  state = await import("../src/store/state.js");
  jobs = await import("../src/jobs.js");
  app = (await import("../src/app.js")).createApp();
});
after(() => db.closeDatabase());
async function login(username: string) {
  const a = request.agent(app);
  assert.equal((await a.post("/api/login").send({ username, password: PASSWORD })).status, 200);
  return a;
}
const line = (price: number, qty = 1) => [{ type: "پوستر", qty, unit_price: price }];
async function invoice(a: any, extra: any = {}) {
  const r = await a.post("/api/invoices").send({ action: "save", org_id: 1, status: "issued", issue_date: "1405/08/01", items: line(1000), ...extra });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.data;
}

describe("finance", () => {
  it("counts income from issued invoices, in toman", async () => {
    const a = await login("admin");
    await invoice(a, { items: line(50_000_000), paid_amount: 10_000_000 });
    await invoice(a, { items: line(1000), currency: "rial" });
    await invoice(a, { items: line(999), status: "draft" });
    await a.post("/api/save_expense").send({ description: "کرایه", amount: "۲۰۰" });
    const d = (await a.get("/api/get_finance_report")).body.data;
    assert.equal(d.total_revenue, 50_000_100);
    assert.equal(d.total_received, 10_000_000);
    assert.equal(d.net_profit, 49_999_900);
    const p = (await a.get("/api/profitability?from=1405/08/01&to=1405/08/30")).body.data.find((r: any) => r.org_id === 1);
    assert.equal(p.invoiced, 50_000_100);
  });

  it("works totals out itself and refuses impossible ones", async () => {
    const a = await login("admin");
    const inv = await invoice(a, { items: line(100, 3), subtotal: 1, tax: 30, discount: 10, total: 5 });
    assert.equal(inv.subtotal, 300);
    assert.equal(inv.total, 320);
    const bad = (b: any) => a.post("/api/invoices").send({ action: "save", org_id: 1, items: line(100), ...b });
    assert.equal((await bad({ discount: 500 })).status, 400);
    assert.equal((await bad({ items: [], total: -5 })).status, 400);
    assert.equal((await bad({ paid_amount: 101 })).status, 400);
  });

  it("keeps payments with who and when, never beyond the total", async () => {
    const a = await login("admin");
    const inv = await invoice(a);
    const pay = (b: any) => a.post("/api/invoices").send({ action: "add_payment", id: inv.id, ...b });
    assert.equal((await pay({ amount: 1500 })).status, 400);
    assert.equal((await pay({ amount: 400, note: "کارت", date: "1405/08/02" })).status, 200);
    assert.equal((await pay({ amount: 600 })).status, 200);
    const live = state.invoices.find((i: any) => i.id === inv.id);
    assert.equal(live.status, "paid");
    assert.deepEqual(live.payments.map((p: any) => [p.amount, p.by]), [[400, "مدیر"], [600, "مدیر"]]);
    await a.post("/api/invoices").send({ action: "delete_payment", id: inv.id, payment_id: live.payments[1].id });
    assert.equal(live.status, "issued");
    assert.equal(live.paid_amount, 400);
    await a.post("/api/invoices").send({ action: "update_status", id: inv.id, status: "paid" });
    assert.equal(live.paid_amount, 1000);
    await a.post("/api/invoices").send({ action: "update_status", id: inv.id, status: "issued" });
    assert.equal(live.paid_amount, 400);
  });

  it("does not count paid or cancelled invoices as waiting for the brand", async () => {
    const a = await login("admin");
    const b = await login("brand2");
    const inv = await invoice(a, { org_id: 2 });
    await a.post("/api/invoices").send({ action: "send_invoice", id: inv.id });
    const waiting = async () => (await b.get("/api/client_todo")).body.data.invoices;
    assert.equal(await waiting(), 1);
    await a.post("/api/invoices").send({ action: "update_status", id: inv.id, status: "cancelled" });
    assert.equal(await waiting(), 0);
  });

  it("names the document's own currency", async () => {
    const a = await login("admin");
    const q = await invoice(a, { doc_type: "quote", status: "draft", currency: "rial" });
    await a.post("/api/invoices").send({ action: "send_quote", id: q.id });
    const n = state.notifications.find((x: any) => x.type === "quote_sent" && x.target_id === q.id);
    assert.match(n.description, /ریال/);
  });

  it("reminds of overdue invoices weekly, and never of drafts", async () => {
    const a = await login("admin");
    const draft = await invoice(a, { status: "draft", due_date: "1405/01/01" });
    const unsent = await invoice(a, { due_date: "1405/01/01" });
    const sent = await invoice(a, { due_date: "1405/01/01" });
    await a.post("/api/invoices").send({ action: "send_invoice", id: sent.id });
    const about = (id: number, to: string) => state.notifications.filter((n: any) => n.type === "invoice_overdue" && n.target_id === id && n.role_target === to).length;
    for (const day of ["1405/02/01", "1405/02/02", "1405/02/07"]) jobs.notifyOverdueInvoices(day);
    assert.equal(about(draft.id, "admin") + about(draft.id, "client"), 0);
    assert.deepEqual([about(unsent.id, "admin"), about(unsent.id, "client")], [1, 0]);
    assert.deepEqual([about(sent.id, "admin"), about(sent.id, "client")], [1, 1]);
    jobs.notifyOverdueInvoices("1405/02/08");
    assert.equal(about(sent.id, "client"), 2);
  });

  it("asks before billing a contract month twice, and leaves undated cards out of a period", async () => {
    const a = await login("admin");
    await a.post("/api/manage_contract").send({ org_id: 2, contract: { title: "پ", monthly_fee: 100, quotas: [] } });
    const bill = (b: any = {}) => a.post("/api/contract_invoice").send({ org_id: 2, year: 1405, month: 3, ...b });
    assert.equal((await bill()).status, 200);
    const again = await bill();
    assert.equal(again.status, 409);
    assert.equal(again.body.code, "exists");
    assert.equal((await bill({ force: true })).status, 200);
    const g = await a.get("/api/generate_invoice?org_id=1&start_date=1405/01/01&end_date=1405/01/31");
    assert.equal(g.body.items.length, 0);
  });

  it("edits and deletes expenses", async () => {
    const a = await login("admin");
    await a.post("/api/save_expense").send({ description: "الف", amount: 10 });
    const e = state.expenses.at(-1);
    await a.post("/api/save_expense").send({ id: e.id, description: "ب", amount: 20 });
    assert.equal(state.expenses.find((x: any) => x.id === e.id).amount, 20);
    const del = await a.post("/api/delete_expense").send({ id: e.id });
    assert.ok(!state.expenses.some((x: any) => x.id === e.id));
    await a.post("/api/recycle_bin").send({ action: "restore", bin_id: del.body.bin_id });
    assert.ok(state.expenses.some((x: any) => x.id === e.id));
  });
});
