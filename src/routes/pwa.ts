import express from "express";
import { config } from "../config.js";
import { settings } from "../store/state.js";

/** What makes the site installable on a phone's home screen. */
const pwaRouter = express.Router();

pwaRouter.get("/manifest.webmanifest", (req, res) => {
  const base = config.basePath;
  const name = String(settings?.studio_info?.name || "استودیو").slice(0, 60);
  const icon = (size: number, purpose: string) => ({ src: `${base}/assets/icons/icon-${size}${purpose === "maskable" ? "-maskable" : ""}.png`, sizes: `${size}x${size}`, type: "image/png", purpose });
  res.type("application/manifest+json");
  res.setHeader("Cache-Control", "public, max-age=3600");
  res.send(
    JSON.stringify({
      id: `${base}/`,
      name,
      short_name: name.slice(0, 20),
      lang: "fa",
      dir: "rtl",
      // The login page sends whoever is signed in to their own first page.
      start_url: `${base}/`,
      scope: `${base}/`,
      display: "standalone",
      background_color: "#0f172a",
      theme_color: "#6366f1",
      icons: [icon(192, "any"), icon(512, "any"), icon(512, "maskable")],
    }),
  );
});

export default pwaRouter;
