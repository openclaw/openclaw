import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { getHeapStatistics } from "node:v8";

const run = promisify(execFile);
const { values } = parseArgs({
  options: {
    root: { type: "string" },
    seed: { type: "string" },
    "scheduled-pressure": { type: "boolean" },
    owner: { type: "string" },
    count: { type: "string", default: "100" },
  },
});
if (values["scheduled-pressure"]) {
  const size = Number(values.count);
  assert(values.root && !values.seed && !values.owner && Number.isSafeInteger(size) && size > 0);
  await measureScheduledPressure(path.resolve(values.root), size);
  process.exit(0);
}
assert(values.root && values.seed && values.owner, "Pass --root, --seed, and --owner");
const count = Number(values.count);
assert(Number.isInteger(count) && count > 0, "--count must be a positive integer");
const root = await fs.realpath(values.root);
const seed = await fs.realpath(values.seed);
const { stdout: mount } = await run("findmnt", [
  "-rn",
  "-o",
  "FSTYPE,SOURCE",
  "--mountpoint",
  root,
]);
const device = /^btrfs \/dev\/(loop\d+)\s*$/u.exec(mount)?.[1];
assert(device, "--root must be a disposable btrfs loop mount");
assert(path.dirname(seed) === root, "--seed must be a subvolume directly inside --root");
const owner = await import(pathToFileURL(path.resolve(values.owner)).href);
const fixture = await fs.mkdtemp(path.join(root, "retired-checkout-bench-"));
const targets = Array.from({ length: count }, (_, index) =>
  path.join(
    fixture,
    `.openclaw-removing-fixture.00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  ),
);
const counters = async () =>
  (await fs.readFile(`/sys/class/block/${device}/stat`, "utf8")).trim().split(/\s+/u).map(Number);
const settle = async () => {
  await run("btrfs", ["filesystem", "sync", root]);
  await run("btrfs", ["subvolume", "sync", root]);
  await run("btrfs", ["filesystem", "sync", root]);
};
const foreground = path.join(fixture, "foreground");
async function exists(target) {
  try {
    await fs.lstat(target);
    return true;
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
    return false;
  }
}

try {
  for (const target of targets) {
    await run("btrfs", ["subvolume", "snapshot", seed, target]);
  }
  await settle();
  const initial = await counters();
  const cpuBefore = process.cpuUsage();
  const loop = monitorEventLoopDelay({ resolution: 10 });
  const syncs = [];
  const writing = new AbortController();
  const file = await fs.open(foreground, "wx");
  const writer = (async () => {
    while (!writing.signal.aborted) {
      const before = performance.now();
      await file.write("x", 0);
      await file.datasync();
      syncs.push(performance.now() - before);
      await sleep(100);
    }
  })();
  loop.enable();
  const started = performance.now();
  let pathsGoneMs;
  let settledMs;
  let final;
  let completed = 0;
  const progress = setInterval(() => {
    console.log(JSON.stringify({ elapsedMs: performance.now() - started, completed }));
  }, 60_000);
  try {
    for (const [index, target] of targets.entries()) {
      await owner.deleteRetiredCheckout(target);
      assert.equal(await exists(target), false);
      completed = index + 1;
      console.log(JSON.stringify({ elapsedMs: performance.now() - started, completed }));
    }
    pathsGoneMs = performance.now() - started;
    await settle();
    settledMs = performance.now() - started;
    final = await counters();
  } finally {
    clearInterval(progress);
    loop.disable();
    writing.abort();
    await writer;
    await file.close();
  }
  syncs.sort((a, b) => a - b);
  const cpu = process.cpuUsage(cpuBefore);
  console.log(
    JSON.stringify({
      count,
      pathsGoneMs,
      settledMs,
      readBytes: (final[2] - initial[2]) * 512,
      writtenBytes: (final[6] - initial[6]) * 512,
      ownerCpuMs: (cpu.user + cpu.system) / 1_000,
      loopP95Ms: loop.percentile(95) / 1e6,
      loopP99Ms: loop.percentile(99) / 1e6,
      loopMaxMs: loop.max / 1e6,
      syncSamples: syncs.length,
      syncP99Ms: syncs[Math.floor((syncs.length - 1) * 0.99)],
      syncMaxMs: syncs.at(-1),
    }),
  );
} finally {
  for (const target of targets) {
    if (await exists(target)) {
      await run("btrfs", ["subvolume", "delete", "--", target]);
    }
  }
  await fs.rm(foreground, { force: true });
  await fs.rmdir(fixture);
}

async function measureScheduledPressure(directory, size) {
  // Use a fresh output path and synthetic PSI in a private Linux mount namespace.
  assert(
    Number.isFinite(getHeapStatistics().total_allocated_bytes),
    "Use a Node version with V8 total_allocated_bytes for --scheduled-pressure",
  );
  const psi = await fs.readFile("/proc/pressure/io", "utf8");
  assert(Number(/^some avg10=[\d.]+ avg60=([\d.]+)/mu.exec(psi)?.[1]) >= 50);
  await fs.mkdir(directory, { mode: 0o700 });
  const home = await fs.mkdtemp(path.join(directory, "gateway-"));
  let results;
  try {
    results = await runScheduledSweeps(home, size);
  } finally {
    await fs.rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
  await fs.writeFile(path.join(directory, "results.json"), JSON.stringify({ size, results }), {
    flag: "wx",
    mode: 0o600,
  });
}

async function runScheduledSweeps(directory, size) {
  const { loadavg } = await import("node:os");
  const { getFreePort } = await import("../lib/gateway-bench-probes.ts");
  const { BASE_GATEWAY_BENCH_CONFIG, createGatewayBenchEnv, waitForInitialProbe } =
    await import("../lib/gateway-bench-runtime.ts");
  const config = path.join(directory, "openclaw.json");
  const tmp = path.join(directory, "tmp");
  await fs.mkdir(tmp);
  process.env = createGatewayBenchEnv(directory, config, {
    startupTrace: false,
    caseEnv: { TMPDIR: tmp },
  });
  await fs.writeFile(
    config,
    JSON.stringify({
      ...BASE_GATEWAY_BENCH_CONFIG,
      gateway: {
        ...BASE_GATEWAY_BENCH_CONFIG.gateway,
        auth: { mode: "token", token: crypto.randomUUID() },
      },
      plugins: { enabled: false },
    }),
    { flag: "wx", mode: 0o600 },
  );
  const { GatewayScheduler } = await import("../../src/infra/gateway-scheduler.ts");
  const { managedWorktrees } = await import("../../src/agents/worktrees/service.ts");
  const { startGatewayServer } = await import("../../src/gateway/server.ts");
  const parent = path.join(directory, "state", "worktrees", "fingerprint");
  await fs.mkdir(parent, { recursive: true });
  for (let i = 0; i < size; i++) {
    await fs.mkdir(path.join(parent, `.openclaw-retired-${crypto.randomUUID()}`));
  }
  const inventory = async () => {
    const names = await fs.readdir(parent);
    const inodes = await Promise.all(
      names.map(async (name) => (await fs.lstat(path.join(parent, name))).ino),
    );
    assert.equal(names.length, size);
    assert(!inodes.includes(256));
    return { names: new Set(names), inodes: inodes.toSorted((a, b) => a - b) };
  };
  const results = [];
  let before = await inventory();
  const port = await getFreePort();
  const ready = async () => {
    const res = await fetch(`http://127.0.0.1:${port}/readyz`, {
      signal: AbortSignal.timeout(5000),
    });
    await res.arrayBuffer();
    assert.equal(res.status, 200);
  };
  let scheduled;
  const { value: scope } = Object.getOwnPropertyDescriptor(GatewayScheduler.prototype, "scope");
  GatewayScheduler.prototype.scope = function () {
    const owned = scope.call(this);
    const schedule = owned.schedule;
    owned.schedule = (job) => {
      if (job.id === "maintenance:worktrees:artifacts") {
        // Shorten only the interval. The Gateway still dispatches and drains each sweep.
        scheduled = schedule({ ...job, everyMs: 10_000 });
        return scheduled;
      }
      const handle = schedule(job);
      if (job.id === "maintenance:worktrees") {
        handle.cancel();
      }
      return handle;
    };
    return owned;
  };
  const started = Promise.withResolvers();
  const completed = Promise.withResolvers();
  assert(!Object.hasOwn(managedWorktrees, "collectArtifacts"));
  const collect = managedWorktrees.collectArtifacts.bind(managedWorktrees);
  managedWorktrees.collectArtifacts = async (params) => {
    try {
      await started.promise;
      const load = loadavg();
      const cpu = process.cpuUsage();
      const allocated = getHeapStatistics().total_allocated_bytes;
      const start = performance.now();
      const result = await collect(params);
      const elapsedMs = performance.now() - start;
      const used = process.cpuUsage(cpu);
      const allocatedBytes = getHeapStatistics().total_allocated_bytes - allocated;
      assert(Number.isFinite(allocatedBytes));
      const rssBytes = process.memoryUsage.rss();
      const maxRssKiB = process.resourceUsage().maxRSS;
      const after = await inventory();
      assert.deepEqual(after.inodes, before.inodes);
      const claims = before.names.difference(after.names).size;
      assert(claims > 0);
      assert.equal(result.failedCount, 0);
      assert.equal(result.deferredCount, size);
      assert.equal(result.orphansDeleted, 0);
      assert(
        result.issues.some(
          (issue) => issue.reason === "Host I/O pressure paused recursive deletion",
        ),
      );
      await ready();
      results.push({
        phase: results.length === 0 ? "cold" : "warm",
        claims,
        elapsedMs,
        cpuMs: (used.user + used.system) / 1_000,
        allocatedBytes,
        rssBytes,
        maxRssKiB,
        load,
      });
      before = after;
      if (results.length === 2) {
        completed.resolve();
      }
      return result;
    } catch (error) {
      completed.reject(error);
      throw error;
    }
  };
  const server = await startGatewayServer(port, { bind: "loopback", controlUiEnabled: false });
  try {
    const startAt = performance.now();
    const initial = await waitForInitialProbe({
      port,
      path: "/readyz",
      startAt,
      deadlineAt: startAt + 60_000,
    });
    assert.equal(initial.status, 200, "Gateway did not become ready");
    started.resolve();
    await Promise.race([
      completed.promise,
      // Allow two five-minute cleanup windows plus dispatch and readiness checks.
      sleep(660_000, undefined, { ref: false }).then(() => assert.fail("Missing artifact sweep")),
    ]);
    await scheduled.stop();
    assert.equal(results.length, 2);
    return results;
  } finally {
    started.resolve();
    GatewayScheduler.prototype.scope = scope;
    delete managedWorktrees.collectArtifacts;
    await server.close({ reason: "synthetic artifact sweeps complete" });
  }
}
