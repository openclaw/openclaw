import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { parseHostCpu, readProcessFamilyRss, sdkWorkDeadline } from "./ci-sdk-window-measure.mjs";
export { processFamilyRss } from "./ci-sdk-window-measure.mjs";

/** @param {unknown} error */
export function sdkPhaseErrorStatus(error) {
  return error instanceof Error && "code" in error && error.code === "ETIMEDOUT" ? 124 : 125;
}

/** @param {string} phase @param {number} stripe */
export function sdkPhaseCommand(phase, stripe) {
  const central = phase === "scripts";
  const boundary = phase === "boundary-compile" || phase === "boundary-canary";
  const maximumStripe =
    central || ["key", "restore", "validate", "extensions"].includes(phase) ? 6 : 5;
  if (
    !Number.isInteger(stripe) ||
    stripe < 1 ||
    stripe > maximumStripe ||
    (central && stripe !== 6) ||
    (boundary && stripe !== 1)
  ) {
    throw new Error("SDK benchmark stripe does not match the native phase");
  }
  let bin = process.execPath;
  let args;
  let timeoutMs = 15 * 60_000;
  if (["key", "restore", "pack", "validate"].includes(phase)) {
    args = ["scripts/ci-sdk-declarations.mts", phase];
  } else if (phase === "prepare") {
    args = ["scripts/prepare-extension-package-boundary-artifacts.mts", "--mode=package-boundary"];
  } else if (phase === "core" || phase === "extensions") {
    args = [
      "--import",
      "tsx",
      "scripts/run-oxlint-shards.mts",
      `--only=${phase}`,
      ...(phase === "core"
        ? ["--split-core", `--core-stripe=${stripe}/5`]
        : [`--extension-stripe=${stripe}/6`]),
      "--threads=1",
    ];
  } else if (central) {
    bin = "pnpm";
    args = ["lint", "--only=scripts", "--threads=1"];
  } else if (boundary) {
    bin = "pnpm";
    args = ["run", `test:extensions:package-boundary:${phase.slice("boundary-".length)}`];
    timeoutMs = 40 * 60_000;
  } else {
    throw new Error(`Unknown SDK benchmark phase: ${phase}`);
  }
  return { bin, args, timeoutMs };
}

/** @param {string} text @param {{requireClean?:boolean}} [options] */
export function parsePhaseTime(text, options = {}) {
  const match = options.requireClean
    ? /^(\d+(?:\.\d+)?) (\d+(?:\.\d+)?) (\d+(?:\.\d+)?) (\d+)(?:\r?\n)?$/u.exec(text)
    : /^(\d+(?:\.\d+)?) (\d+(?:\.\d+)?) (\d+(?:\.\d+)?) (\d+)$/mu.exec(text);
  if (!match || (options.requireClean && match[0] !== text)) {
    throw new Error(
      options.requireClean
        ? "Successful SDK phase requires one clean GNU time record"
        : "Missing complete GNU time metrics for SDK phase",
    );
  }
  return {
    wallSeconds: Number(match[1]),
    cpuSeconds: Number(match[2]) + Number(match[3]),
    maxProcessRssBytes: Number(match[4]) * 1024,
  };
}

/** @param {Iterable<string> | AsyncIterable<string>} lines */
export async function countSdkOperations(lines) {
  const sdkEmits = [];
  let sdkFreshChecks = 0;
  let sdkRestores = 0;
  for await (const line of lines) {
    const emitted = /^\[plugin-sdk boundary dts\] emitted (\d+) files$/u.exec(line);
    if (emitted) {
      sdkEmits.push(Number(emitted[1]));
    }
    if (line === "[plugin-sdk boundary dts] fresh; skipping") {
      sdkFreshChecks++;
    }
    if (/^Prepared SDK restored and validated: \d+ files$/u.test(line)) {
      sdkRestores++;
    }
  }
  return { sdkEmits, sdkFreshChecks, sdkRestores };
}

/** @param {(bytes:Buffer)=>void} write */
export function createSdkLogCapture(write) {
  const pending = new Map();
  return {
    /** @param {"stdout"|"stderr"} stream @param {Buffer} chunk */
    push(stream, chunk) {
      const state = pending.get(stream) ?? { parts: [], bytes: 0 };
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf(10, start);
        const end = newline < 0 ? chunk.length : newline + 1;
        if (state.bytes + end - start > 16 * 1024 * 1024) {
          throw new Error("SDK native log line exceeds 16 MiB");
        }
        state.parts.push(chunk.subarray(start, end));
        state.bytes += end - start;
        if (newline >= 0) {
          write(Buffer.concat(state.parts, state.bytes));
          state.parts = [];
          state.bytes = 0;
        }
        start = end;
      }
      pending.set(stream, state);
    },
    finish() {
      let wroteTail = false;
      for (const state of pending.values()) {
        if (state.bytes > 0) {
          // EOF has no shared stream order; keep distinct partial lines distinct.
          if (wroteTail) {
            write(Buffer.from("\n"));
          }
          write(Buffer.concat(state.parts, state.bytes));
          wroteTail = true;
        }
      }
      pending.clear();
    },
  };
}

/** @param {string[]} args */
export async function measureSdkPhase(args) {
  const [phase, stripeText, sample] = args;
  const stripe = Number(stripeText);
  const command = sdkPhaseCommand(phase ?? "", stripe);
  if (args.length !== 3 || !/^[a-z0-9_-]{1,80}$/u.test(sample ?? "")) {
    throw new Error("Use --sdk-phase <phase> <stripe> <unique-sample-name>");
  }
  if (process.platform !== "linux") {
    throw new Error("SDK phase resource measurement requires Linux /proc and GNU time");
  }
  const root = fs.realpathSync.native(process.cwd());
  const sourceSha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  if (
    !/^[a-f0-9]{40}$/u.test(sourceSha) ||
    execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], {
      cwd: root,
      encoding: "utf8",
    }).trim()
  ) {
    throw new Error("SDK measurement requires a clean, committed workload checkout");
  }
  const lockSha256 = createHash("sha256")
    .update(fs.readFileSync(path.join(root, "pnpm-lock.yaml")))
    .digest("hex");
  const { runManagedCommand } = await import(
    pathToFileURL(path.join(root, "scripts/lib/managed-child-process.mts")).href
  );
  const { readProcessCgroupV2Snapshot, readProcessMemoryCapacity } = await import(
    pathToFileURL(path.join(root, "scripts/lib/process-memory.mts")).href
  );
  const cgroups = readProcessCgroupV2Snapshot({}, { includeMemoryDetails: true });
  const capacity = readProcessMemoryCapacity({});
  const output = path.join(root, ".artifacts/ci-sdk-benchmark", sample);
  let directory = root;
  for (const name of [".artifacts", "ci-sdk-benchmark", sample]) {
    directory = path.join(directory, name);
    const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) {
      throw new Error("SDK measurement output must stay in a regular checkout directory");
    }
    if (!stat) {
      fs.mkdirSync(directory, { mode: 0o700 });
    }
  }
  const logPath = path.join(output, `${phase}.log`);
  const timePath = path.join(output, `${phase}.time`);
  const metricsPath = path.join(output, `${phase}.json`);
  if ([logPath, timePath, metricsPath].some((file) => fs.existsSync(file))) {
    throw new Error("SDK phase already has output; use a new sample name");
  }
  const log = fs.openSync(logPath, "wx", 0o600);
  const logHash = createHash("sha256");
  let logBytes = 0;
  let sampledFamilyRssBytes = 0;
  let familySamples = 0;
  let monitorError;
  let executionError;
  let timer;
  let status;
  const abort = new AbortController();
  let startedAt;
  let finishedAt;
  let hostBefore;
  let hostAfter;
  let cgroupsBefore;
  let cgroupsAfter;
  let clockTicks;
  let resourceStartedAt;
  let resourceFinishedAt;
  let resourceFailure;
  const hasLeafCounters = (snapshot) => {
    const leaf = snapshot?.[0]?.counters;
    return (
      /^usage_usec \d+$/mu.test(leaf?.["cpu.stat"] ?? "") &&
      /^oom \d+$/mu.test(leaf?.["memory.events"] ?? "") &&
      /^oom_kill \d+$/mu.test(leaf?.["memory.events"] ?? "")
    );
  };
  const observeResources = () => {
    let cpu;
    let groups;
    try {
      cpu = parseHostCpu(fs.readFileSync("/proc/stat", "utf8"));
    } catch (error) {
      resourceFailure ??= String(error);
    }
    try {
      groups = readProcessCgroupV2Snapshot(
        {},
        { includeMemoryDetails: true, requireFullHierarchy: true },
      );
      if (!groups?.length) {
        resourceFailure ??= "Full cgroup hierarchy unavailable";
      } else if (!hasLeafCounters(groups)) {
        resourceFailure ??= "Required cgroup leaf counters unavailable";
      }
    } catch (error) {
      resourceFailure ??= String(error);
    }
    return { cpu, groups };
  };
  // A large stdout receipt can span pipe chunks while stderr emits telemetry.
  // Preserve each stream's complete lines rather than splicing those chunks.
  const capture = createSdkLogCapture((chunk) => {
    const written = fs.writeSync(log, chunk);
    logHash.update(chunk.subarray(0, written));
    logBytes += written;
    if (written !== chunk.byteLength) {
      throw new Error("SDK phase log write was incomplete");
    }
  });
  try {
    fs.writeFileSync(timePath, "", { flag: "wx", mode: 0o600 });
    const deadline = sdkWorkDeadline(root, sample);
    let remaining = deadline === undefined ? command.timeoutMs : deadline - Date.now();
    if (remaining <= 0) {
      throw Object.assign(new Error("SDK shared work deadline expired"), { code: "ETIMEDOUT" });
    }
    resourceStartedAt = new Date().toISOString();
    ({ cpu: hostBefore, groups: cgroupsBefore } = observeResources());
    remaining = deadline === undefined ? command.timeoutMs : deadline - Date.now();
    if (remaining <= 0) {
      throw Object.assign(new Error("SDK shared work deadline expired"), { code: "ETIMEDOUT" });
    }
    status = await runManagedCommand({
      bin: "/usr/bin/time",
      args: ["-f", "%e %U %S %M", "-o", timePath, command.bin, ...command.args],
      cwd: root,
      env: { ...process.env, LC_ALL: "C" },
      stdio: ["ignore", "pipe", "pipe"],
      requireProcessTreeExit: true,
      timeoutMs: Math.min(command.timeoutMs, remaining),
      signal: abort.signal,
      onReady(child) {
        const pid = child.pid;
        if (!pid || !child.stdout || !child.stderr) {
          monitorError = new Error("SDK measurement child is missing its PID or capture pipes");
          abort.abort(monitorError);
          return;
        }
        startedAt = new Date().toISOString();
        child.once("exit", () => {
          finishedAt = new Date().toISOString();
          ({ cpu: hostAfter, groups: cgroupsAfter } = observeResources());
          resourceFinishedAt = new Date().toISOString();
        });
        const sampleMemory = () => {
          try {
            sampledFamilyRssBytes = Math.max(sampledFamilyRssBytes, readProcessFamilyRss(pid));
            familySamples++;
          } catch (error) {
            monitorError = error;
            abort.abort(error);
          }
        };
        const captureStream = (stream, chunk) => {
          try {
            capture.push(stream, chunk);
          } catch (error) {
            monitorError = error;
            abort.abort(error);
          }
        };
        child.stdout.on("data", (chunk) => captureStream("stdout", chunk));
        child.stderr.on("data", (chunk) => captureStream("stderr", chunk));
        sampleMemory();
        timer = setInterval(sampleMemory, 50);
      },
    });
  } catch (error) {
    executionError = error;
    status = sdkPhaseErrorStatus(error);
  } finally {
    clearInterval(timer);
    try {
      capture.finish();
    } catch (error) {
      monitorError ??= error;
    }
    fs.closeSync(log);
  }
  let timing;
  let timeBytes = 0;
  let timeSha256 = null;
  try {
    const bytes = fs.readFileSync(timePath);
    timeBytes = bytes.byteLength;
    timeSha256 = createHash("sha256").update(bytes).digest("hex");
    timing = parsePhaseTime(bytes.toString("utf8"), { requireClean: status === 0 });
  } catch {
    // A watchdog can terminate GNU time before it writes its terminal counters.
  }
  const operations = await countSdkOperations(
    createInterface({
      input: fs.createReadStream(logPath),
      crlfDelay: Infinity,
    }),
  );
  const receiptValid = phase !== "restore" || operations.sdkRestores === 1;
  const captureError = monitorError ?? executionError;
  const captureComplete = !captureError && Boolean(startedAt && finishedAt && timing);
  if (hostBefore || hostAfter) {
    try {
      clockTicks = Number(
        execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8", timeout: 5_000 }).trim(),
      );
      if (!Number.isSafeInteger(clockTicks) || clockTicks <= 0) {
        throw new Error("Invalid host clock ticks");
      }
    } catch (error) {
      clockTicks = undefined;
      resourceFailure ??= String(error);
    }
  }
  const exitStatus =
    status >= 124 ? status : !captureComplete ? 125 : status !== 0 ? status : !receiptValid ? 1 : 0;
  const metrics = {
    version: 1,
    sample,
    phase,
    stripe,
    status: exitStatus,
    nativeStatus: executionError ? null : status,
    receiptValid,
    logBytes,
    logSha256: logHash.digest("hex"),
    timeBytes,
    timeSha256,
    captureComplete,
    resourceCaptureComplete: Boolean(
      clockTicks &&
      hostBefore &&
      hostAfter &&
      resourceStartedAt &&
      resourceFinishedAt &&
      hasLeafCounters(cgroupsBefore) &&
      hasLeafCounters(cgroupsAfter),
    ),
    resourceFailure: resourceFailure ?? null,
    failure: captureError
      ? captureError instanceof Error
        ? captureError.message
        : typeof captureError === "string"
          ? captureError
          : "Unknown SDK capture failure"
      : captureComplete
        ? null
        : "Incomplete native process metrics",
    startedAt: startedAt ?? null,
    finishedAt: finishedAt ?? null,
    sourceSha,
    lockSha256,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpus: os.availableParallelism(),
    memoryBytes: os.totalmem(),
    memoryCapacityBytes: capacity.capacityBytes,
    memoryLimitBytes: capacity.limitBytes,
    memoryUnresolved: capacity.unresolved,
    cpuQuotas: cgroups?.map(({ counters }) => counters["cpu.max"]),
    memoryLimits: cgroups?.map(({ counters }) => counters["memory.max"]),
    load: os.loadavg(),
    ...(timing ?? { wallSeconds: null, cpuSeconds: null, maxProcessRssBytes: null }),
    sampledFamilyRssBytes,
    familySamples,
    sampleIntervalMs: 50,
    hostCpu: { clockTicks, before: hostBefore, after: hostAfter },
    cgroups: { before: cgroupsBefore, after: cgroupsAfter },
    resourceInterval: {
      startedAt: resourceStartedAt ?? null,
      finishedAt: resourceFinishedAt ?? null,
    },
    ...operations,
  };
  fs.writeFileSync(metricsPath, `${JSON.stringify(metrics)}\n`, { flag: "wx", mode: 0o600 });
  await new Promise((resolve, reject) => {
    process.stdout.write(`CI_SDK_PHASE ${JSON.stringify(metrics)}\n`, (error) =>
      error ? reject(new Error("Could not write SDK phase metrics", { cause: error })) : resolve(),
    );
  });
  if (!captureComplete) {
    console.error("SDK native process capture is incomplete");
  }
  if (!metrics.resourceCaptureComplete) {
    console.error("SDK resource counters are incomplete");
  }
  if (!receiptValid) {
    console.error("SDK restore benchmark requires one native validated restore receipt");
  }
  return exitStatus;
}
