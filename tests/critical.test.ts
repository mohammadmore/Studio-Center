import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import request from "supertest";
import { PASSWORD, seedData, useTempDataDir } from "./helpers.js";

const dataDir = useTempDataDir();
const seed: any = seedData();
const hash = seed.colleagues[0].passwordHash;
seed.roles.push({ id: 4, name: "بررسی گزارش", permissions: ["audit"] }, { id: 5, name: "بایگان", permissions: ["recycle_bin"] });
seed.colleagues.push(
  { id: 5, username: "auditor", passwordHash: hash, full_name: "حسابرس", role_id: 4, is_active: 1 },
  { id: 6, username: "keeper", passwordHash: hash, full_name: "بایگان", role_id: 5, is_active: 1 },
  { id: 7, username: "sara", passwordHash: hash, full_name: "سارا", role_id: 3, is_active: 1 },
);
// Older data, from before ids stopped being reused: brand 9 was deleted, then a new brand got its id.
seed.organizations.push({ id: 9, org_name: "برند تازه", username: "brand9", passwordHash: hash, is_active: 1 });
seed.invoices = [
  { id: 1, org_id: 9, doc_type: "invoice", total: 5, status: "issued", created_at: "2026-01-10T08:00:00.000Z" },
  { id: 2, org_id: 9, doc_type: "invoice", total: 7, status: "issued", created_at: "2026-03-10T08:00:00.000Z" },
];
seed.recycle_bin.push(
  {
    id: 100, table: "organizations", item_title: "برند قدیمی", deleted_at: "2026-02-01T08:00:00.000Z", deleted_by: "admin", restored: false,
    data: { id: 9, org_name: "برند قدیمی", username: "old9", passwordHash: hash, is_active: 1 },
    related_contents: [{ id: 50, title: "کار برند قدیمی", org_id: 9, status: "raw" }],
  },
  // "Restored" successfully, but dropped because card 2 had its id by then.
  { id: 101, table: "contents", item_title: "گم‌شده", deleted_at: "2026-02-01T08:00:00.000Z", deleted_by: "admin", restored: true, restored_at: "2026-02-02T08:00:00.000Z",
    data: { id: 2, title: "گم‌شده", org_id: 1, status: "raw", created_at: "2026-01-01T08:00:00.000Z" } },
);
seed.contents[1].created_at = "2026-02-01T09:00:00.000Z";
fs.writeFileSync(path.join(dataDir, "db.json"), JSON.stringify(seed));

let app: any;
let state: any;
let db: any;

before(async () => {
  db = await import("../src/store/db.js");
  await db.initDatabase();
  state = await import("../src/store/state.js");
  app = (await import("../src/app.js")).createApp();
});
after(() => db.closeDatabase());

async function login(username: string) {
  const agent = request.agent(app);
  const res = await agent.post("/api/login").send({ username, password: PASSWORD });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return agent;
}
const card = (id: any) => state.contents.find((c: any) => c.id === id);
async function addCard(agent: any, title: string, extra: any = {}) {
  const res = await agent.post("/api/add_content").send({ title, type: "پوستر", org_id: 1, ...extra });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.data.id;
}
const lastOp = () => state.batch_operations[0];
const stored = () => JSON.parse(fs.readFileSync(path.join(dataDir, "db.json"), "utf8"));

describe("ids are never given out twice", () => {
  it("repairs older data at start", async () => {
    const bin = state.recycle_bin.find((b: any) => b.id === 100);
    assert.notEqual(bin.data.id, 9);
    assert.equal(bin.related_contents[0].org_id, bin.data.id);
    assert.equal(state.invoices.find((i: any) => i.id === 1).org_id, bin.data.id);
    assert.equal(state.invoices.find((i: any) => i.id === 2).org_id, 9);
    const admin = await login("admin");
    const lost = await admin.post("/api/recycle_bin").send({ action: "restore", bin_id: 101 });
    assert.equal(lost.status, 200);
    assert.ok(state.contents.some((c: any) => c.title === "گم‌شده"));
    assert.equal(card(2).title, "محتوای دو");
  });

  it("keeps a new brand away from a deleted brand's documents", async () => {
    const admin = await login("admin");
    const add = (org_name: string, username: string) =>
      admin.post("/api/manage_orgs").send({ action: "add", org_name, username, password: "Strong-pass-937" });
    assert.equal((await add("رفتنی", "leaving")).status, 200);
    const old = state.organizations.find((o: any) => o.org_name === "رفتنی");
    await admin.post("/api/invoices").send({ action: "save", org_id: old.id, items: [], total: 10, status: "issued" });
    const del = await admin.post("/api/manage_orgs").send({ action: "delete", id: old.id });
    assert.equal((await add("جدید", "newcomer")).status, 200);
    const fresh = state.organizations.find((o: any) => o.org_name === "جدید");
    assert.ok(fresh.id > old.id);
    assert.ok(!state.invoices.some((i: any) => i.org_id === fresh.id));
    await admin.post("/api/recycle_bin").send({ action: "restore", bin_id: del.body.bin_id });
    assert.equal(state.organizations.find((o: any) => o.org_name === "رفتنی").id, old.id);
  });

  it("does not reuse an id after the bin was emptied and the app restarted", async () => {
    const admin = await login("admin");
    const id = await addCard(admin, "موقت");
    const del = await admin.post("/api/add_content").send({ action: "delete", id });
    await admin.post("/api/recycle_bin").send({ action: "delete_permanent", bin_id: del.body.bin_id });
    await db.closeDatabase();
    await db.initDatabase();
    const again = await login("admin");
    assert.ok((await addCard(again, "بعدی")) > id);
  });

  it("really restores a deleted card after a newer one was made", async () => {
    const admin = await login("admin");
    const a = await addCard(admin, "کارت الف");
    const del = await admin.post("/api/add_content").send({ action: "delete", id: a });
    const b = await addCard(admin, "کارت ب");
    const res = await admin.post("/api/recycle_bin").send({ action: "restore", bin_id: del.body.bin_id });
    assert.equal(res.status, 200);
    assert.equal(card(a).title, "کارت الف");
    assert.equal(card(b).title, "کارت ب");
  });

  it("gives a restored item a new id when its own is taken", async () => {
    const { moveToRecycleBin, restoreBinItem } = await import("../src/utils/contentUtils.js");
    const parent = { id: 1, title: "مجموعه حذف‌شده" };
    state.collections.push({ id: 1, title: "مجموعه جدید" });
    moveToRecycleBin("collections", parent, parent.title, { username: "admin" }, {
      related_collections: [{ id: 700, title: "زیرمجموعه", parent_id: 1 }],
      related_contents: [{ id: 1, title: "کار مجموعه", collection_id: 1, org_id: 1, status: "raw" }],
    });
    assert.equal(restoreBinItem(state.recycle_bin[0]), true);
    const back = state.collections.find((c: any) => c.title === "مجموعه حذف‌شده");
    assert.notEqual(back.id, 1);
    assert.equal(state.collections.find((c: any) => c.id === 700).parent_id, back.id);
    const work = state.contents.find((c: any) => c.title === "کار مجموعه");
    assert.equal(work.collection_id, back.id);
    assert.notEqual(work.id, 1);
    assert.equal(card(1).title, "محتوای یک");
  });
});

describe("undo keeps later work", () => {
  it("only takes back what the operation itself changed", async () => {
    const admin = await login("admin");
    const id = await addCard(admin, "لغو");
    await admin.post("/api/add_content").send({ action: "update_status", id, status: "todo" });
    const op = lastOp();
    await admin.post("/api/update_content_details").send({ id, caption: "کپشن نهایی" });
    await admin.post(`/api/contents/${id}/comments`).send({ text: "نظر مهم" });
    const undo = await admin.post("/api/undo_batch_operation").send({ batch_id: op.id });
    assert.equal(undo.status, 200);
    assert.equal(card(id).status, "raw");
    assert.equal(card(id).caption, "کپشن نهایی");
    assert.equal(card(id).comments.length, 1);
    await admin.post("/api/redo_batch_operation").send({ batch_id: op.id });
    assert.equal(card(id).status, "todo");
    assert.equal(card(id).caption, "کپشن نهایی");
  });

  it("does not overwrite a newer value of the same field, and says so", async () => {
    const admin = await login("admin");
    const [a, b] = [await addCard(admin, "یک"), await addCard(admin, "دو")];
    await admin.post("/api/batch_edit_contents").send({ ids: [a, b], action: "status", status: "todo" });
    const op = lastOp();
    await admin.post("/api/add_content").send({ action: "update_status", id: a, status: "in_progress" });
    const undo = await admin.post("/api/undo_batch_operation").send({ batch_id: op.id });
    assert.equal(undo.status, 200);
    assert.match(undo.body.message, /دست نخورد/);
    assert.equal(card(a).status, "in_progress");
    assert.equal(card(b).status, "raw");
  });

  it("changes nothing when everything was edited since", async () => {
    const admin = await login("admin");
    const id = await addCard(admin, "سه");
    await admin.post("/api/add_content").send({ action: "update_status", id, status: "todo" });
    const op = lastOp();
    await admin.post("/api/add_content").send({ action: "update_status", id, status: "in_progress" });
    const undo = await admin.post("/api/undo_batch_operation").send({ batch_id: op.id });
    assert.equal(undo.status, 400);
    assert.equal(card(id).status, "in_progress");
    assert.equal(op.is_undone, false);
  });

  it("handles operations recorded by older versions", async () => {
    const admin = await login("admin");
    const id = await addCard(admin, "قدیمی");
    const copy = JSON.parse(JSON.stringify(card(id)));
    Object.assign(card(id), { status: "todo", caption: "بعداً نوشته شد" });
    const base = { type: "batch_edit", user: "admin", timestamp: new Date().toISOString(), is_undone: false };
    state.batch_operations.unshift({ ...base, id: "old1", title: "تغییر وضعیت محتوا", description: `وضعیت "قدیمی" از raw به todo تغییر یافت.`, previous_states: [copy] });
    assert.equal((await admin.post("/api/undo_batch_operation").send({ batch_id: "old1" })).status, 200);
    assert.equal(card(id).status, "raw");
    assert.equal(card(id).caption, "بعداً نوشته شد");

    // A group edit did not say what it changed: with later work on the card it is left alone.
    const copy2 = JSON.parse(JSON.stringify(card(id)));
    await admin.post("/api/update_content_details").send({ id, caption: "ویرایش اول" });
    await admin.post("/api/update_content_details").send({ id, caption: "ویرایش دوم" });
    state.batch_operations.unshift({ ...base, id: "old2", title: "ویرایش گروهی", description: "", previous_states: [copy2] });
    assert.equal((await admin.post("/api/undo_batch_operation").send({ batch_id: "old2" })).status, 400);
    assert.equal(card(id).caption, "ویرایش دوم");
  });
});

describe("a change that could not be stored", () => {
  /** Runs fn while writing the database fails like on a full disk. */
  async function withFullDisk(fn: () => Promise<void>) {
    const real = fs.promises.open;
    (fs.promises as any).open = async (file: any, ...rest: any[]) => {
      if (String(file).endsWith(".tmp")) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      return (real as any)(file, ...rest);
    };
    try {
      await fn();
    } finally {
      (fs.promises as any).open = real;
    }
  }

  it("is reported as an error and does not linger", async () => {
    const admin = await login("admin");
    await withFullDisk(async () => {
      const res = await admin.post("/api/add_content").send({ title: "ذخیره‌نشده", type: "پوستر", org_id: 1 });
      assert.equal(res.status, 507);
      assert.equal(res.body.status, "error");
      assert.match(res.body.message, /فضای هاست پر است/);
      assert.ok(!state.contents.some((c: any) => c.title === "ذخیره‌نشده"));
      // Somebody has to be able to come in and free the disk.
      await login("admin");
    });
    const id = await addCard(admin, "بعد از آزاد شدن");
    assert.ok(stored().contents.some((c: any) => c.id === id));
    assert.ok(!stored().contents.some((c: any) => c.title === "ذخیره‌نشده"));
  });

  it("is still saved when only the hourly copy fails", async () => {
    const admin = await login("admin");
    fs.rmSync(path.join(dataDir, "backups"), { recursive: true, force: true });
    const real = fs.promises.copyFile;
    (fs.promises as any).copyFile = async () => {
      throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
    };
    try {
      const id = await addCard(admin, "بدون کپی ساعتی");
      assert.ok(stored().contents.some((c: any) => c.id === id));
    } finally {
      (fs.promises as any).copyFile = real;
    }
  });
});

describe("recycle bin", () => {
  it("shows no secrets and is only emptied with its own permission", async () => {
    const admin = await login("admin");
    state.organizations.find((o: any) => o.id === 2).totp_secret = "TOTP-SECRET";
    const del = await admin.post("/api/manage_orgs").send({ action: "delete", id: 2 });
    const auditor = await login("auditor");
    const list = await auditor.get("/api/recycle_bin");
    assert.equal(list.status, 200);
    assert.equal(list.body.can_purge, false);
    assert.ok(list.body.data.some((b: any) => b.id === del.body.bin_id && b.item_title));
    assert.doesNotMatch(JSON.stringify(list.body), /passwordHash|TOTP-SECRET|"data":\{/);
    const purge = { action: "delete_permanent", bin_id: del.body.bin_id };
    assert.equal((await auditor.post("/api/recycle_bin").send(purge)).status, 403);
    assert.equal((await auditor.post("/api/recycle_bin").send({ action: "restore", bin_id: del.body.bin_id })).status, 200);
    const again = await admin.post("/api/manage_orgs").send({ action: "delete", id: 2 });
    const keeper = await login("keeper");
    assert.equal((await keeper.get("/api/recycle_bin")).body.can_purge, true);
    assert.equal((await keeper.post("/api/recycle_bin").send({ ...purge, bin_id: again.body.bin_id })).status, 200);
  });
});

describe("what a brand sees and may decide", () => {
  it("keeps internal notes out of the brand's report", async () => {
    const admin = await login("admin");
    const id = await addCard(admin, "گزارش");
    Object.assign(card(id), {
      review_versions: [{ v: 1, files: [], internal: { status: "rejected", note: "یادداشت محرمانه" } }],
      stage_plan: { طراحی: { owner_id: 2 } },
    });
    const brand = await login("brand1");
    const res = await brand.get("/api/get_org_report");
    const mine = res.body.contents.find((c: any) => c.id === id);
    assert.equal(mine.title, "گزارش");
    assert.doesNotMatch(JSON.stringify(res.body), /محرمانه|stage_plan|review_versions|activity_log/);
  });

  it("accepts a decision only while the card is with the brand", async () => {
    const admin = await login("admin");
    const brand = await login("brand1");
    const id = await addCard(admin, "بررسی");
    const decide = (action: string) => brand.post("/api/client_review").send({ content_id: id, action, comment: "توضیح" });
    for (const status of ["raw", "in_progress", "ready_to_publish", "published", "archived"]) {
      card(id).status = status;
      assert.equal((await decide("approve")).status, 400, status);
      assert.equal((await decide("reject")).status, 400, status);
      assert.equal(card(id).status, status);
    }
    // Sent back by the studio's own check: not the brand's turn.
    card(id).status = "needs_revision";
    assert.equal((await decide("approve")).status, 400);
    card(id).status = "client_review";
    assert.equal((await decide("approve")).status, 200);
    // The brand changes its mind before the studio goes on.
    assert.equal((await decide("reject")).status, 200);
    assert.equal(card(id).status, "needs_revision");
    card(id).status = "published";
    assert.equal((await brand.post("/api/client_review_undo").send({ content_id: id })).status, 400);
    assert.equal(card(id).status, "published");
  });
});

describe("renaming a colleague", () => {
  it("keeps their cards, defaults and undo history", async () => {
    const admin = await login("admin");
    const id = await addCard(admin, "کار سارا", { assigned_colleagues: ["سارا"] });
    const led = await addCard(admin, "مدیریت سارا");
    card(led).project_manager = "sara";
    state.collections.push({ id: 900, title: "پیش‌فرض", defaults: { team: ["سارا"], project_manager: "سارا" } });
    const sara = await login("sara");
    const own = await addCard(sara, "ساخت سارا");
    await sara.post("/api/add_content").send({ action: "update_status", id: own, status: "todo" });
    const op = lastOp();
    const mine = async () => (await sara.get("/api/get_my_projects")).body.data.map((c: any) => c.id);
    assert.ok((await mine()).includes(id));

    const res = await admin.post("/api/manage_users").send({ action: "edit", id: 7, full_name: "سارا محمدی", username: "sara.m" });
    assert.equal(res.status, 200);
    assert.deepEqual(card(id).assigned_colleagues, ["سارا محمدی"]);
    assert.equal(card(led).project_manager, "سارا محمدی");
    assert.deepEqual(state.collections.find((c: any) => c.id === 900).defaults, { team: ["سارا محمدی"], project_manager: "سارا محمدی" });
    assert.ok((await mine()).includes(id));
    // Same session, new username: still the owner of the operation.
    assert.equal((await sara.post("/api/undo_batch_operation").send({ batch_id: op.id })).status, 200);
  });

  it("refuses a name another colleague has, and changes nothing on a refused form", async () => {
    const admin = await login("admin");
    const twin = await admin.post("/api/manage_users").send({ action: "edit", id: 7, full_name: " علي " });
    assert.equal(twin.status, 400);
    const weak = await admin.post("/api/manage_users").send({ action: "edit", id: 7, full_name: "نام دیگر", username: "other", password: "123" });
    assert.equal(weak.status, 400);
    const sara = state.colleagues.find((c: any) => c.id === 7);
    assert.equal(sara.full_name, "سارا محمدی");
    assert.equal(sara.username, "sara.m");
  });
});
