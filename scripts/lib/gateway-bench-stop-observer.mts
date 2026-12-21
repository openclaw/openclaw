import { channel } from "node:diagnostics_channel";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isMainThread, threadId } from "node:worker_threads";
import { stopHostCapturePath } from "./gateway-bench-stop-capture.mts";

async function observe() {
  const directory = process.env.OPENCLAW_BENCH_STOP_OBSERVATIONS;
  if (!directory || !/^\/tmp\/session-stop-[a-zA-Z0-9]+\/observations$/.test(directory)) {
    throw new Error("Stop observations require the private fixture directory");
  }
  const capturePath = stopHostCapturePath(directory, process.pid, threadId);
  const profiles =
    isMainThread && process.env.OPENCLAW_BENCH_STOP_CPU_PROFILE === "1"
      ? (await import("./gateway-bench-stop-profile.mts")).createStopCpuProfileObserver(directory)
      : undefined;
  const maximum = 20_000;
  const events: Array<Record<string, unknown>> = [];
  const resources: Array<Record<string, unknown>> = [];
  let dropped = 0;
  let invalid = 0;
  const now = () => Number(process.hrtime.bigint() / 1_000n);
  const durations = [
    "elapsedMs",
    "queueWaitMs",
    "writerExecutionMs",
    "completionDelayMs",
    "queueMs",
    "preparationMs",
    "hostWaitMs",
    "runMs",
    "transferMs",
    "pendingTasks",
    "pendingBytes",
    "transactionCount",
  ];
  const labels = ["operation", "caller", "outcome", "kind", "method", "requestClass"];
  for (const name of ["openclaw.agent-database.reservation", "openclaw.worker.task"]) {
    channel(name).subscribe((value: unknown) => {
      try {
        if (!value || typeof value !== "object") {
          invalid++;
          return;
        }
        if (events.length >= maximum) {
          dropped++;
          return;
        }
        const input = value as Record<string, unknown>;
        const row: Record<string, unknown> = { channel: name, atMonotonicMicros: now() };
        for (const key of durations) {
          if (input[key] === undefined) {
            continue;
          }
          if (typeof input[key] !== "number" || !Number.isFinite(input[key]) || input[key] < 0) {
            invalid++;
            continue;
          }
          row[key] = input[key];
        }
        for (const key of labels) {
          if (input[key] === undefined) {
            continue;
          }
          if (typeof input[key] !== "string" || !/^[a-zA-Z0-9_.:-]{1,120}$/.test(input[key])) {
            invalid++;
            continue;
          }
          row[key] = input[key];
        }
        if (Array.isArray(input.workerOperations)) {
          if (
            input.workerOperations.length > 8 ||
            !input.workerOperations.every(
              (label) => typeof label === "string" && /^[a-zA-Z0-9_.:-]{1,120}$/.test(label),
            )
          ) {
            invalid++;
          } else {
            row.workerOperations = [...input.workerOperations];
          }
        }
        events.push(row);
      } catch {
        invalid++;
      }
    });
  }
  const snapshot = () => ({
    schemaVersion: 1,
    pid: process.pid,
    threadId,
    isMainThread,
    runtime: process.version,
    sampleIntervalMs: 100,
    dropped,
    invalid,
    events,
    resources,
  });
  let snapshotSequence: string | undefined;
  const checkpoint = () => {
    if (!isMainThread) {
      return;
    }
    try {
      const value: unknown = JSON.parse(
        readFileSync(path.join(directory, `${process.pid}.snapshot-request.json`), "utf8"),
      );
      if (
        !value ||
        typeof value !== "object" ||
        !("sequence" in value) ||
        typeof value.sequence !== "string" ||
        !/^[a-f0-9-]{36}$/.test(value.sequence) ||
        value.sequence === snapshotSequence
      ) {
        return;
      }
      const output = path.join(directory, `${process.pid}.snapshot-reply.json`);
      writeFileSync(
        output + ".tmp",
        JSON.stringify({ sequence: value.sequence, observations: snapshot() }),
        { mode: 0o600 },
      );
      renameSync(output + ".tmp", output);
      snapshotSequence = value.sequence;
    } catch (error) {
      if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT") {
        invalid++;
      }
    }
  };
  const sample = () => {
    void profiles?.poll();
    if (resources.length >= maximum) {
      dropped++;
      return;
    }
    const cpu = process.cpuUsage();
    const main = typeof process.threadCpuUsage === "function" ? process.threadCpuUsage() : null;
    resources.push({
      atMonotonicMicros: now(),
      cpu,
      mainThreadCpu: main,
      rssBytes: process.memoryUsage().rss,
    });
  };
  sample();
  const timer = setInterval(() => {
    sample();
    checkpoint();
  }, 100);
  timer.unref();
  process.once("exit", () => {
    clearInterval(timer);
    try {
      sample();
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeFileSync(capturePath, JSON.stringify(snapshot()), { flag: "wx", mode: 0o600 });
    } catch {
      process.stderr.write("Stop observation artifact unavailable\n");
    }
  });
}
const owner = Symbol.for("openclaw.benchmark.stop.observer");
const initialized: unknown = Reflect.get(globalThis, owner);
if (initialized === undefined) {
  const ready = observe();
  Reflect.set(globalThis, owner, ready);
  await ready;
} else {
  if (!(initialized instanceof Promise)) {
    throw new Error("Invalid Stop observer owner");
  }
  await initialized;
}
