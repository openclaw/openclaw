// Local synthetic Gateway census. No product hooks, paths, arguments or file contents are logged.
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import { Session } from "node:inspector/promises";
import Module, { createRequire, syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { getHeapStatistics } from "node:v8";
import { isMainThread } from "node:worker_threads";

if (isMainThread && process.env.OPENCLAW_SYNC_FS_PROBE_PORT) {
  const port = Number(process.env.OPENCLAW_SYNC_FS_PROBE_PORT);
  delete process.env.OPENCLAW_SYNC_FS_PROBE_PORT;
  assert(process.env.OPENCLAW_STATE_DIR, "Use an isolated synthetic state directory");
  Error.stackTraceLimit = 30;
  let active;
  let nested = 0;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  const loop = monitorEventLoopDelay({ resolution: 1 });
  const records = new Map();
  const timingOnly = process.env.OPENCLAW_SYNC_FS_PROBE_MODE === "timing";
  const directoryCensus = process.env.OPENCLAW_SYNC_FS_DIRECTORY_CENSUS === "1";
  const taskKey = Symbol.for("openclaw.mainThreadTask");
  const metadataPaths = new Map();
  let censusObserver;
  let inspector;
  const category = (file) => {
    if (typeof file === "number") {
      return "fd";
    }
    if (typeof file !== "string") {
      return "other";
    }
    if (file === process.env.OPENCLAW_STATE_DIR) {
      return "state-root";
    }
    if (file.endsWith("/openclaw-agent.sqlite")) {
      return "agent-db";
    }
    if (file.endsWith("/gateway.state.lock")) {
      return "gateway-lock";
    }
    if (/[/\\]state\.[^/\\]+\.lock$/u.test(file)) {
      return "state-lock";
    }
    if (file.includes("/.openclaw/sandbox-skills/skills/")) {
      return "skills-tree";
    }
    if (file.includes("/credentials/")) {
      return "credential-file";
    }
    return "other";
  };
  function observe(name, args, invoke) {
    if (!active || nested) {
      return invoke();
    }
    const task = directoryCensus
      ? (globalThis[taskKey]?.observer?.currentName() ?? globalThis[taskKey]?.context.getStore())
      : undefined;
    const target = args[0];
    const fileCategory = category(target);
    const stack = new Error().stack.split("\n").slice(3).join("\n");
    const key = `${name}:${fileCategory}:${task ?? ""}\n${stack}`;
    let row = records.get(key);
    if (!row) {
      row = {
        name,
        category: fileCategory,
        kind: name.startsWith("fs-safe.native.") ? "native-dispatch" : "synchronous-api",
        stack,
        task,
        count: 0,
        totalMs: 0,
        maxMs: 0,
      };
      records.set(key, row);
    }
    const start = performance.now();
    nested++;
    try {
      if (active.delayMs && !active.injected && stack.includes(active.match)) {
        active.injected = true;
        Atomics.wait(sleeper, 0, 0, active.delayMs);
      }
      if (directoryCensus) {
        if (
          /^fs\.(?:mkdir|mkdtemp|opendir|readdir|rmdir|dirRead|dirClose)Sync$/u.test(name) ||
          name === "fs-safe.native.mkdirBeneath" ||
          name === "fs-safe.native.createTempDirectoryBeneath" ||
          ((name === "fs.openSync" || name === "fs-safe.native.openBeneath") &&
            typeof args[name === "fs.openSync" ? 1 : 2] === "number" &&
            Boolean(args[name === "fs.openSync" ? 1 : 2] & fs.constants.O_DIRECTORY))
        ) {
          row.directoryCount = (row.directoryCount ?? 0) + 1;
        } else if (
          typeof target === "string" &&
          /^fs\.(?:(?:exists|access|open)Sync|realpathSync(?:\.native)?)$/u.test(name)
        ) {
          const paths = metadataPaths.get(row) ?? new Map();
          const pathname = path.resolve(target);
          paths.set(pathname, (paths.get(pathname) ?? 0) + 1);
          metadataPaths.set(row, paths);
        }
      }
      const result = invoke();
      if (directoryCensus && /^fs\.[fl]?statSync$/u.test(name) && result?.isDirectory()) {
        row.directoryCount = (row.directoryCount ?? 0) + 1;
      }
      return result;
    } finally {
      nested--;
      const elapsed = performance.now() - start;
      row.count++;
      row.totalMs += elapsed;
      row.maxMs = Math.max(row.maxMs, elapsed);
    }
  }
  function wrap(owner, name, label) {
    if (timingOnly) {
      return;
    }
    const original = owner[name];
    owner[name] = new Proxy(original, {
      apply(target, receiver, args) {
        return observe(label, args, () => Reflect.apply(target, receiver, args));
      },
      construct(target, args, newTarget) {
        return observe(label, args, () => Reflect.construct(target, args, newTarget));
      },
    });
  }
  for (const name of Object.keys(fs)) {
    if (name.endsWith("Sync") && typeof fs[name] === "function") {
      wrap(fs, name, `fs.${name}`);
    }
  }
  const readFile = fsp.readFile;
  if (!timingOnly) {
    fsp.readFile = async function (...args) {
      const sample = active;
      if (sample?.delayMs && !sample.injected && new Error().stack.includes(sample.match)) {
        sample.injected = true;
        await delay(sample.delayMs);
      }
      return Reflect.apply(readFile, this, args);
    };
  }
  wrap(fs.realpathSync, "native", "fs.realpathSync.native");
  if (directoryCensus) {
    wrap(fs.Dir.prototype, "readSync", "fs.dirReadSync");
    wrap(fs.Dir.prototype, "closeSync", "fs.dirCloseSync");
  }
  const require = createRequire(import.meta.url);
  wrap(require("node:sqlite"), "DatabaseSync", "sqlite.DatabaseSync");
  // Native entrypoints are dispatch counts, not synchronous syscall evidence:
  // even unsuffixed methods such as sha256File can enqueue asynchronous work.
  // eslint-disable-next-line no-underscore-dangle -- Intercept native addon exports before fs-safe captures them.
  const load = Module._load;
  const instrumented = new WeakSet();
  // eslint-disable-next-line no-underscore-dangle -- This opt-in census must observe native calls that bypass node:fs.
  Module._load = function (specifier, ...args) {
    const exports = Reflect.apply(load, this, [specifier, ...args]);
    if (
      /^@openclaw\/fs-safe-(?:darwin|linux|win32|freebsd)/u.test(specifier) &&
      exports &&
      typeof exports === "object" &&
      !instrumented.has(exports)
    ) {
      instrumented.add(exports);
      for (const name of Object.keys(exports)) {
        if (typeof exports[name] === "function" && !name.endsWith("Async")) {
          wrap(exports, name, `fs-safe.native.${name}`);
        }
      }
    }
    return exports;
  };
  syncBuiltinESMExports();
  const server = http.createServer((request, response) => {
    void handleProbe(request, response).catch((/** @type {unknown} */ error) => {
      response.statusCode = 500;
      response.end(String(error));
    });
  });
  async function handleProbe(request, response) {
    const url = new URL(request.url, "http://localhost");
    if (url.pathname === "/start") {
      if (directoryCensus) {
        const observer = globalThis[taskKey]?.observer;
        assert(observer, "Directory census requires the Gateway main-thread task observer");
        if (censusObserver !== observer) {
          censusObserver = observer;
          const run = observer.run;
          observer.run = function (name, ...args) {
            if (active && name === "reply.run_agent_turn") {
              active.sawAgentTurn = true;
            }
            return Reflect.apply(run, this, [name, ...args]);
          };
        }
      }
      if (url.searchParams.get("allocations") === "1") {
        inspector = new Session();
        inspector.connect();
        await inspector.post("HeapProfiler.startSampling", {
          samplingInterval: 32768,
          includeObjectsCollectedByMajorGC: true,
          includeObjectsCollectedByMinorGC: true,
        });
      }
      records.clear();
      metadataPaths.clear();
      loop.reset();
      loop.enable();
      active = {
        start: performance.now(),
        cpu: process.cpuUsage(),
        thread: process.threadCpuUsage(),
        allocatedBytes: getHeapStatistics().total_allocated_bytes,
        delayMs: Number(url.searchParams.get("delayMs") ?? 0),
        match: url.searchParams.get("match") ?? "",
        injected: false,
        sawAgentTurn: false,
      };
      response.end("ok");
    } else if (url.pathname === "/stop" && active) {
      const measured = active;
      active = undefined;
      loop.disable();
      const metrics = {
        runtime: process.version,
        elapsedMs: performance.now() - measured.start,
        cpu: process.cpuUsage(measured.cpu),
        threadCpu: process.threadCpuUsage(measured.thread),
        loopP99Ms: loop.percentile(99) / 1e6,
        loopMaxMs: loop.max / 1e6,
      };
      for (const [row, paths] of metadataPaths) {
        for (const [pathname, count] of paths) {
          const stat = await fsp.stat(pathname).catch(() => undefined);
          if (stat?.isDirectory()) {
            row.directoryCount = (row.directoryCount ?? 0) + count;
          } else if (!stat) {
            row.unclassifiedCount = (row.unclassifiedCount ?? 0) + count;
          }
        }
      }
      const allocatedNow = getHeapStatistics().total_allocated_bytes;
      let allocatedBytes =
        typeof allocatedNow === "number" && typeof measured.allocatedBytes === "number"
          ? allocatedNow - measured.allocatedBytes
          : undefined;
      let allocationSource = allocatedBytes === undefined ? undefined : "main-isolate-counter";
      if (inspector) {
        const { profile } = await inspector.post("HeapProfiler.stopSampling");
        const sum = (node) => node.selfSize + node.children.reduce((n, child) => n + sum(child), 0);
        allocatedBytes = sum(profile.head);
        allocationSource = "main-isolate-sampled";
        inspector.disconnect();
        inspector = undefined;
      }
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          ...metrics,
          allocatedBytes,
          allocationSource,
          injected: measured.injected,
          ...(directoryCensus ? { sawAgentTurn: measured.sawAgentTurn } : {}),
          records: [...records.values()].toSorted((a, b) => b.totalMs - a.totalMs),
        }),
      );
    } else {
      response.statusCode = 404;
      response.end();
    }
  }
  server.listen(port, "127.0.0.1");
  server.unref();
}
