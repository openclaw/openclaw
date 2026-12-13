// Benchmark-only JS filesystem counts. Keep instrumentation out of timed/profile passes.
import fs from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const write = fs.writeFileSync;
const counts = {};
const phaseCounts = {};
let phase = "bootstrap";
const stderrWrite = process.stderr.write.bind(process.stderr);
process.stderr.write = (chunk, ...args) => {
  if (typeof chunk === "string" && chunk.startsWith('{"level":"debug","type":"worker-startup"')) {
    phase = JSON.parse(chunk).phase;
  }
  return stderrWrite(chunk, ...args);
};
const paths = {};
const workspace = process.env.OPENCLAW_BOOT_WORKSPACE;
for (const [prefix, api] of Object.entries({ fs, promises: fsp })) {
  for (const name of [
    "access",
    "exists",
    "stat",
    "lstat",
    "realpath",
    "readFile",
    "readdir",
    "open",
    "readlink",
    "opendir",
    "mkdir",
    "mkdtemp",
    "chmod",
    "rm",
    "writeFile",
  ]) {
    for (const suffix of prefix === "fs" ? ["", "Sync"] : [""]) {
      const method = name + suffix;
      const original = api[method];
      if (typeof original !== "function") {
        continue;
      }
      api[method] = Object.assign(function (...args) {
        const raw = args[0] instanceof URL ? fileURLToPath(args[0]) : args[0];
        const location = typeof raw === "string" ? path.resolve(raw) : "<fd>";
        const scope =
          location === workspace || location.startsWith(workspace + path.sep)
            ? "workspace"
            : "other";
        const key = `${scope}:${prefix}.${method}`;
        counts[key] = (counts[key] ?? 0) + 1;
        const phaseKey = `${phase}:${key}`;
        phaseCounts[phaseKey] = (phaseCounts[phaseKey] ?? 0) + 1;
        const relative = scope === "workspace" ? path.relative(workspace, location) : location;
        paths[relative] = (paths[relative] ?? 0) + 1;
        return Reflect.apply(original, this, args);
      }, original);
    }
  }
}
syncBuiltinESMExports();
process.once("exit", () =>
  write(
    process.env.OPENCLAW_BOOT_FS_COUNTS,
    JSON.stringify({
      counts,
      phaseCounts,
      paths: Object.entries(paths).toSorted((a, b) => b[1] - a[1]),
    }),
  ),
);
