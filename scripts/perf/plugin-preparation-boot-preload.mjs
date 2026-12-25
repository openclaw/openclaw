import fs, { appendFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import workerThreads from "node:worker_threads";

const key = "openclaw.plugin-preparation-boot";
const output = workerThreads.getEnvironmentData(key) ?? process.env.OPENCLAW_PLUGIN_BOOT_OUTPUT;
if (!output) {
  throw new Error("Plugin boot preload requires its isolated output directory");
}
workerThreads.setEnvironmentData(key, output);

// Count enumerated entries only in the selected fixture directory. Workers may exit
// before readiness, so publish their counts through one shared pair of counters.
const counterKey = key + ".entries";
const directory = new URL(import.meta.url).searchParams.get("directory");
const census =
  workerThreads.getEnvironmentData(counterKey) ??
  (directory ? { directory, entries: new Int32Array(new SharedArrayBuffer(8)) } : undefined);
const mainFileChecks = { total: 0, largestBatch: 0 };
if (census && workerThreads.isMainThread) {
  // The host can still walk the same tree after worker capture. A pending immediate
  // separates uninterrupted file checks from batches that let the event loop run.
  const prefix = census.directory + path.sep;
  let batch = 0;
  fs.lstatSync = new Proxy(fs.lstatSync, {
    apply(target, receiver, args) {
      if (typeof args[0] === "string" && args[0].startsWith(prefix)) {
        if (batch === 0) {
          setImmediate(() => {
            batch = 0;
          }).unref();
        }
        batch++;
        mainFileChecks.total++;
        mainFileChecks.largestBatch = Math.max(mainFileChecks.largestBatch, batch);
      }
      return Reflect.apply(target, receiver, args);
    },
  });
}
if (census) {
  workerThreads.setEnvironmentData(counterKey, census);
  const index = workerThreads.isMainThread ? 0 : 1;
  fs.readdirSync = new Proxy(fs.readdirSync, {
    apply(target, receiver, args) {
      const entries = Reflect.apply(target, receiver, args);
      if (args[0] === census.directory) {
        Atomics.add(census.entries, index, entries.length);
      }
      return entries;
    },
  });
}
const events = path.join(output, `workers-${process.pid}-${workerThreads.threadId}.jsonl`);
const record = (event) =>
  appendFileSync(
    events,
    `${JSON.stringify({ atNs: String(process.hrtime.bigint()), ...event })}\n`,
  );
const NativeWorker = workerThreads.Worker;
workerThreads.Worker = class extends NativeWorker {
  constructor(filename, options = {}) {
    super(filename, {
      ...options,
      execArgv:
        options.execArgv === undefined
          ? undefined
          : [...options.execArgv, "--import", import.meta.url],
    });
    const id = this.threadId;
    const script = options.eval ? "eval" : path.basename(String(filename));
    record({ kind: "create", id, script });
    this.once("exit", (code) => record({ kind: "exit", id, script, code }));
  }
};
syncBuiltinESMExports();

if (workerThreads.isMainThread) {
  const snapshot = () => ({
    pid: process.pid,
    atNs: String(process.hrtime.bigint()),
    mainFileChecks: census && mainFileChecks,
    directoryEntries: census && {
      main: Atomics.load(census.entries, 0),
      workers: Atomics.load(census.entries, 1),
    },
    processCpuMicros: process.cpuUsage(),
    mainThreadCpuMicros: process.threadCpuUsage(),
    memoryBytes: process.memoryUsage(),
    maxRssKiB: process.resourceUsage().maxRSS,
    maxRssSource: "process.resourceUsage().maxRSS; OS high-water RSS, macOS equivalent to VmHWM",
  });
  process.on("message", (message) => {
    if (message?.channel === key && message.action === "sample") {
      process.channel?.ref();
      process.send?.({ channel: key, snapshot: snapshot() }, () => process.channel?.unref());
    }
  });
  process.channel?.unref();
  process.on("exit", () => {
    writeFileSync(path.join(output, "gateway-exit.json"), JSON.stringify(snapshot(), null, 2));
  });
}
