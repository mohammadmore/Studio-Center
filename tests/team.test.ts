import { after, afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import request from "supertest";
import { PASSWORD, seedData, useTempDataDir } from "./helpers.js";

const dataDir = useTempDataDir();
const seed: any = seedData();
const hash = seed.colleagues[0].passwordHash;
seed.roles.push({ id: 5, name: "تدوینگر", permissions: [] });
seed.colleagues.push({ id: 5, username: "sara", passwordHash: hash, full_name: "سارا", role_id: 5, is_active: 1, hourly_cost: 200000 });
seed.contents.push({ id: 3, title: "پست آماده", org_id: 1, status: "ready_to_publish", publish_platforms: ["تلگرام", "بله", "اینستاگرام", "لینکدین"], caption: "کپشن پست", publish_date: "1405/01/10", publish_time: "18:00" });
seed.time_entries = [
  { id: 1, colleague_id: 5, content_id: 1, date: "1405/05/01", minutes: 90 },
  { id: 2, colleague_id: 5, content_id: null, date: "1405/05/02", minutes: 30 },
  { id: 3, colleague_id: 5, content_id: 1, date: "1405/06/02", minutes: 60 },
];
fs.writeFileSync(path.join(dataDir, "db.json"), JSON.stringify(seed));

const { initDatabase, closeDatabase } = await import("../src/store/db.js");
const { createApp } = await import("../src/app.js");
const state = await import("../src/store/state.js");
const { checkTaskDeadlines } = await import("../src/utils/workflowUtils.js");
const { addDaysToJalali, todayJalali } = await import("../src/utils/helpers.js");
const { updateIntegrationConfig } = await import("../src/utils/notifiers.js");
const { encryptSecret } = await import("../src/utils/secrets.js");
const { setPushSender, sendPush, validSubscription } = await import("../src/utils/push.js");
const { publishMoment, runAutoPublish, setPublishPolling } = await import("../src/utils/publish.js");

let app: any;
const agents: Record<string, any> = {};
async function login(username: string) {
  if (agents[username]) return agents[username];
  const agent = request.agent(app);
  const res = await agent.post("/api/login").send({ username, password: PASSWORD });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return (agents[username] = agent);
}
const card = (id: number) => state.contents.find((c: any) => c.id === id)!;

before(async () => {
  await initDatabase();
  app = createApp();
});
after(async () => {
  setPushSender(null);
  await closeDatabase();
});

describe("priority of cards", () => {
  it("is stored, and anything unknown counts as normal", async () => {
    const ali = await login("ali");
    const made = await ali.post("/api/add_content").send({ title: "فوری", org_id: 1, priority: "urgent" });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const c = state.contents.find((x: any) => x.title === "فوری");
    assert.equal(c.priority, "urgent");
    await ali.post("/api/add_content").send({ title: "نامعلوم", org_id: 1, priority: "<b>" });
    assert.ok(["normal", undefined, ""].includes(state.contents.find((x: any) => x.title === "نامعلوم").priority));
  });
});

describe("tasks without a card", () => {
  it("anyone gives a task to a colleague; only the maker edits it; the maker hears when it is done", async () => {
    const sara = await login("sara");
    const ali = await login("ali");
    const bad = await sara.post("/api/tasks").send({ action: "save", title: " " });
    assert.equal(bad.status, 400);
    const res = await sara.post("/api/tasks").send({ action: "save", title: "خرید باتری", assignee_id: 2, due_date: addDaysToJalali(todayJalali(), -1), priority: "urgent" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const id = res.body.data.id;
    assert.ok(state.notifications.some((n: any) => n.type === "task_assigned" && n.user_id === 2));
    assert.equal((await ali.post("/api/tasks").send({ action: "save", id, title: "دیگر" })).status, 403);
    assert.equal((await ali.post("/api/tasks").send({ action: "delete", id })).status, 403);
    assert.ok((await ali.get("/api/my_today")).text.includes("خرید باتری"));

    assert.equal(checkTaskDeadlines(), true);
    assert.ok(state.notifications.some((n: any) => n.type === "task_due" && n.target_id === id));
    assert.equal(checkTaskDeadlines(), false, "reminded once a day at most");

    assert.equal((await ali.post("/api/tasks").send({ action: "done", id })).status, 200);
    assert.ok(state.notifications.some((n: any) => n.type === "task_done" && n.user_id === 5));
    assert.equal((await ali.get("/api/tasks")).body.data.length, 0);
    assert.equal((await ali.get("/api/tasks?status=done")).body.data.length, 1);
  });
  it("is closed to clients, and others' tasks are not listed", async () => {
    const brand = await login("brand1");
    assert.equal((await brand.get("/api/tasks")).status, 403);
    assert.equal((await brand.get("/api/team_messages")).status, 403);
    assert.equal((await brand.get("/api/payouts")).status, 403);
    const admin = await login("admin");
    await admin.post("/api/tasks").send({ action: "save", title: "کار خصوصی مدیر" });
    const sara = await login("sara");
    assert.ok(!(await sara.get("/api/tasks?scope=all")).text.includes("کار خصوصی مدیر"));
  });
});

describe("team chat", () => {
  it("lets everyone write, but only managers announce, and counts who has seen it", async () => {
    const sara = await login("sara");
    const admin = await login("admin");
    assert.equal((await sara.post("/api/team_messages").send({ action: "send", text: "سلام" })).status, 200);
    assert.equal((await sara.post("/api/team_messages").send({ action: "send", text: "مهم", kind: "announcement" })).status, 403);
    const ann = await admin.post("/api/team_messages").send({ action: "send", text: "فردا تعطیل است", kind: "announcement" });
    assert.equal(ann.status, 200, JSON.stringify(ann.body));
    const list = await sara.get("/api/team_messages");
    const m = list.body.data.find((x: any) => x.text === "فردا تعطیل است");
    assert.equal(m.seen, false);
    assert.equal((await sara.get("/api/my_today")).text.includes("فردا تعطیل است"), true);
    await sara.post("/api/team_messages").send({ action: "seen", id: m.id });
    assert.equal((await sara.get("/api/my_today")).text.includes("فردا تعطیل است"), false);
    assert.equal((await sara.post("/api/team_messages").send({ action: "delete", id: m.id })).status, 403);
  });
});

describe("leave requests", () => {
  it("are open to a member without permissions, for themselves only", async () => {
    const sara = await login("sara");
    assert.equal((await sara.get("/leaves")).status, 200);
    const start = addDaysToJalali(todayJalali(), 5);
    await sara.post("/api/save_leave").send({ user_id: 2, start_date: start, end_date: start, reason: "سفر" });
    assert.ok(!state.leaves.some((l: any) => l.user_id == 2), "not for someone else");
    const own = await sara.post("/api/save_leave").send({ user_id: 5, start_date: addDaysToJalali(start, 3), end_date: addDaysToJalali(start, 3), reason: "سفر" });
    assert.equal(own.status, 200, JSON.stringify(own.body));
    const mine = state.leaves.find((l: any) => l.user_id == 5);
    assert.equal(mine.status, "pending");
    assert.equal((await sara.post("/api/update_leave").send({ id: mine.id, status: "approved" })).status, 403);
  });
});

describe("settling with colleagues", () => {
  it("puts logged hours in one statement only, books the payment as an expense and can be undone", async () => {
    const admin = await login("admin");
    const sara = await login("sara");
    assert.equal((await sara.post("/api/payouts").send({ action: "create", colleague_id: 5, from: "1405/05/01", to: "1405/05/31" })).status, 403);
    const made = await admin.post("/api/payouts").send({ action: "create", colleague_id: 5, from: "1405/05/01", to: "1405/05/31", extras: [{ title: "پیش‌پرداخت", amount: "-۱۰۰,۰۰۰" }] });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    assert.equal(made.body.data.minutes, 120);
    assert.equal(made.body.data.total, 300000);
    const again = await admin.post("/api/payouts").send({ action: "create", colleague_id: 5, from: "1405/05/01", to: "1405/05/31" });
    assert.equal(again.status, 400, "the same hours are not paid twice");
    const id = made.body.data.id;
    assert.equal((await admin.post("/api/payouts").send({ action: "pay", id, paid_on: "1405/06/01" })).status, 200);
    assert.equal(state.expenses.filter((e: any) => e.payout_id === id && e.amount === 300000).length, 1);
    assert.equal((await admin.post("/api/payouts").send({ action: "pay", id })).status, 400);
    assert.equal((await admin.post("/api/payouts").send({ action: "delete", id })).status, 400);
    assert.equal((await sara.get("/api/payouts")).body.data.length, 1);
    const ali = await login("ali");
    assert.equal((await ali.get("/api/payouts")).body.data.length, 0, "others' pay stays private");
    assert.equal((await admin.post("/api/payouts").send({ action: "unpay", id })).status, 200);
    assert.equal(state.expenses.some((e: any) => e.payout_id === id), false);
    assert.equal((await admin.post("/api/payouts").send({ action: "delete", id })).status, 200);
    assert.ok(state.time_entries.every((e: any) => !e.payout_id));
  });
});

const sub = (n: string) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/${n}`, keys: { p256dh: "p".repeat(87), auth: "a".repeat(22) } });

describe("notifications on the phone", () => {
  it("accepts only real push services", () => {
    assert.equal(validSubscription(sub("x")), true);
    assert.equal(validSubscription({ ...sub("x"), endpoint: "https://updates.push.services.mozilla.com/wpush/v2/abc" }), true);
    for (const endpoint of ["http://fcm.googleapis.com/x", "https://127.0.0.1/x", "https://evil.example/fcm.googleapis.com", "https://fcm.googleapis.com.evil.example/x", "https://fcm.googleapis.com:8443/x", "nope"]) {
      assert.equal(validSubscription({ ...sub("x"), endpoint }), false, endpoint);
    }
  });
  it("sends each person their own news, forgets dead devices and keeps its key secret", async () => {
    const sara = await login("sara");
    const brand = await login("brand1");
    const info = await sara.get("/api/push_subscription");
    assert.ok(info.body.public_key.length > 80);
    assert.equal((await brand.get("/api/push_subscription")).body.public_key, info.body.public_key);
    await sara.post("/api/push_subscription").send({ action: "subscribe", subscription: sub("sara") }).expect(200);
    await sara.post("/api/push_subscription").send({ action: "subscribe", subscription: sub("sara-old") }).expect(200);
    await brand.post("/api/push_subscription").send({ action: "subscribe", subscription: sub("brand") }).expect(200);
    assert.equal((await sara.post("/api/push_subscription").send({ action: "subscribe", subscription: { endpoint: "https://10.0.0.1/" } })).status, 400);
    // Someone else's device cannot be switched off.
    await brand.post("/api/push_subscription").send({ action: "unsubscribe", endpoint: sub("sara").endpoint });
    assert.equal(state.push_subscriptions.length, 3);

    const got: string[] = [];
    setPushSender(async (s, payload) => {
      if (s.endpoint.endsWith("old")) throw Object.assign(new Error("gone"), { statusCode: 410 });
      got.push(s.endpoint.split("/").pop() + ":" + JSON.parse(payload).title);
    });
    const ali = await login("ali");
    await ali.post("/api/tasks").send({ action: "save", title: "تدوین تیزر", assignee_id: 5 }).expect(200);
    for (let i = 0; i < 50 && state.push_subscriptions.length > 2; i++) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(got, ["sara:کار تازه برای شما"]);
    assert.equal(state.push_subscriptions.length, 2);

    // A blocked connection is no reason to forget a device.
    setPushSender(async () => { throw Object.assign(new Error("blocked"), { statusCode: 403 }); });
    assert.equal((await sendPush(["user:5"], { title: "x", body: "" })).failed, 1);
    assert.equal(state.push_subscriptions.length, 2);
    assert.equal((await sara.post("/api/push_test").send({})).status, 502);

    const admin = await login("admin");
    const settings = await admin.get("/api/integrations");
    assert.ok(!settings.text.includes("private_key"));
  });
  it("encrypts a message the way browsers expect", async () => {
    setPushSender(null);
    const ecdh = crypto.createECDH("prime256v1");
    ecdh.generateKeys();
    const webpush = (await import("web-push")).default;
    const keys = webpush.generateVAPIDKeys();
    const details = webpush.generateRequestDetails(
      { endpoint: sub("x").endpoint, keys: { p256dh: ecdh.getPublicKey("base64url"), auth: crypto.randomBytes(16).toString("base64url") } },
      "سلام",
      { vapidDetails: { subject: "https://studio.example", ...keys } },
    );
    assert.equal(details.headers["Content-Encoding"], "aes128gcm");
  });
  it("serves the manifest and the worker without signing in", async () => {
    const m = await request(app).get("/manifest.webmanifest").expect(200);
    const manifest = JSON.parse(m.text ?? m.body.toString());
    assert.equal(manifest.display, "standalone");
    for (const i of manifest.icons) await request(app).get(i.src).expect(200).expect("Content-Type", /png/);
    await request(app).get("/sw.js").expect(200).expect("Content-Type", /javascript/);
  });
});

describe("publishing by itself", () => {
  const realFetch = globalThis.fetch;
  let calls: { url: string; body: any }[] = [];
  let answer: (url: string, body: any) => any = () => ({ ok: true, result: {} });
  const mock = () => {
    calls = [];
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const raw = init.body;
      const body = raw instanceof FormData || raw instanceof URLSearchParams ? Object.fromEntries(raw as any) : raw ? JSON.parse(raw) : {};
      calls.push({ url: String(url), body });
      const a = answer(String(url), body);
      return new Response(JSON.stringify(a), { status: a.ok === false || a.error ? 400 : 200 });
    }) as any;
  };
  afterEach(() => { globalThis.fetch = realFetch; });
  const sent = (method: string) => calls.filter((c) => c.url.endsWith("/" + method));
  const reset = () => {
    const c = card(3);
    c.status = "ready_to_publish";
    delete c.auto_publish; delete c.platform_metrics; delete c.published_platforms; delete c.deliverables;
  };
  const due = () => publishMoment(card(3))! + 60_000;

  before(() => {
    state.tokens.push(
      { id: 11, org_id: 1, platform_name: "تلگرام", account_username: "@brandchannel", access_token: encryptSecret("111:TG-SECRET"), status: "active" },
      { id: 12, org_id: 1, platform_name: "بله", account_username: "brandbale", access_token: encryptSecret("222:BALE"), status: "active" },
      { id: 13, org_id: 1, platform_name: "اینستاگرام", account_username: "17840001", access_token: encryptSecret("EAA-META"), status: "active" },
    );
    updateIntegrationConfig({ base_url: "https://studio.example/app" });
    setPublishPolling(1);
    fs.mkdirSync(path.join(dataDir, "uploads"), { recursive: true });
    for (const f of ["a.jpg", "b.mp4", "c.png"]) fs.writeFileSync(path.join(dataDir, "uploads", f), "file " + f);
  });

  it("needs to be switched on by content staff, with a time and a working connection", async () => {
    reset();
    const ali = await login("ali");
    const sara = await login("sara");
    assert.equal((await sara.get("/api/auto_publish?id=3")).status, 403);
    assert.equal((await sara.post("/api/auto_publish").send({ action: "now", id: 3, platform: "تلگرام" })).status, 403);
    const view = (await ali.get("/api/auto_publish?id=3")).body.data;
    const p = Object.fromEntries(view.platforms.map((x: any) => [x.name, x.problem]));
    assert.equal(p["تلگرام"], "");
    assert.ok(p["اینستاگرام"], "no picture yet");
    assert.ok(p["لینکدین"]);
    // Its time is long past.
    assert.equal((await ali.post("/api/auto_publish").send({ action: "save", id: 3, enabled: true, platforms: ["تلگرام"] })).status, 400);
    mock();
    await runAutoPublish(due());
    assert.equal(calls.length, 0, "nothing goes out unless it was asked for");
    const old = card(3).publish_date;
    card(3).publish_date = addDaysToJalali(todayJalali(), 2);
    globalThis.fetch = realFetch;
    assert.equal((await ali.post("/api/auto_publish").send({ action: "save", id: 3, enabled: true, platforms: ["لینکدین"] })).status, 400);
    const ok = await ali.post("/api/auto_publish").send({ action: "save", id: 3, enabled: true, platforms: ["تلگرام", "دیگر"] });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual(card(3).auto_publish.platforms, ["تلگرام"]);
    card(3).publish_date = old;
  });

  it("sends once at its time, not before, and only an approved card", async () => {
    answer = (url) => ({ ok: true, result: { message_id: 77, chat: { username: url.includes("telegram") ? "brandchannel" : undefined } } });
    mock();
    card(3).auto_publish = { enabled: true, platforms: ["تلگرام", "بله"], state: {} };
    await runAutoPublish(publishMoment(card(3))! - 60_000);
    card(3).status = "review";
    await runAutoPublish(due());
    card(3).status = "ready_to_publish";
    await runAutoPublish(due() + 24 * 3600_000);
    assert.equal(calls.length, 0);
    // Two rounds at the same moment still send it once.
    await Promise.all([runAutoPublish(due()), runAutoPublish(due())]);
    await runAutoPublish(due());
    assert.equal(sent("sendMessage").length, 2);
    assert.equal(calls[0].url, "https://api.telegram.org/bot111:TG-SECRET/sendMessage");
    assert.deepEqual(calls[0].body, { chat_id: "@brandchannel", text: "کپشن پست" });
    assert.ok(calls[1].url.startsWith("https://tapi.bale.ai/"));
    assert.equal(card(3).platform_metrics["تلگرام"].post_link, "https://t.me/brandchannel/77");
    assert.equal(card(3).status, "ready_to_publish", "two networks are still open");
  });

  it("sends the final files, and a long caption after them", async () => {
    reset();
    mock();
    card(3).deliverables = [{ id: 1, name: "a.jpg", url: "/uploads/a.jpg" }, { id: 2, name: "b.mp4", url: "/uploads/b.mp4" }];
    card(3).platform_captions = { "تلگرام": "ب".repeat(2000) };
    card(3).auto_publish = { enabled: true, platforms: ["تلگرام"], state: {} };
    await runAutoPublish(due());
    const album = sent("sendMediaGroup")[0];
    assert.deepEqual(JSON.parse(album.body.media).map((m: any) => m.type), ["photo", "video"]);
    assert.equal(await album.body.file0.text(), "file a.jpg");
    assert.equal(sent("sendMessage")[0].body.text.length, 2000);
    delete card(3).platform_captions;
  });

  it("tells the team when it fails, never repeats by itself and never shows the token", async () => {
    reset();
    answer = () => ({ ok: false, description: "Forbidden: bot is not a member of the channel chat" });
    mock();
    card(3).auto_publish = { enabled: true, platforms: ["تلگرام"], state: {} };
    await runAutoPublish(due());
    await runAutoPublish(due());
    assert.equal(calls.length, 1);
    assert.equal(card(3).auto_publish.state["تلگرام"].status, "failed");
    assert.ok(state.notifications.some((n: any) => n.type === "publish_failed" && n.role_target === "admin"));
    globalThis.fetch = (async (u: any) => { throw new Error("fetch failed " + u); }) as any;
    card(3).auto_publish.state = {};
    await runAutoPublish(due());
    assert.ok(!JSON.stringify(card(3)).includes("TG-SECRET"));
    assert.ok(!JSON.stringify(state.notifications).includes("TG-SECRET"));
  });

  it("does not repeat a post that was cut off halfway", async () => {
    reset();
    mock();
    card(3).auto_publish = { enabled: true, platforms: ["تلگرام"], state: { "تلگرام": { status: "sending", at: new Date(due() - 2 * 3600_000).toISOString() } } };
    await runAutoPublish(due());
    assert.equal(calls.length, 0);
    assert.equal(card(3).auto_publish.state["تلگرام"].status, "failed");
  });

  it("publishes to Instagram through a link that opens the file for a short time", async () => {
    reset();
    let polls = 0;
    answer = (url) => {
      if (url.endsWith("/17840001/media")) return { id: "C1" };
      if (url.includes("/C1?")) return { status_code: ++polls < 2 ? "IN_PROGRESS" : "FINISHED" };
      if (url.endsWith("/media_publish")) return { id: "M1" };
      if (url.includes("/M1?")) return { permalink: "https://www.instagram.com/p/ABC/" };
      return { error: { message: "unexpected " + url } };
    };
    mock();
    card(3).deliverables = [{ id: 1, name: "a.jpg", url: "/uploads/a.jpg" }];
    card(3).publish_platforms = ["اینستاگرام"];
    card(3).auto_publish = { enabled: true, platforms: ["اینستاگرام"], state: {} };
    await runAutoPublish(due());
    assert.equal(card(3).auto_publish.state["اینستاگرام"].status, "done", JSON.stringify(card(3).auto_publish));
    const made = calls.find((c) => c.url.endsWith("/media"))!;
    assert.equal(made.body.caption, "کپشن پست");
    assert.match(made.body.image_url, /^https:\/\/studio\.example\/app\/uploads\/a\.jpg\?s=/);
    globalThis.fetch = realFetch;
    await request(app).get(new URL(made.body.image_url).pathname.replace("/app", "") + new URL(made.body.image_url).search).expect(200);
    assert.equal(card(3).platform_metrics["اینستاگرام"].post_link, "https://www.instagram.com/p/ABC/");
    assert.equal(card(3).status, "published");
    card(3).deliverables = [{ id: 1, name: "c.png", url: "/uploads/c.png" }];
    delete card(3).platform_metrics; delete card(3).published_platforms;
    const ali = await login("ali");
    assert.match((await ali.get("/api/auto_publish?id=3")).body.data.platforms[0].problem, /JPG/);
  });

  it("keeps the publishing details away from the brand", async () => {
    const brand = await login("brand1");
    assert.equal((await brand.get("/api/auto_publish?id=3")).status, 403);
    assert.ok(!(await brand.get("/api/get_client_data")).text.includes("auto_publish"));
  });
});
