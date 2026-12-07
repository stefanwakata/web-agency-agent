// Installs the sibling motion-recorder tool, which site-audit uses for the motion check.
// Runs npm with an explicit folder and a clean environment: passing `--prefix` from a postinstall
// script made npm on Windows reinstall site-audit itself, which re-ran this hook in a loop.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (process.env.SITE_AUDIT_INSTALLING_MOTION_RECORDER) process.exit(0); // never recurse

const target = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "motion-recorder");
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^npm_/i.test(k)));
env.SITE_AUDIT_INSTALLING_MOTION_RECORDER = "1";

const args = ["install", "--no-audit", "--no-fund"];
const npmCli = process.env.npm_execpath; // set by npm while it runs this hook
const r = npmCli && npmCli.endsWith(".js")
  ? spawnSync(process.execPath, [npmCli, ...args], { cwd: target, env, stdio: "inherit" })
  : spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", args, { cwd: target, env, stdio: "inherit", shell: process.platform === "win32" });

if (r.status !== 0) {
  console.error(`site-audit: installing ../motion-recorder failed. Run "npm install" inside tools/motion-recorder, then retry.`);
  process.exit(r.status ?? 1);
}
