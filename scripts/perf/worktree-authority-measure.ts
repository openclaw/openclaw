/**
 * Run in each checkout with node --expose-gc --import ./scripts/tsx.mjs.
 * capture <new-fixture-dir> <workspace> <frames.v8> [synthetic-shared-db]
 * measures a synthetic minute of real registry writes and saves native frames.
 * replay <frames.v8>... measures MessagePort receive in the supplied arm order.
 */
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { loadavg } from "node:os";
import path from "node:path";
import { deserialize, getHeapStatistics, serialize } from "node:v8";
import { Worker } from "node:worker_threads";
import { setRuntimeConfigSnapshot } from "../../src/config/runtime-snapshot.js";
import {
  getWorkerMessageMetrics,
  recordWorkerAuthorityMessage,
} from "../../src/infra/worker-message-metrics.js";
import { createGatewayBenchEnv } from "../lib/gateway-bench-runtime.ts";

const classes = ["worktrees.insert", "worktrees.update"] as const;
type RequestClass = (typeof classes)[number];
type Frame = Record<string, unknown>;
type Receipt = {
  committed?: { facts?: { publication?: { facts?: Map<string, { value?: Frame }> } } };
};
type AuthoritySample = { label: RequestClass; frames: Frame[] };
type Sample = AuthoritySample & { wallMs: number; ownerCpuUs: number; mainAllocatedBytes: number };
const percentile = (samples: number[], fraction: number) =>
  samples.toSorted((left, right) => left - right)[Math.ceil(samples.length * fraction) - 1];
const cpuUs = (used: NodeJS.CpuUsage) => used.user + used.system;

async function capture(stateDir: string, workspace: string, output: string, seed?: string) {
  assert(statSync(workspace).isDirectory());
  mkdirSync(stateDir);
  const env = createGatewayBenchEnv(stateDir, path.join(stateDir, "openclaw.json"), {
    startupTrace: false,
  });
  if (seed) {
    mkdirSync(env.OPENCLAW_STATE_DIR!);
    copyFileSync(seed, path.join(env.OPENCLAW_STATE_DIR!, "openclaw.sqlite"));
  }
  setRuntimeConfigSnapshot({});
  let frames: Frame[] | undefined;
  const key = Symbol.for("openclaw.benchmark.worktreeAuthority");
  let activeClass: RequestClass | undefined;
  Reflect.set(globalThis, key, (wire: Frame, label: string) => {
    if (label === activeClass) {
      frames?.push(wire);
    }
  });
  const hook = registerHooks({
    load(url, context, next) {
      const result = next(url, context);
      if (!url.endsWith("/src/infra/sqlite-worker-operation-admission.ts")) {
        return result;
      }
      assert(typeof result.source === "string");
      const anchor = /const receive\s*=\s*(?:__name\()?\s*(?:\([^)]*\)|wire)\s*=>\s*\{/u;
      assert(anchor.test(result.source));
      return {
        ...result,
        source: result.source.replace(
          anchor,
          `$& globalThis[Symbol.for("openclaw.benchmark.worktreeAuthority")]?.(wire, admission.requestClass);`,
        ),
      };
    },
  });
  const { insertRegistryWorktree: insert, updateRegistryWorktree: update } =
    await import("../../src/agents/worktrees/registry.js");
  const { openOpenClawStateDatabase, closeOpenClawStateDatabaseAsync } =
    await import("../../src/state/openclaw-state-db.js");
  const { admitWorktreeRunLeaseRowAsync, releaseWorktreeRunLeaseRowAsync } =
    await import("../../src/agents/worktrees/run-lease-store.js");
  const { captureOpenClawStateWorkerContext } =
    await import("../../src/state/openclaw-state-worker-context.js");
  const repoRoot = path.join(workspace, "repository");
  const now = 1_800_000_000_000;
  const idFor = (index: number) => `synthetic-worktree-${index}`;
  // Exercise empty, small, and larger manifests without assuming Team's distribution.
  const manifests = [0, 12, 12, 48, 256].map((count) =>
    Array.from({ length: count }, (_, index) => `provisioned/runtime/checks/input-${index}.json`),
  );
  const pathsFor = (index: number) => manifests[index % manifests.length]!;
  const insertAt = (index: number) => {
    const id = idFor(index);
    return insert(
      env,
      {
        id,
        name: id,
        path: path.join(workspace, "managed", id),
        repoFingerprint: "d".repeat(64),
        repoRoot,
        branch: `session/${id}`,
        baseRef: "origin/main",
        ownerKind: "session",
        ownerId: `agent:roboclaw:session:${index}`,
        createdAt: now,
        lastActiveAt: now,
      },
      { provisionedPaths: pathsFor(index) },
    );
  };
  const context = captureOpenClawStateWorkerContext({ env });
  const samples: Sample[] = [];
  const requests = () =>
    getWorkerMessageMetrics().find(
      (metric) => metric.kind === "sqlite_request" && metric.direction === "to_worker",
    )?.payloadBytesByRequestClass;
  async function record(label: RequestClass, run: () => Promise<void>) {
    frames = [];
    activeClass = label;
    const allocation = getHeapStatistics().total_allocated_bytes;
    const cpu = process.cpuUsage();
    const start = performance.now();
    await run();
    const wallMs = performance.now() - start;
    const ownerCpuUs = cpuUs(process.cpuUsage(cpu));
    const mainAllocatedBytes = getHeapStatistics().total_allocated_bytes - allocation;
    samples.push({ label, frames, wallMs, ownerCpuUs, mainAllocatedBytes });
    frames = undefined;
    activeClass = undefined;
  }
  try {
    openOpenClawStateDatabase({ env });
    for (let index = 0; index < 600; index++) {
      await insertAt(index);
    }
    // A settled session may carry snapshot metadata rather than just its original path ledger.
    for (let index = 1; index < 600; index += 4) {
      await update(env, idFor(index), {
        provisionedState: pathsFor(index).map((file) => ({ path: file, mode: 0o644, chunks: 1 })),
      });
    }
    const requestsBefore = requests();
    for (let index = 0; index < 600; index++) {
      const worktreeId = idFor(index);
      const token = `run-${index}`;
      await admitWorktreeRunLeaseRowAsync(
        context,
        { worktreeId, token, pid: process.pid, startTime: null, now },
        () => {},
      );
      await record("worktrees.update", () =>
        update(env, worktreeId, {
          lastActiveAt: now + 360_000 + index,
          ...(index % 10 === 0
            ? { runEndCleanup: { outcome: "retained-dirty", at: now + 360_000 + index } }
            : {}),
        }),
      );
      await releaseWorktreeRunLeaseRowAsync(env, worktreeId, token, context);
      if (index % 5 === 0) {
        await record("worktrees.insert", () => insertAt(600 + index / 5));
      }
    }
    const receiptFrames = samples.map(({ label, frames: capturedFrames }) => ({
      label,
      frames: capturedFrames.map(({ decision, ...frame }) => ({
        ...frame,
        ...(decision instanceof SharedArrayBuffer ? { decisionBytes: decision.byteLength } : {}),
      })),
    }));
    writeFileSync(output, serialize(receiptFrames), { flag: "wx" });
    for (const label of classes) {
      const selected = samples.filter((sample) => sample.label === label);
      const fields: Record<string, number> = {};
      let bytes = 0;
      let frameCount = 0;
      for (const sample of selected) {
        assert.equal(sample.frames.filter((frame) => frame.kind === "native-settlement").length, 1);
        for (const frame of sample.frames) {
          frameCount++;
          bytes += Number(frame.payloadBytes ?? 0);
          const facts = (frame as Receipt).committed?.facts?.publication?.facts;
          for (const fact of facts?.values() ?? []) {
            assert(fact.value);
            const size = serialize(fact.value).byteLength;
            for (const field of Object.keys(fact.value)) {
              const remainder = { ...fact.value };
              delete remainder[field];
              fields[field] = (fields[field] ?? 0) + size - serialize(remainder).byteLength;
            }
          }
        }
      }
      const timings = selected.map((sample) => sample.wallMs);
      console.log(
        JSON.stringify({
          label,
          bytes,
          frameCount,
          operations: selected.length,
          fields,
          medianMs: percentile(timings, 0.5),
          p95Ms: percentile(timings, 0.95),
          ownerCpuUs: selected.reduce((sum, sample) => sum + sample.ownerCpuUs, 0),
          mainAllocatedBytes: selected.reduce((sum, sample) => sum + sample.mainAllocatedBytes, 0),
          load: loadavg(),
          requestBytes: (requests()?.[label] ?? 0) - (requestsBefore?.[label] ?? 0),
        }),
      );
    }
  } finally {
    hook.deregister();
    Reflect.deleteProperty(globalThis, key);
    await closeOpenClawStateDatabaseAsync();
  }
}

async function replay(file: string) {
  const labels = (deserialize(readFileSync(file)) as AuthoritySample[]).map(({ label }) => label);
  const worker = new Worker(
    `const { parentPort, workerData } = require("node:worker_threads");
     const items = require("node:v8").deserialize(require("node:fs").readFileSync(workerData));
     for (const { frames } of items) {
       for (const frame of frames) {
         if ("decisionBytes" in frame) {
           frame.decision = new SharedArrayBuffer(frame.decisionBytes);
           delete frame.decisionBytes;
         }
       }
     }
     let sent = 0, limit = 0;
     parentPort.on("message", (count) => {
       if (count) { sent = 0; limit = count; }
       const end = Math.min(sent + 32, limit);
       for (; sent < end; sent++) {
         const { frames } = items[sent % items.length];
         for (const frame of frames) parentPort.postMessage(frame);
       }
     });
     parentPort.postMessage("ready");`,
    { eval: true, workerData: file },
  );
  const receive = (count: number) =>
    new Promise<void>((resolve, reject) => {
      let received = 0;
      let labelIndex = 0;
      worker.once("error", reject);
      const onMessage = (frame: Frame) => {
        recordWorkerAuthorityMessage(frame, labels[labelIndex % labels.length]);
        if (frame.kind !== "native-settlement") {
          return;
        }
        labelIndex++;
        if (++received === count) {
          worker.off("message", onMessage);
          worker.off("error", reject);
          resolve();
        } else if (received % 32 === 0) {
          worker.postMessage(0, []);
        }
      };
      worker.on("message", onMessage);
      worker.postMessage(count, []);
    });
  try {
    await new Promise<void>((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("error", reject);
    });
    await receive(8_640);
    globalThis.gc?.();
    const count = 28_800;
    const allocation = getHeapStatistics().total_allocated_bytes;
    const cpu = process.threadCpuUsage();
    await receive(count);
    const mainCpuUs = cpuUs(process.threadCpuUsage(cpu));
    const allocated = getHeapStatistics().total_allocated_bytes - allocation;
    console.log(JSON.stringify({ file, count, mainCpuUs, allocated, load: loadavg() }));
  } finally {
    await worker.terminate();
  }
}

const [mode, ...args] = process.argv.slice(2);
if (mode === "capture") {
  assert(args.length === 3 || args.length === 4);
  await capture(path.resolve(args[0]!), path.resolve(args[1]!), path.resolve(args[2]!), args[3]);
} else {
  assert(mode === "replay" && args.length > 0);
  for (const file of args) {
    await replay(path.resolve(file));
  }
}
