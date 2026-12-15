import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";

const run = promisify(execFile);
const { values } = parseArgs({
  options: {
    root: { type: "string" },
    seed: { type: "string" },
    owner: { type: "string" },
    count: { type: "string", default: "100" },
  },
});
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
  return await fs.lstat(target).then(
    () => true,
    (error) => {
      if (error.code !== "ENOENT") {
        throw error;
      }
      return false;
    },
  );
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
