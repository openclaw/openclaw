// node --import ./scripts/tsx.mjs scripts/perf/prepared-worker-launch.mts <fixture-root> [files=69000] [samples=5]
// Reuse the same root across revisions. Fresh node/journal per sample, warm pages.
// Acceptance for markers: unchanged pre-claim work counts; report timings, not a speedup.
import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPreparedStartupTrace } from "./prepared-startup-trace.mjs";

assert.ok(process.argv[2], "Supply a synthetic fixture directory");
const root = path.resolve(process.argv[2]);
const childRun = process.argv[3] === "--sample";
const fileCount = childRun ? 0 : Number(process.argv[3] ?? 69_000);
const samples = Number(process.argv[4] ?? 5);
const nodeHome = path.join(root, "node");
const cacheKey = "c".repeat(64);
const gatewayNamespace = "gateway-1";
const ownerRoot = path.join(nodeHome, ".openclaw-worker", "prepared", gatewayNamespace, cacheKey);
const workspaceDir = path.join(ownerRoot, "workspace");
const homeDir = path.join(ownerRoot, "home");
fs.mkdirSync(root, { recursive: true, mode: 0o700 });
const runRoot = fs.mkdtempSync(path.join(root, "run-"));
process.env.HOME = nodeHome;
process.env.OPENCLAW_STATE_DIR = path.join(runRoot, "state");
process.env.OPENCLAW_CONFIG_PATH = path.join(runRoot, "openclaw.json");
process.env.GIT_CONFIG_GLOBAL = os.devNull;
process.env.GIT_CONFIG_NOSYSTEM = "1";

const { captureWorkspaceManifest } =
  await import("../../src/gateway/worker-environments/workspace-manifest-worker.js");
const { serializeWorkerWorkspaceManifest } =
  await import("../../src/gateway/worker-environments/workspace-manifest.js");
const { closeOpenClawStateDatabaseAsync } = await import("../../src/state/openclaw-state-db.js");
const fixturePath = path.join(root, "fixture.json");
if (!childRun) {
  assert.ok(Number.isSafeInteger(fileCount) && fileCount > 0);
  assert.ok(Number.isSafeInteger(samples) && samples > 0);
  if (!fs.existsSync(fixturePath)) {
    assert.ok(!fs.existsSync(workspaceDir), "Refuse to overwrite an unfinished fixture");
    fs.mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(workspaceDir, ".gitignore"), "*.started.json\n");
    for (let i = 1; i < fileCount; i++) {
      const directory = path.join(workspaceDir, `d${Math.floor(i / 100)}`);
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, `${i}.txt`), `synthetic ${i}\n`);
    }
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", workspaceDir, ...args], { encoding: "utf8" }).trim();
    git("init", "--quiet");
    git("add", ".");
    git(
      "-c",
      "user.name=Synthetic",
      "-c",
      "user.email=synthetic@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "-m",
      "synthetic",
    );
    const baseCommit = git("rev-parse", "HEAD");
    const captured = await captureWorkspaceManifest({ root: workspaceDir, baseCommit });
    const manifests = path.join(homeDir, ".openclaw-worker", "manifests");
    fs.mkdirSync(manifests, { recursive: true });
    fs.writeFileSync(
      path.join(manifests, `${captured.manifestRef.slice(7)}.json`),
      serializeWorkerWorkspaceManifest(captured.manifest),
    );
    fs.writeFileSync(fixturePath, JSON.stringify({ fileCount, manifestRef: captured.manifestRef }));
  }
  const fixture = JSON.parse(fs.readFileSync(fixturePath, "utf8"));
  assert.equal(fixture.fileCount, fileCount);
  await closeOpenClawStateDatabaseAsync();
  const rows: unknown[] = [];
  for (let i = 0; i < samples; i++) {
    const child = fork(fileURLToPath(import.meta.url), [root, "--sample", String(i)], {
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    await new Promise<void>((resolve, reject) => {
      child.once("message", (row) => {
        rows.push(row);
      });
      child.once("error", reject);
      child.once("exit", (code) =>
        code === 0 ? resolve() : reject(new Error(`Sample exited ${code}`)),
      );
    });
  }
  assert.equal(rows.length, samples);
  console.log(
    JSON.stringify(
      {
        fileCount,
        node: process.version,
        platform: process.platform,
        loadAverage: os.loadavg(),
        scope: "prepare -> READY -> bind -> supervisor durable claim; synthetic worker, no network",
        rows,
      },
      null,
      2,
    ),
  );
} else {
  const { NodeWorkerWorkspaceRuntime } =
    await import("../../src/node-host/node-worker-workspace.js");
  const { createNodeWorkerSupervisor } =
    await import("../../src/node-host/node-worker-supervisor.js");
  const { NodeWorkerTurnStore } = await import("../../src/node-host/node-worker-turn-store.js");
  const { NodeWorkerCapacity } = await import("../../src/node-host/node-worker-capacity.js");
  const { NodeWorkerLaunchStore } = await import("../../src/node-host/node-worker-launch-store.js");
  const { NodeWorkerJournalWorker } =
    await import("../../src/node-host/node-worker-journal-worker.js");
  const { NodeWorkerPreparedWorkspaceStore } =
    await import("../../src/node-host/node-worker-prepared-workspace-store.js");
  const { testWorkerLaunchInput, TEST_WORKER_SOURCE, TEST_WORKER_ENDPOINT } =
    await import("../../src/node-host/node-worker-supervisor.test-support.js");
  const { setLoggerOverride, flushLogger } = await import("../../src/logging/logger.js");
  const { manifestRef } = JSON.parse(fs.readFileSync(fixturePath, "utf8"));
  const input = testWorkerLaunchInput(workspaceDir, `benchmark-${samples}`, "wait");
  input.sessionKey = "agent:main:benchmark";
  const bundleRoot = path.join(runRoot, "bundles");
  const bundleDir = path.join(bundleRoot, gatewayNamespace, "bundles", input.expectedBundleHash);
  fs.mkdirSync(bundleDir, { recursive: true });
  fs.writeFileSync(path.join(bundleDir, "worker.mjs"), TEST_WORKER_SOURCE);
  const workspace = new NodeWorkerWorkspaceRuntime({ env: process.env, ephemeral: true });
  const supervisor = createNodeWorkerSupervisor({ env: process.env, bundleRoot, workspace });
  setLoggerOverride({
    level: "debug",
    consoleLevel: "silent",
    file: path.join(runRoot, "node.log"),
  });
  const trace = createPreparedStartupTrace();
  try {
    // The serving runtime starts supervisor initialization before it advertises READY.
    await supervisor.initialize();
    const identity = {
      gatewayNamespace,
      environmentId: input.descriptor.admission.environmentId,
      preparationKey: "a".repeat(64),
      cacheKey,
    };
    await workspace.prepare({
      action: "register",
      ...identity,
      workspaceDir,
      homeDir,
      sourceManifestRef: manifestRef,
      preparedManifestRef: manifestRef,
    });
    const bound = await workspace.prepare({
      action: "bind",
      ...identity,
      sessionId: input.descriptor.admission.sessionId,
      sessionKey: input.sessionKey,
      ownerEpoch: input.descriptor.admission.ownerEpoch,
    });
    assert.equal(bound.verifiedInitialState, true);
    trace.reset();
    trace.wrap(workspace, "acquirePreparedWorkspace", "workspace acquisition");
    trace.wrap(supervisor, "initialize", "initialization");
    trace.wrap(NodeWorkerPreparedWorkspaceStore.prototype, "find", "prepared binding lookup");
    const execute: unknown = Reflect.get(NodeWorkerJournalWorker.prototype, "execute");
    assert.ok(typeof execute === "function");
    Object.defineProperty(NodeWorkerJournalWorker.prototype, "execute", {
      value: new Proxy(execute, {
        apply: (target, receiver, args) =>
          trace.measure(args[0].type, () => Reflect.apply(target, receiver, args)),
      }),
    });
    trace.wrap(NodeWorkerCapacity.prototype, "claim", "capacity claim");
    trace.wrap(NodeWorkerTurnStore.prototype, "claim", "durable turn claim");
    trace.wrap(NodeWorkerLaunchStore.prototype, "claim", "physical claim");
    const counts = { lstat: 0, readdir: 0 };
    const restorers: Array<() => void> = [];
    for (const [method, counter] of [
      ["lstatSync", "lstat"],
      ["readdirSync", "readdir"],
    ] as const) {
      const original = fs[method];
      Object.defineProperty(fs, method, {
        configurable: true,
        value: new Proxy(original, {
          apply(target, receiver, args) {
            if (String(args[0]).startsWith(workspaceDir)) {
              counts[counter]++;
            }
            return Reflect.apply(target, receiver, args);
          },
        }),
      });
      restorers.push(() => {
        Object.defineProperty(fs, method, { value: original });
      });
    }
    syncBuiltinESMExports();
    const receipt = await supervisor.launch(input, TEST_WORKER_ENDPOINT);
    restorers.forEach((restore) => restore());
    syncBuiltinESMExports();
    assert.equal(receipt.state, "running");
    const spans = trace.snapshot();
    assert.equal(spans.filter((span) => span.name === "physical claim").length, 0);
    // The physical claim is nested under the capacity owner in the timing tree.
    assert.equal(
      spans
        .find((span) => span.name === "capacity claim")
        ?.children.filter((span) => span.name === "physical claim").length,
      1,
    );
    process.send!({ sample: samples, counts, spans });
  } finally {
    await supervisor.close();
    await workspace.quiescence.close();
    await workspace.processes.close();
    await closeOpenClawStateDatabaseAsync();
    await flushLogger();
    trace.close();
    process.disconnect!();
  }
}
