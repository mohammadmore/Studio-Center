import express from "express";
import { contents, push_subscriptions } from "../../store/state.js";
import { saveDatabase } from "../../store/db.js";
import { checkPermission, clientOrgId, isClient } from "../../middleware/auth.js";
import { logContentActivity } from "../../utils/logger.js";
import { autoPublishTick, captionFor, publishKind, publishMedia, publishMoment, publishProblem } from "../../utils/publish.js";
import { ensureVapidKeys, saveSubscription, sendPush, validSubscription } from "../../utils/push.js";

/** Push notifications of a device, and publishing a card's post by itself. */
const subRouter = express.Router();
const CONTENT_PERMS = ["depot", "calendar"];

function fail(res: any, code: number, message: string) {
  return res.status(code).json({ status: "error", message });
}

const ownerOf = (req: any) => (isClient(req) ? `org:${clientOrgId(req)}` : `user:${req.user.id}`);

subRouter.get("/push_subscription", async (req: any, res) => {
  const { publicKey } = await ensureVapidKeys();
  res.setHeader("Cache-Control", "no-store");
  res.json({ status: "success", public_key: publicKey, owner: ownerOf(req), devices: push_subscriptions.filter((s) => s.owner === ownerOf(req)).length });
});

subRouter.post("/push_subscription", (req: any, res) => {
  const { action, subscription, endpoint } = req.body;
  if (action === "subscribe") {
    if (!validSubscription(subscription)) return fail(res, 400, "این مرورگر برای اعلان پشتیبانی نمی‌شود");
    saveSubscription(ownerOf(req), subscription, String(req.headers["user-agent"] || ""));
    saveDatabase();
    return res.json({ status: "success", message: "اعلان این دستگاه روشن شد" });
  }
  if (action === "unsubscribe") {
    const i = push_subscriptions.findIndex((s) => s.endpoint === endpoint && s.owner === ownerOf(req));
    if (i !== -1) {
      push_subscriptions.splice(i, 1);
      saveDatabase();
    }
    return res.json({ status: "success", message: "اعلان این دستگاه خاموش شد" });
  }
  fail(res, 400, "عملیات نامعتبر");
});

subRouter.post("/push_test", async (req: any, res) => {
  const r = await sendPush([ownerOf(req)], { title: "اعلان آزمایشی", body: "اعلان این دستگاه درست کار می‌کند.", link: isClient(req) ? "/client-dashboard" : "/my-projects", tag: "test" });
  if (!r.sent) return fail(res, 502, r.failed ? "پیام فرستاده نشد؛ شاید هاست به سرویس اعلان گوگل/اپل دسترسی ندارد." : "هنوز دستگاهی ثبت نشده است");
  res.json({ status: "success", message: "پیام آزمایشی فرستاده شد" });
});

function publishView(card: any) {
  const moment = publishMoment(card);
  return {
    enabled: !!card.auto_publish?.enabled,
    publish_date: card.publish_date || "",
    publish_time: card.publish_time || "",
    scheduled: moment !== null,
    past: moment !== null && moment < Date.now(),
    card_ready: ["approved_by_client", "ready_to_publish", "scheduled"].includes(card.status),
    media: publishMedia(card).map((m) => ({ name: m.name, type: m.type })),
    platforms: (Array.isArray(card.publish_platforms) ? card.publish_platforms : []).map((name: string) => ({
      name,
      supported: !!publishKind(name),
      problem: publishProblem(card, name),
      chosen: (card.auto_publish?.platforms || []).includes(name),
      published: card.platform_metrics?.[name]?.status === "published" || (card.published_platforms || []).includes(name),
      caption_length: captionFor(card, name).length,
      state: card.auto_publish?.state?.[name] || null,
    })),
  };
}

subRouter.get("/auto_publish", checkPermission(CONTENT_PERMS), (req: any, res) => {
  const card = contents.find((c) => c.id == req.query.id);
  if (!card) return fail(res, 404, "کارت یافت نشد");
  res.json({ status: "success", data: publishView(card) });
});

subRouter.post("/auto_publish", checkPermission(CONTENT_PERMS), (req: any, res) => {
  const card = contents.find((c) => c.id == req.body.id);
  if (!card) return fail(res, 404, "کارت یافت نشد");
  const { action } = req.body;
  const own: string[] = Array.isArray(card.publish_platforms) ? card.publish_platforms : [];
  const isOut = (p: string) => card.platform_metrics?.[p]?.status === "published" || (card.published_platforms || []).includes(p);
  if (action === "save") {
    const chosen = (Array.isArray(req.body.platforms) ? req.body.platforms : []).filter((p: any) => own.includes(p));
    const enabled = req.body.enabled === true;
    if (enabled) {
      if (!chosen.length) return fail(res, 400, "حداقل یک شبکه را انتخاب کنید");
      const moment = publishMoment(card);
      if (moment === null) return fail(res, 400, "تاریخ و ساعت انتشار کارت را مشخص کنید");
      if (moment < Date.now()) return fail(res, 400, "زمان انتشار این کارت گذشته است؛ تاریخ را عوض کنید یا «همین حالا» را بزنید");
      for (const p of chosen) {
        const problem = isOut(p) ? "" : publishProblem(card, p);
        if (problem) return fail(res, 400, `${p}: ${problem}`);
      }
    }
    const state = card.auto_publish?.state || {};
    // Scheduling again gives a failed platform another go; one that is out or on its way is left alone.
    const kept = Object.fromEntries(Object.entries<any>(state).filter(([, s]) => s?.status === "done" || s?.status === "sending"));
    card.auto_publish = { enabled, platforms: chosen, state: kept, by: req.user.username };
    logContentActivity(card, req, enabled ? `انتشار خودکار را برای ${chosen.join("، ")} روشن کرد` : "انتشار خودکار را خاموش کرد");
    saveDatabase();
    return res.json({ status: "success", message: enabled ? "در زمان انتشار خودکار فرستاده می‌شود" : "انتشار خودکار خاموش شد", data: publishView(card) });
  }
  if (action === "now") {
    const platform = String(req.body.platform || "");
    if (!own.includes(platform)) return fail(res, 400, "این شبکه برای کارت انتخاب نشده است");
    if (isOut(platform)) return fail(res, 400, "این پست قبلاً منتشر شده است");
    if (card.auto_publish?.state?.[platform]?.status === "sending") return fail(res, 400, "در حال ارسال است");
    if (!["approved_by_client", "ready_to_publish", "scheduled"].includes(card.status)) return fail(res, 400, "کارت باید «تاییدشده‌ی کارفرما» یا «در نوبت انتشار» باشد");
    const problem = publishProblem(card, platform);
    if (problem) return fail(res, 400, problem);
    const auto = card.auto_publish || { enabled: false, platforms: [], state: {} };
    card.auto_publish = { ...auto, platforms: [...new Set([...(auto.platforms || []), platform])], state: { ...(auto.state || {}), [platform]: { status: "queued", at: new Date().toISOString() } } };
    logContentActivity(card, req, `انتشار در ${platform} را شروع کرد`);
    saveDatabase();
    // After this request let go of the storage.
    setTimeout(() => void autoPublishTick(), 50);
    return res.json({ status: "success", message: "در حال ارسال…", data: publishView(card) });
  }
  fail(res, 400, "عملیات نامعتبر");
});

export default subRouter;
