import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { loadavg } from "node:os";
import { parseArgs } from "node:util";
import { loadInventorySources } from "../database-worker-inventory.mjs";

const { values } = parseArgs({
  options: {
    base: { type: "string" },
    full: { type: "boolean", default: false },
    "all-changed": { type: "boolean", default: false },
  },
});
let commit: string | undefined;
if (values.base && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(values.base)) {
  try {
    commit = execFileSync("git", ["rev-parse", "--verify", `${values.base}^{commit}`], {
      encoding: "utf8",
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {}
}
if (!commit || commit !== values.base) {
  throw new Error("--base requires an exact commit SHA");
}
const root = process.cwd();
const captured = loadInventorySources(root);
if (values["all-changed"]) {
  for (const [file, text] of captured) {
    captured.set(file, Buffer.from(text + "\n").toString("utf8"));
  }
}
const started = performance.now();
const sources = loadInventorySources(root, commit, false, {
  captured: values.full ? undefined : captured,
});
const wallMs = performance.now() - started;
const digest = createHash("sha256");
let bytes = 0;
let identical = 0;
let compared = 0;
let changedBytes = 0;
for (const [file, text] of sources) {
  const size = Buffer.byteLength(text);
  bytes += size;
  if (captured.has(file)) {
    compared++;
  }
  if (captured.get(file) === text) {
    identical++;
  } else {
    changedBytes += size;
  }
  digest.update(`${Buffer.byteLength(file)}:${file}${size}:`).update(text);
}
if (values["all-changed"] && identical !== 0) {
  throw new Error(`Invalid all-changed sample: ${identical} sources still match the base`);
}
if (values["all-changed"] && compared === 0) {
  throw new Error("Invalid all-changed sample: no captured sources overlap the base");
}
console.log(
  JSON.stringify({
    mode: values.full ? "full" : "reuse",
    allChanged: values["all-changed"],
    files: sources.size,
    bytes,
    identical,
    compared,
    changedBytes,
    digest: digest.digest("hex"),
    wallMs,
    load: loadavg(),
  }),
);
