/**
 * Capture the real guest installer from each source revision for the loopback transfer workload.
 * node --import ./scripts/tsx.mjs extensions/crabbox/scripts/capture-runtime-transfer-setup.mjs \
 *   --source-root /absolute/source-revision --older /absolute/builds/parent \
 *   --newer /absolute/builds/main --output /absolute/after.json --seed-output /absolute/seed.json
 * Run once against the original source and once against the candidate; output files must be new.
 * The artifacts stay identical between captures. Credentials and the loopback origin are synthetic;
 * scripts/perf/runtime-delta-transfer-measure.mjs supplies a fresh grant and origin per sample.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
const { values } = parseArgs({
  options: {
    "source-root": { type: "string", default: process.cwd() },
    older: { type: "string" },
    newer: { type: "string" },
    output: { type: "string" },
    "seed-output": { type: "string" },
    install: { type: "string", default: "bundle" },
    "node-only": { type: "boolean", default: false },
  },
});
for (const key of ["older", "newer", "output"]) {
  assert(values[key], "--" + key + " is required");
}
assert(values.install === "bundle" || values.install === "npm", "--install must be bundle or npm");
assert(
  process.platform === "darwin" || process.platform === "linux",
  "Run this measurement on Linux or macOS",
);
const target = process.platform === "darwin" ? "macos" : "linux";
const source = path.resolve(
  values["source-root"],
  "extensions/crabbox/src/crabbox-worker-node-enrollment.ts",
);
const { createCrabboxNodeRuntimeSetup, createCrabboxOfflineRuntimeSetup } = await import(
  pathToFileURL(source).href
);
const read = async (directory, kind) =>
  JSON.parse(await fs.readFile(path.join(directory, kind + ".json"), "utf8"));
const node = await read(values.newer, values.install);
const worker = await read(values.newer, "worker");
const nodeBootstrap = {
  url: "http://127.0.0.1:1/node",
  token: "synthetic-node-token",
  sha256: node.tarballSha256,
  bytes: node.tarballBytes,
  manifestSha256: node.manifestSha256,
  openclawVersion: node.openclawVersion,
  buildId: node.buildId,
  install: values.install,
  enabledPluginIds: [],
};
if (values.install === "npm") {
  const lock = await read(values.newer, "lock");
  nodeBootstrap.installLock = {
    url: "http://127.0.0.1:1/lock",
    token: "synthetic-lock-token",
    sha256: lock.tarballSha256,
    bytes: lock.tarballBytes,
  };
}
const workerBundle = {
  url: "http://127.0.0.1:1/worker",
  token: "synthetic-worker-token",
  sha256: worker.tarballSha256,
  bytes: worker.tarballBytes,
  packageRelativePath: "worker-artifacts/" + worker.tarballSha256 + ".tgz",
};
const setup = createCrabboxNodeRuntimeSetup({
  nodeBootstrap,
  workerBundle: values["node-only"] ? undefined : workerBundle,
  leaseId: "cbx_synthetic_delta_measure",
  target,
});
await fs.writeFile(values.output, JSON.stringify(setup), { flag: "wx", mode: 0o600 });
if (values["seed-output"]) {
  const old = await read(values.older, "bundle");
  const oldWorker = await read(values.older, "worker");
  const seed = createCrabboxOfflineRuntimeSetup({
    nodeBootstrap: {
      localPath: old.tarballPath,
      sha256: old.tarballSha256,
      bytes: old.tarballBytes,
      manifestSha256: old.manifestSha256,
      openclawVersion: old.openclawVersion,
      buildId: old.buildId,
      enabledPluginIds: [],
      install: "bundle",
    },
    workerBundle: {
      localPath: oldWorker.tarballPath,
      sha256: oldWorker.tarballSha256,
      bytes: oldWorker.tarballBytes,
      packageRelativePath: "worker-artifacts/" + oldWorker.tarballSha256 + ".tgz",
    },
    target,
  });
  await fs.writeFile(values["seed-output"], JSON.stringify(seed), { flag: "wx", mode: 0o600 });
}
