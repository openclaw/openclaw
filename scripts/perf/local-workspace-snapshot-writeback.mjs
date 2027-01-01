#!/usr/bin/env bun
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { loadavg } from "node:os";
import { join } from "node:path";
import { setImmediate as yieldToSignals, setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { acquireLinuxChildSubreaper } from "../../src/process/supervisor/linux-child-subreaper.ts";
import { syncfs } from "./local-workspace-syncfs.mjs";
import { createMeasurementOutput, measurementFailed } from "./sandbox-podman-measure.mjs";

const { stop: cancellation, writeSample } = createMeasurementOutput();

const name = "local-workspace-snapshot-writeback";
const usage =
  "Usage: bun " +
  name +
  ".mjs --root DIR [--files N] [--file-bytes N] [--samples N] [--interval SECONDS] [--bytes-per-hour N] [--feasibility]";

function report(row) {
  return writeSample(
    JSON.stringify(row, (_key, value) =>
      typeof value === "bigint" ? JSON.rawJSON(String(value)) : value,
    ) + "\n",
  );
}

async function run(command, signal = cancellation.signal) {
  signal?.throwIfAborted();
  const owner = acquireLinuxChildSubreaper();
  const child = Bun.spawn(command, {
    detached: true,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "inherit",
  });
  const interrupt = () => child.kill("SIGKILL");
  signal?.addEventListener("abort", interrupt, { once: true });
  let status;
  try {
    status = await child.exited;
  } finally {
    signal?.removeEventListener("abort", interrupt);
    while (!owner.drain(signal?.aborted || status !== 0 ? "SIGKILL" : undefined)) {
      await sleep(10);
    }
  }
  signal?.throwIfAborted();
  assert.equal(status, 0, command[0] + " failed (" + status + ")");
  const { user, system } = child.resourceUsage().cpuTime;
  return Number(user + system);
}

function dirtyKiB() {
  const text = readFileSync("/proc/meminfo", "utf8");
  const fields = Object.fromEntries(
    Array.from(text.matchAll(/^(Dirty|Writeback):\s+(\d+) kB$/gm), ([, key, value]) => [
      key,
      Number(value),
    ]),
  );
  assert("Dirty" in fields && "Writeback" in fields, "Missing /proc/meminfo counters");
  return fields;
}

function identity(file) {
  const { dev, ino, ctimeNs } = statSync(file, { bigint: true });
  return [dev, ino, ctimeNs];
}

function create(path) {
  assert(!lstatSync(path, { throwIfNoEntry: false }), "Subvolume path already exists: " + path);
  return run(["btrfs", "subvolume", "create", path]);
}

function remove(path, signal) {
  return run(["btrfs", "subvolume", "delete", path], signal);
}

async function cleanup(path) {
  if (lstatSync(path, { throwIfNoEntry: false })) {
    await remove(path, null);
  }
}

async function feasibility(root, source, files, size) {
  await create(source);
  const payload = Buffer.alloc(size, "x");
  for (let i = 0; i < files; i++) {
    const dir = join(source, "d" + String(Math.floor(i / 1000)).padStart(2, "0"));
    if (i % 1000 === 0) {
      mkdirSync(dir);
    }
    writeFileSync(join(dir, "f" + String(i).padStart(5, "0")), payload);
  }
  await report({ files, bytes: files * size, load: loadavg() });
  const file = "d00/f00000";
  for (let sample = 0; sample < 12; sample++) {
    const label = "mutation " + sample;
    const marker = label.length <= size ? label : sample.toString(16);
    writeFileSync(join(source, file), marker.padEnd(size, "x"));
    const target = join(root, "capture-" + sample);
    assert(!lstatSync(target, { throwIfNoEntry: false }), "Capture path already exists: " + target);
    const start = performance.now();
    const recursive = sample % 2 === 1;
    let childCpu, captured, sourceIdentity, snapshotIdentity;
    try {
      childCpu = await run(["btrfs", "subvolume", "snapshot", source, target]);
      captured = performance.now();
      sourceIdentity = identity(join(source, file));
      snapshotIdentity = identity(join(target, file));
      childCpu += await (recursive ? run(["rm", "-rf", "--", target]) : remove(target));
    } catch (error) {
      await cleanup(target);
      throw error;
    }
    const done = performance.now();
    await report({
      control: sample < 2,
      sample,
      createMs: captured - start,
      removeMs: done - captured,
      remove: recursive ? "rm-rf" : "subvolume-delete",
      childCpuMs: childCpu / 1_000,
      sourceIdentity,
      snapshotIdentity,
    });
  }
}

function nearestEven(value) {
  const lower = Math.floor(value);
  return value - lower === 0.5 && lower % 2 === 0 ? lower : Math.round(value);
}

async function main() {
  const { values: args } = parseArgs({
    options: {
      root: { type: "string" },
      files: { type: "string", default: "62000" },
      "file-bytes": { type: "string", default: "17742" },
      samples: { type: "string", default: "10" },
      interval: { type: "string", default: "5" },
      "bytes-per-hour": { type: "string", default: "1700000000" },
      feasibility: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (args.help) {
    console.log(usage);
    return;
  }
  const { root } = args;
  assert(root, usage);
  assert(process.platform === "linux", "This diagnostic requires Linux");
  const files = Number(args.files);
  const size = Number(args["file-bytes"]);
  const samples = Number(args.samples);
  const interval = Number(args.interval);
  const bytesPerHour = Number(args["bytes-per-hour"]);
  const bytes = files * size;
  assert(
    [files, size, samples, bytes].every((n) => Number.isSafeInteger(n) && n > 0),
    "Expected positive integer dimensions",
  );
  for (const [signal, status] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ]) {
    process.once(signal, () => {
      process.exitCode = status;
    });
  }
  const source = join(root, "source");
  if (args.feasibility) {
    await feasibility(root, source, files, size);
    return;
  }
  assert(
    Number.isFinite(interval) &&
      interval > 0 &&
      Number.isSafeInteger(bytesPerHour) &&
      bytesPerHour >= 0,
    "Invalid write rate or interval",
  );
  const steady = nearestEven((bytesPerHour * interval) / 3600);
  assert(steady <= bytes, "Steady writes exceed the fixture size");
  mkdirSync(root, { mode: 0o700 });
  let fd;
  try {
    await create(source);
    const payload = randomBytes(size);
    const paths = Array.from({ length: files }, (_, i) => join(source, "file-" + i + ".bin"));
    for (const file of paths) {
      writeFileSync(file, payload);
    }
    fd = openSync(source, constants.O_RDONLY | constants.O_DIRECTORY);
    async function measure(regime, sample, writeBytes, presync) {
      await yieldToSignals();
      cancellation.signal.throwIfAborted();
      syncfs(fd);
      const began = performance.now();
      for (let offset = 0; offset < writeBytes; offset += size) {
        writeFileSync(
          paths[offset / size],
          payload.subarray(0, Math.min(size, writeBytes - offset)),
          { flag: "r+" },
        );
      }
      const written = performance.now();
      const dirtyBeforeKiB = dirtyKiB();
      const beforeSync = performance.now();
      if (presync) {
        syncfs(fd);
      }
      const synced = performance.now();
      const label = regime + "-" + sample;
      const target = join(root, "capture-" + label);
      const trace = join(root, label + ".strace");
      const cpu = process.cpuUsage();
      let captured, snapshotCpuMs, dirtyAfterKiB, removeStarted;
      try {
        const childCpu = await run([
          "strace",
          "-qq",
          "-tt",
          "-T",
          "-e",
          "trace=ioctl,fsync,fdatasync,syncfs",
          "-o",
          trace,
          "btrfs",
          "subvolume",
          "snapshot",
          source,
          target,
        ]);
        captured = performance.now();
        const { user, system } = process.cpuUsage(cpu);
        snapshotCpuMs = (user + system + childCpu) / 1_000;
        dirtyAfterKiB = dirtyKiB();
        writeFileSync(paths.at(-1), Buffer.of(payload[0] ^ 0xff), { flag: "r+" });
        assert(
          readFileSync(join(target, "file-" + (files - 1) + ".bin")).equals(payload),
          "Snapshot did not isolate the source",
        );
        writeFileSync(paths.at(-1), payload);
      } finally {
        removeStarted = performance.now();
        await cleanup(target);
      }
      await report({
        regime,
        sample,
        presync,
        writeBytes,
        writeMs: written - began,
        syncfsMs: synced - beforeSync,
        snapshotMs: captured - synced,
        snapshotCpuMs,
        removeMs: performance.now() - removeStarted,
        dirtyBeforeKiB,
        dirtyAfterKiB,
        load: loadavg(),
        trace,
        isolation: "passed",
      });
      if (regime === "steady") {
        await sleep(Math.max(0, began + interval * 1_000 - performance.now()), undefined, {
          signal: cancellation.signal,
        });
      }
    }
    await report({
      source,
      files,
      bytes,
      bytesPerHour,
      interval,
      accounting: "Dirty/Writeback are whole-kernel observations; CPU includes child tools",
    });
    for (let sample = 0; sample < 2; sample++) {
      await measure("control", sample, 0, false);
    }
    for (const [regime, count, amount] of [
      ["steady", samples, steady],
      ["burst", 5, bytes],
    ]) {
      for (let i = 0; i < count; i++) {
        for (const presync of [i % 2 === 1, i % 2 === 0]) {
          await measure(regime, 2 * i + Number(presync), amount, presync);
        }
      }
    }
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
    await cleanup(source);
  }
}

try {
  await main();
} catch (error) {
  measurementFailed(name, error, process.exitCode || 1);
}
