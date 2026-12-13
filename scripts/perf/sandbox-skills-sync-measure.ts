/**
 * Synthetic sandbox skill delivery through the real sync/discovery owners.
 * node --import ./scripts/tsx.mjs scripts/perf/sandbox-skills-sync-measure.ts \
 *   --output .local/skills-sync-base.json --iterations 10 --mode cold
 * Alternate baseline/candidate >=5 times; repeat separately with --allocations.
 * --owner selects an alternate workspace-skill-sync.runtime.ts in this checkout.
 * Modes: cold = new destinations, warm = retained snapshot/destination,
 * refreshed = retained destinations after one supporting-file revision change,
 * restarted = retained files without process-local sync records (relocated destinations).
 * evicted = retained destinations after 100 unrelated syncs evict their usage records.
 * Forty skills have nine files each, including hidden instructions and nested
 * references/scripts. Discovery, fixture writes and content verification are
 * outside measurement. This measures skills_sync, not container startup/layout.
 * --skills 96 --custody includes real retained Gateway state ownership checks.
 * --background-files 62000 adds 1.116 GB of unrelated synthetic workspace files.
 * --concurrency 50 --iterations 50 measures a burst across distinct destinations.
 * --payload-bytes sets each of the eight supporting-file sizes (default 4096).
 * Counters cover Node realpathSync.native/lstatSync/fstatSync, not native-internal syscalls.
 * Use --untraced for timings and allocation without the filesystem counters.
 * --worker selects a live compiled discovery worker owned by the invoking harness.
 * Allocation sampling includes collected objects on the main thread only;
 * process CPU and memory also include the discovery worker. No forced GC.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { Session } from "node:inspector/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { monitorEventLoopDelay, performance, PerformanceObserver } from "node:perf_hooks";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import workerThreads from "node:worker_threads";
import { listDirectoryTreeStrict } from "../../src/infra/directory-walk.js";
import type { syncWorkspaceSkills } from "../../src/skills/loading/workspace-skill-sync.runtime.js";
import { recordGcCollections } from "../lib/perf-gc-collections.ts";

const { values } = parseArgs({
  options: {
    owner: { type: "string" },
    worker: { type: "string" },
    output: { type: "string" },
    iterations: { type: "string", default: "10" },
    concurrency: { type: "string", default: "1" },
    "payload-bytes": { type: "string", default: "4096" },
    mode: { type: "string", default: "all" },
    allocations: { type: "boolean", default: false },
    untraced: { type: "boolean", default: false },
    skills: { type: "string", default: "40" },
    "background-files": { type: "string", default: "0" },
    custody: { type: "boolean", default: false },
  },
});
const iterations = Number(values.iterations);
const concurrency = Number(values.concurrency);
const payloadBytes = Number(values["payload-bytes"]);
const skillCount = Number(values.skills);
const backgroundFiles = Number(values["background-files"]);
assert(Number.isSafeInteger(iterations) && iterations > 0, "--iterations must be positive");
assert(Number.isSafeInteger(concurrency) && concurrency > 0, "Invalid --concurrency");
assert(Number.isSafeInteger(payloadBytes) && payloadBytes >= 0, "Invalid --payload-bytes");
assert(Number.isSafeInteger(skillCount) && skillCount > 0, "--skills must be positive");
assert(Number.isSafeInteger(backgroundFiles) && backgroundFiles >= 0, "Invalid --background-files");
const modes = values.mode === "all" ? ["cold", "warm", "registered", "refreshed"] : [values.mode];
assert(
  modes.every((mode) =>
    ["cold", "warm", "registered", "refreshed", "restarted", "evicted"].includes(mode),
  ),
  "Invalid --mode",
);
const output = path.resolve(values.output ?? `.local/sandbox-skills-sync-${process.pid}.json`);
await mkdir(path.dirname(output), { recursive: true });
const fixture = await mkdtemp(path.join(path.dirname(output), "skills-sync-fixture-"));
Object.assign(process.env, {
  HOME: fixture,
  USERPROFILE: fixture,
  OPENCLAW_HOME: fixture,
  OPENCLAW_STATE_DIR: path.join(fixture, "state"),
  OPENCLAW_CONFIG_PATH: path.join(fixture, "openclaw.json"),
  OPENCLAW_BUNDLED_SKILLS_DIR: path.join(fixture, "bundled-skills"),
  OPENCLAW_BUNDLED_PLUGINS_DIR: path.join(fixture, "bundled-plugins"),
});
const ownerPath = values.owner
  ? path.resolve(values.owner)
  : fileURLToPath(
      new URL("../../src/skills/loading/workspace-skill-sync.runtime.ts", import.meta.url),
    );
const Worker = workerThreads.Worker;
if (values.worker) {
  const worker = pathToFileURL(path.resolve(values.worker));
  workerThreads.Worker = class extends Worker {
    constructor(
      filename: ConstructorParameters<typeof Worker>[0],
      options?: workerThreads.WorkerOptions,
    ) {
      super(
        String(filename).endsWith("/discovery.worker.ts") ? worker : filename,
        String(filename).endsWith("/discovery.worker.ts") ? { ...options, execArgv: [] } : options,
      );
    }
  };
  syncBuiltinESMExports();
}
const owner = (await import(pathToFileURL(ownerPath).href)) as {
  syncWorkspaceSkills: typeof syncWorkspaceSkills;
};
const { buildSkillSnapshot } = await import("../../src/skills/loading/workspace-skill-prompt.js");
const { withDiagnosticsTimelineObserver } = await import("../../src/infra/diagnostics-timeline.js");
const { getSkillsSnapshotVersion, markSkillsSupportingFilesChanged } =
  await import("../../src/skills/runtime/refresh-state.js");
const { drainGlobalSingletonLifecycleState } = await import("../../src/shared/global-singleton.js");
const inspector = values.allocations ? new Session() : undefined;
const { captureSandboxStateOwner } = await import("../../src/agents/sandbox/state-owner.js");
const { acquireGatewayStateOwner } = await import("../../src/infra/gateway-state-owner.js");
const { readGatewayLockProcessNamespace } = await import("../../src/infra/gateway-lock-payload.js");
const { resolveOpenClawStateSqlitePath } =
  await import("../../src/state/openclaw-state-db.paths.js");
if (values.custody) {
  // Custody reads file identity only; keep its path present as on an initialized Gateway.
  await mkdir(path.dirname(resolveOpenClawStateSqlitePath()), { recursive: true });
  await writeFile(resolveOpenClawStateSqlitePath(), "synthetic identity fixture\n");
}
const custody = values.custody
  ? acquireGatewayStateOwner({
      databasePath: resolveOpenClawStateSqlitePath(),
      payload: {
        pid: process.pid,
        processNamespace: readGatewayLockProcessNamespace(),
        createdAt: new Date().toISOString(),
        configPath: process.env.OPENCLAW_CONFIG_PATH!,
        role: "gateway",
      },
    })
  : undefined;
const stateOwner = custody ? await captureSandboxStateOwner() : undefined;
let checks = 0;

function distribution(samples: number[]) {
  const ordered = samples.toSorted((a, b) => a - b);
  const totalMs = samples.reduce((sum, value) => sum + value, 0);
  return {
    samples: samples.length,
    totalMs,
    meanMs: samples.length ? totalMs / samples.length : 0,
    p50Ms: ordered[Math.ceil(samples.length * 0.5) - 1] ?? null,
    p95Ms: ordered[Math.ceil(samples.length * 0.95) - 1] ?? null,
    maxMs: ordered.at(-1) ?? null,
  };
}

try {
  inspector?.connect();
  const workspace = path.join(fixture, "workspace");
  const expected = new Map<string, string>();
  const background = path.join(workspace, "unrelated-project");
  await mkdir(background, { recursive: true });
  for (let index = 0; index < backgroundFiles; index++) {
    await writeFile(path.join(background, `file-${index}.txt`), "x".repeat(18_000));
  }
  for (let index = 0; index < skillCount; index++) {
    const name = `synthetic-${String(index).padStart(2, "0")}`;
    expected.set(
      `${name}/SKILL.md`,
      `---\nname: ${name}\ndescription: Synthetic skill ${index}\n${index % 7 === 0 ? "disable-model-invocation: true\n" : ""}---\nSynthetic instructions.\n`,
    );
    for (let file = 0; file < 8; file++) {
      const directory = file % 2 ? "scripts/helpers" : "references/topics";
      expected.set(
        `${name}/${directory}/file-${file}.txt`,
        `${name} file ${file}\n${"x".repeat(payloadBytes)}\n`,
      );
    }
  }
  for (const [relative, content] of expected) {
    const file = path.join(workspace, "skills", relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  const options = {
    config: { plugins: { enabled: false }, skills: { load: { watch: false } } },
    bundledSkillsDir: path.join(fixture, "bundled-skills"),
    managedSkillsDir: path.join(fixture, "managed-skills"),
    pluginSkillsDir: path.join(fixture, "plugin-skills"),
  };
  const snapshot = await buildSkillSnapshot(workspace, {
    ...options,
    snapshotVersion: getSkillsSnapshotVersion(workspace),
  });
  assert.equal(snapshot.skills.length, skillCount);
  const sync = (targetWorkspaceDir: string) =>
    owner.syncWorkspaceSkills({
      ...options,
      sourceWorkspaceDir: workspace,
      targetWorkspaceDir,
      readOnlyTarget: true,
      skillsSnapshot: snapshot,
      stateOwnerPath: stateOwner?.stateOwnerPath,
      assertCurrent: stateOwner
        ? () => {
            checks++;
            stateOwner.assertCurrent();
          }
        : undefined,
    });
  await sync(path.join(fixture, "discovery-warmup"));
  const results = [];
  for (const mode of modes) {
    const targets = Array.from({ length: iterations }, (_, index) =>
      path.join(fixture, mode, mode === "warm" ? String(index % concurrency) : String(index)),
    );
    if (mode !== "cold") {
      const uniqueTargets = [...new Set(targets)];
      for (let offset = 0; offset < uniqueTargets.length; offset += concurrency) {
        const seeds = await Promise.allSettled(
          uniqueTargets.slice(offset, offset + concurrency).map(async (target) => {
            const seed = mode === "restarted" ? `${target}-seed` : target;
            await sync(seed);
            if (seed !== target) {
              await fs.promises.rename(seed, target);
            }
          }),
        );
        for (const seed of seeds) {
          if (seed.status === "rejected") {
            throw seed.reason;
          }
        }
      }
      if (mode === "warm") {
        await sync(targets[0]!);
      } else if (mode === "registered") {
        const executionWorkspaceDir = path.join(fixture, "empty-execution");
        await mkdir(executionWorkspaceDir);
        const registered = await buildSkillSnapshot(workspace, {
          ...options,
          executionWorkspaceDir,
        });
        assert.deepEqual(registered.skills, snapshot.skills);
      } else if (mode === "refreshed") {
        const changed = "synthetic-00/references/topics/file-0.txt";
        const content = `${expected.get(changed)}updated\n`;
        await writeFile(path.join(workspace, "skills", changed), content);
        expected.set(changed, content);
        markSkillsSupportingFilesChanged({ workspaceDir: workspace });
      } else if (mode === "evicted") {
        const emptyWorkspace = path.join(fixture, "empty-source");
        await mkdir(emptyWorkspace);
        for (let offset = 0; offset < 100; offset += concurrency) {
          const evictions = await Promise.allSettled(
            Array.from({ length: Math.min(concurrency, 100 - offset) }, (_, index) =>
              owner.syncWorkspaceSkills({
                ...options,
                sourceWorkspaceDir: emptyWorkspace,
                targetWorkspaceDir: path.join(fixture, "other-targets", String(offset + index)),
              }),
            ),
          );
          for (const eviction of evictions) {
            if (eviction.status === "rejected") {
              throw eviction.reason;
            }
          }
        }
      }
      for (const target of uniqueTargets) {
        for (const relative of [...expected.keys(), ".gitignore", ".openclaw-sync.json"]) {
          await fs.promises.utimes(path.join(target, "skills", relative), 1, 1);
        }
      }
    }
    const collections: { kind: number; ms: number }[] = [];
    let started = Infinity;
    let ended = Infinity;
    const observer = new PerformanceObserver((batch) =>
      recordGcCollections(batch.getEntries(), collections, started, ended),
    );
    observer.observe({ entryTypes: ["gc"] });
    const eventLoop = monitorEventLoopDelay({ resolution: 20 });
    try {
      if (inspector) {
        await inspector.post("HeapProfiler.startSampling", {
          samplingInterval: 4096,
          includeObjectsCollectedByMajorGC: true,
          includeObjectsCollectedByMinorGC: true,
        });
      }
      const memoryBefore = process.memoryUsage();
      const hostLoadBefore = os.loadavg();
      const cpuBefore = process.cpuUsage();
      const threadBefore = process.threadCpuUsage();
      const latency: number[] = [];
      const batchLatency: number[] = [];
      const deliveries: Awaited<ReturnType<typeof sync>>[] = [];
      let registeredCopyTrees = 0;
      checks = 0;
      let realpaths = 0;
      let lstats = 0;
      let fstats = 0;
      const realpath = fs.realpathSync.native;
      const lstat = fs.lstatSync;
      const fstat = fs.fstatSync;
      if (!values.untraced) {
        fs.realpathSync.native = new Proxy(realpath, {
          apply(target, receiver, args) {
            realpaths++;
            return Reflect.apply(target, receiver, args);
          },
        });
        fs.lstatSync = new Proxy(lstat, {
          apply(target, receiver, args) {
            lstats++;
            return Reflect.apply(target, receiver, args);
          },
        });
        fs.fstatSync = new Proxy(fstat, {
          apply(target, receiver, args) {
            fstats++;
            return Reflect.apply(target, receiver, args);
          },
        });
      }
      eventLoop.enable();
      started = performance.now();
      try {
        for (let offset = 0; offset < targets.length; offset += concurrency) {
          const batchStarted = performance.now();
          const completed = await Promise.allSettled(
            targets.slice(offset, offset + concurrency).map(async (target) => {
              const before = performance.now();
              const delivery =
                mode === "registered"
                  ? await withDiagnosticsTimelineObserver(
                      (phase) => {
                        if (phase.endsWith(".copy_tree")) {
                          registeredCopyTrees++;
                        }
                        return () => {};
                      },
                      () => sync(target),
                    )
                  : await sync(target);
              deliveries.push(delivery);
              latency.push(performance.now() - before);
            }),
          );
          batchLatency.push(performance.now() - batchStarted);
          for (const result of completed) {
            if (result.status === "rejected") {
              throw result.reason;
            }
          }
        }
      } finally {
        fs.realpathSync.native = realpath;
        fs.lstatSync = lstat;
        fs.fstatSync = fstat;
      }
      ended = performance.now();
      eventLoop.disable();
      const thread = process.threadCpuUsage(threadBefore);
      const cpu = process.cpuUsage(cpuBefore);
      const memoryAfter = process.memoryUsage();
      const hostLoadAfter = os.loadavg();
      const profile = inspector
        ? (await inspector.post("HeapProfiler.stopSampling")).profile
        : undefined;
      await nextTurn();
      recordGcCollections(observer.takeRecords(), collections, started, ended);
      const sampledBytes = profile?.samples.reduce((sum, sample) => sum + sample.size, 0);
      if (profile) {
        await writeFile(`${output}.${mode}.heapprofile`, JSON.stringify(profile));
      }
      for (const delivery of deliveries) {
        assert.equal(delivery.length, skillCount);
      }
      let distinctSkillFilesWritten = 0;
      let distinctSkillBytesWritten = 0;
      let distinctGeneratedFilesWritten = 0;
      for (const target of new Set(targets)) {
        const directory = path.join(target, "skills");
        const files = await listDirectoryTreeStrict(directory);
        assert.equal(files.filter((file) => file.dirent.isFile()).length, expected.size + 2);
        for (const relative of [".gitignore", ".openclaw-sync.json"]) {
          if ((await fs.promises.stat(path.join(directory, relative))).mtimeMs !== 1000) {
            distinctGeneratedFilesWritten++;
          }
        }
        for (const [relative, content] of expected) {
          const file = path.join(directory, relative);
          assert.equal(await readFile(file, "utf8"), content);
          if ((await fs.promises.stat(file)).mtimeMs !== 1000) {
            distinctSkillFilesWritten++;
            distinctSkillBytesWritten += Buffer.byteLength(content);
          }
        }
      }
      results.push({
        workload: mode,
        distinctSkillFilesWritten,
        distinctSkillBytesWritten,
        distinctGeneratedFilesWritten,
        ...(mode === "registered" ? { registeredCopyTrees } : {}),
        iterations,
        authorityChecksPerSync: checks / iterations,
        nodeRealpathsPerSync: values.untraced ? undefined : realpaths / iterations,
        nodeLstatsPerSync: values.untraced ? undefined : lstats / iterations,
        nodeFstatsPerSync: values.untraced ? undefined : fstats / iterations,
        elapsedMs: ended - started,
        eventLoopDelayMs: { p95: eventLoop.percentile(95) / 1e6, max: eventLoop.max / 1e6 },
        latency: distribution(latency),
        batchLatency: distribution(batchLatency),
        processCpuMs: (cpu.user + cpu.system) / 1000,
        mainThreadCpuMs: (thread.user + thread.system) / 1000,
        sampledBytes,
        sampledBytesPerSync: sampledBytes === undefined ? undefined : sampledBytes / iterations,
        gc: distribution(collections.map((entry) => entry.ms)),
        gcByKind: Object.fromEntries(
          [...new Set(collections.map((entry) => entry.kind))].map((kind) => [
            kind,
            distribution(
              collections.filter((entry) => entry.kind === kind).map((entry) => entry.ms),
            ),
          ]),
        ),
        memoryBefore,
        memoryAfter,
        hostLoadBefore,
        hostLoadAfter,
      });
    } finally {
      eventLoop.disable();
      observer.disconnect();
    }
  }
  const result = {
    runtime: process.version,
    untraced: values.untraced,
    ownerPath,
    skillCount,
    concurrency,
    payloadBytes,
    backgroundFiles,
    custody: values.custody,
    filesPerSkill: 9,
    mode: inspector ? "allocation" : "timing",
    results,
  };
  await writeFile(output, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result));
} finally {
  custody?.release();
  inspector?.disconnect();
  await drainGlobalSingletonLifecycleState();
  workerThreads.Worker = Worker;
  syncBuiltinESMExports();
  await rm(fixture, { recursive: true, force: true });
}
