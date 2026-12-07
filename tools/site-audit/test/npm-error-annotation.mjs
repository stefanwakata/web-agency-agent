// CI only: when an npm step fails, turn the end of npm's own debug log into a GitHub annotation,
// so the cause is readable on the run page without opening the raw logs.
import { execSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const dir = path.join(execSync("npm config get cache", { encoding: "utf8" }).trim(), "_logs");
let files = [];
try { files = readdirSync(dir).map((f) => path.join(dir, f)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs); } catch {}
const lines = [];
for (const f of files.slice(0, 3)) {
  const errs = readFileSync(f, "utf8").split(/\r?\n/).filter((l) => /\b(error|ERR!|verbose stack|code [A-Z])/i.test(l));
  if (errs.length) lines.push(`[${path.basename(f)}]`, ...errs.slice(-25));
}
const msg = (lines.length ? lines.join("\n") : `no npm error log found in ${dir}`).slice(0, 3800);
console.log(`::error title=npm failure (${process.platform})::${msg.replace(/%/g, "%25").replace(/\r?\n/g, "%0A")}`);
