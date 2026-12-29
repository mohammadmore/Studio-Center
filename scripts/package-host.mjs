// Builds release/studio-cpanel.zip: one folder ("studio") that runs on a host as it is,
// with every library bundled in, so nothing has to be installed there.
import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { build } from "esbuild";

const out = path.resolve("release");
const dir = path.join(out, "studio");
const zip = path.join(out, "studio-cpanel.zip");
fs.rmSync(dir, { recursive: true, force: true });
fs.rmSync(zip, { force: true });
fs.mkdirSync(path.join(dir, "dist"), { recursive: true });

await build({
  entryPoints: ["server.ts"],
  outfile: path.join(dir, "dist/server.cjs"),
  bundle: true,
  platform: "node",
  target: "node20",
  format: "cjs",
  // Optional and compiled per machine; pictures are then only shrunk in the browser.
  external: ["sharp"],
  logLevel: "warning",
});
// socket.io serves its browser file from "../client-dist" beside the running script.
fs.cpSync("node_modules/socket.io/client-dist", path.join(dir, "client-dist"), { recursive: true, filter: (f) => !f.endsWith(".map") });
for (const name of ["views", "center"]) fs.cpSync(name, path.join(dir, name), { recursive: true });
fs.copyFileSync("deploy/app.js", path.join(dir, "app.js"));
fs.copyFileSync("deploy/checklist.html", path.join(dir, "START-HERE.html"));
const { name, version } = JSON.parse(fs.readFileSync("package.json", "utf8"));
fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version, private: true, main: "app.js", engines: { node: ">=20" } }, null, 2) + "\n");

execFileSync("zip", ["-rqX", zip, "studio"], { cwd: out });
console.log(`${zip} (${(fs.statSync(zip).size / 1048576).toFixed(1)} MB)`);
