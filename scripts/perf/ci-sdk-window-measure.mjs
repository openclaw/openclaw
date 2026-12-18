import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const CACHE_REVISION = "55cc8345863c7cc4c66a329aec7e433d2d1c52a9";
const SCHEMA = "openclaw-ci-sdk-window.v1";
export const SDK_MEMORY_BYTES = 15 * 1024 ** 3;
const SDK_RUNNER_UNIT = "hosted-compute-agent.service";
export const SDK_RUNNER_GROUP = `/system.slice/${SDK_RUNNER_UNIT}`;

/** @param {string} root @param {string} sample @param {NodeJS.ProcessEnv} [env] */
export function sdkWorkDeadline(root, sample, env = process.env) {
  if (
    env.GITHUB_REPOSITORY !== "openclaw/openclaw" ||
    env.GITHUB_WORKFLOW !== "CI Planner Benchmark" ||
    !["sdk-producer", "sdk-consumer", "sdk-root"].includes(env.GITHUB_JOB ?? "")
  ) {
    return undefined;
  }
  const matchesJob =
    env.GITHUB_JOB === "sdk-root"
      ? ["baseline", "candidate"].includes(env.SDK_VARIANT ?? "") &&
        ["cold", "warm"].some((cohort) => sample === `root-${env.SDK_VARIANT}-${cohort}`)
      : sdkBudgetSampleMatchesJob(env, sample);
  if (!matchesJob) {
    throw new Error("Invalid companion deadline sample");
  }
  const file = path.join(root, ".artifacts/ci-sdk-benchmark", sample, "deadline.txt");
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 32) {
    throw new Error("Invalid SDK work deadline");
  }
  const deadline = Number(fs.readFileSync(file, "utf8").trim());
  if (!Number.isSafeInteger(deadline) || deadline <= 0) {
    throw new Error("Invalid SDK work deadline");
  }
  return deadline;
}
/** @typedef {{pid:number,ppid:number,startTicks:string,comm:string,rssBytes:number,cacheOperation?:"restore"|"save",cgroup?:string}} ProcessRow */
/** @typedef {{pid:number,startTicks:string,exe:string}} RunnerRoot */
/** @typedef {{rows:ProcessRow[],rootExe:string,bootId:string,hostCpu:Record<string,number>,cgroups:unknown,swapMax?:string}} WindowObservation */
/** @typedef {{operation:"restore"|"save",pid:number,startTicks:string,firstSeenAt:string,lastSeenAt:string,cgroup?:string}} CacheObservation */
const CPU_FIELDS = ["user", "nice", "system", "idle", "iowait", "irq", "softirq", "steal"];

/** @param {string} name */
export function isNodeProcessName(name) {
  return name === "MainThread" || /^node(?:\d+)?$/u.test(name);
}

/** @param {string} raw */
export function parseProcessStat(raw) {
  const end = raw.lastIndexOf(")");
  const start = raw.indexOf("(");
  const fields = raw
    .slice(end + 2)
    .trim()
    .split(/\s+/u);
  const ppid = Number(fields[1]);
  const startTicks = fields[19];
  if (
    start < 0 ||
    end <= start ||
    !Number.isSafeInteger(ppid) ||
    ppid < 0 ||
    !/^\d+$/u.test(startTicks ?? "")
  ) {
    throw new Error("Malformed Linux process identity");
  }
  return { ppid, startTicks, comm: raw.slice(start + 1, end) };
}

/** @template {{pid:number,ppid:number}} T @param {T[]} rows @param {number} rootPid @returns {T[]} */
export function processFamily(rows, rootPid) {
  const family = new Set([rootPid]);
  let previous;
  do {
    previous = family.size;
    for (const row of rows) {
      if (family.has(row.ppid)) {
        family.add(row.pid);
      }
    }
  } while (family.size !== previous);
  return rows.filter((row) => family.has(row.pid));
}

/** @param {{pid:number, ppid:number, rssBytes:number}[]} rows @param {number} rootPid */
export function processFamilyRss(rows, rootPid) {
  return processFamily(rows, rootPid).reduce((sum, row) => sum + row.rssBytes, 0);
}

/** @param {string} commandLine */
export function cacheOperation(commandLine) {
  const pattern = new RegExp(
    `/_actions/actions/cache/${CACHE_REVISION}/dist/(restore|save)-only/index\\.js$`,
    "u",
  );
  for (const arg of commandLine.split("\0")) {
    const match = arg.startsWith("/") ? pattern.exec(path.posix.normalize(arg)) : null;
    if (match) {
      return match[1] === "restore" ? "restore" : "save";
    }
  }
  return undefined;
}

/** @param {string} raw */
export function parseHostCpu(raw) {
  const first = raw.split("\n")[0];
  if (!first?.startsWith("cpu ")) {
    throw new Error("Missing aggregate Linux CPU counters");
  }
  const values = first.trim().split(/\s+/u).slice(1, 9).map(Number);
  if (values.length !== 8 || values.some((value) => !Number.isSafeInteger(value) || value < 0)) {
    throw new Error("Malformed aggregate Linux CPU counters");
  }
  return Object.fromEntries(CPU_FIELDS.map((name, index) => [name, values[index]]));
}

/** @param {string} procRoot */
export function readProcessRows(procRoot = "/proc") {
  /** @type {ProcessRow[]} */
  const rows = [];
  for (const name of fs.readdirSync(procRoot).filter((entry) => /^\d+$/u.test(entry))) {
    try {
      const identity = parseProcessStat(fs.readFileSync(path.join(procRoot, name, "stat"), "utf8"));
      const status = fs.readFileSync(path.join(procRoot, name, "status"), "utf8");
      rows.push({
        pid: Number(name),
        ...identity,
        rssBytes: Number(/^VmRSS:\s+(\d+)\s+kB$/mu.exec(status)?.[1] ?? 0) * 1024,
      });
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        ["ENOENT", "ESRCH"].includes(String(error.code))
      ) {
        continue;
      }
      throw error;
    }
  }
  return rows;
}

/** @param {number} rootPid */
export function readProcessFamilyRss(rootPid) {
  return processFamilyRss(readProcessRows(), rootPid);
}

/** @param {ReturnType<typeof readProcessRows>} rows @param {number} pid @param {(pid:number)=>string} readExe */
export function findRunnerRoot(rows, pid, readExe) {
  const seen = new Set();
  let ancestorPid = pid;
  while (ancestorPid > 0 && !seen.has(ancestorPid)) {
    seen.add(ancestorPid);
    const row = rows.find((item) => item.pid === ancestorPid);
    if (!row) {
      break;
    }
    if (row.comm === "Runner.Worker" && path.basename(readExe(ancestorPid)) === "Runner.Worker") {
      return { pid: ancestorPid, startTicks: row.startTicks, exe: "Runner.Worker" };
    }
    ancestorPid = row.ppid;
  }
  throw new Error("SDK window monitor requires a verified Runner.Worker ancestor");
}

/** @param {ReturnType<typeof readProcessRows>} rows @param {number} pid @param {(pid:number)=>string} readExe @param {(pid:number)=>string} readGroup */
export function sdkBudgetRoot(rows, pid, readExe, readGroup) {
  const root = findRunnerRoot(rows, pid, readExe);
  if (
    rows.filter((row) => row.comm === "Runner.Worker").length !== 1 ||
    readGroup(root.pid).trim() !== `0::${SDK_RUNNER_GROUP}` ||
    readGroup(pid).trim() !== `0::${SDK_RUNNER_GROUP}`
  ) {
    throw new Error("SDK budget requires one Worker in the disposable hosted runner unit");
  }
  return root;
}

/** @param {Record<string,string>} original @param {Record<string,string>} current @param {boolean} [prepared] */
export function sdkBudgetRestoreProperties(original, current, prepared = false) {
  const applied = { MemoryMax: String(SDK_MEMORY_BYTES), MemorySwapMax: "0" };
  for (const key of Object.keys(applied)) {
    if (
      !/^(?:infinity|\d+)$/u.test(original[key] ?? "") ||
      (current[key] !== applied[key] && (prepared || current[key] !== original[key]))
    ) {
      throw new Error("SDK budget settings changed outside this task");
    }
  }
  return { MemoryMax: original.MemoryMax, MemorySwapMax: original.MemorySwapMax };
}

/** @param {NodeJS.ProcessEnv} env @param {string} sample */
export function sdkBudgetSampleMatchesJob(env, sample) {
  const job = env.GITHUB_JOB;
  if (job === "sdk-cold" || job === "sdk-warm") {
    return /^[1-5]$/u.test(env.SDK_STRIPE ?? "") && sample === `${job}-${env.SDK_STRIPE}`;
  }
  if (job === "sdk-producer") {
    return env.SDK_STRIPE === "1" && sample === "sdk-producer-1";
  }
  if (job === "sdk-consumer") {
    const consumer = env.SDK_CONSUMER;
    return (
      (consumer === "central" || consumer === "boundary") &&
      (env.SDK_COHORT === "absent" || env.SDK_COHORT === "exact") &&
      env.SDK_STRIPE === (consumer === "central" ? "6" : "1") &&
      sample === `sdk-consumer-${consumer}-${env.SDK_COHORT}`
    );
  }
  return false;
}

/** @param {string[]} args */
export async function runSdkBudget(args) {
  const [command, sample] = args;
  if (
    args.length !== 2 ||
    !["prepare", "release"].includes(command ?? "") ||
    !/^[a-z0-9_-]{1,80}$/u.test(sample ?? "") ||
    process.platform !== "linux" ||
    process.env.GITHUB_ACTIONS !== "true" ||
    process.env.RUNNER_ENVIRONMENT !== "github-hosted" ||
    process.env.GITHUB_REPOSITORY !== "openclaw/openclaw" ||
    process.env.GITHUB_RUN_ATTEMPT !== "1" ||
    process.env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    process.env.GITHUB_WORKFLOW !== "CI Planner Benchmark" ||
    !process.env.GITHUB_WORKFLOW_REF?.startsWith(
      "openclaw/openclaw/.github/workflows/ci-planner-benchmark.yml@refs/heads/",
    ) ||
    !sdkBudgetSampleMatchesJob(process.env, sample)
  ) {
    throw new Error("SDK budget requires an original canonical GitHub-hosted benchmark job");
  }
  const rootPath = fs.realpathSync.native(process.cwd());
  let directory = rootPath;
  for (const part of [".artifacts", "ci-sdk-benchmark", sample]) {
    directory = path.join(directory, part);
    if (!fs.existsSync(directory)) {
      fs.mkdirSync(directory, { mode: 0o700 });
    }
    privateDirectory(directory);
  }
  const receiptPath = path.join(directory, "budget.txt");
  const groupPath = `/sys/fs/cgroup${SDK_RUNNER_GROUP}`;
  const context = () => {
    const root = sdkBudgetRoot(
      readProcessRows(),
      process.pid,
      (pid) => fs.readlinkSync(`/proc/${pid}/exe`),
      (pid) => fs.readFileSync(`/proc/${pid}/cgroup`, "utf8"),
    );
    const properties = Object.fromEntries(
      execFileSync(
        "systemctl",
        ["show", SDK_RUNNER_UNIT, "--property=ActiveState,ControlGroup,MemoryMax,MemorySwapMax"],
        { encoding: "utf8", timeout: 10_000 },
      )
        .trim()
        .split("\n")
        .map((line) => {
          const split = line.indexOf("=");
          return [line.slice(0, split), line.slice(split + 1)];
        }),
    );
    if (properties.ActiveState !== "active" || properties.ControlGroup !== SDK_RUNNER_GROUP) {
      throw new Error("SDK budget runner unit identity is unavailable");
    }
    const kernel = Object.fromEntries(
      ["memory.max", "memory.swap.max", "memory.current", "memory.swap.current", "cpu.max"].map(
        (name) => [name, fs.readFileSync(path.join(groupPath, name), "utf8").trim()],
      ),
    );
    if (
      kernel["memory.max"] !==
        (properties.MemoryMax === "infinity" ? "max" : properties.MemoryMax) ||
      kernel["memory.swap.max"] !==
        (properties.MemorySwapMax === "infinity" ? "max" : properties.MemorySwapMax)
    ) {
      throw new Error("SDK runner manager and kernel limits disagree");
    }
    return { root, properties, kernel };
  };
  const before = context();
  const sameRoot = (other) =>
    other.root.pid === before.root.pid && other.root.startTicks === before.root.startTicks;
  let receipt;
  if (command === "prepare") {
    assertAbsent(receiptPath);
    if (
      !["MemoryMax", "MemorySwapMax"].every((key) =>
        /^(?:infinity|\d+)$/u.test(before.properties[key] ?? ""),
      ) ||
      (before.kernel["memory.max"] !== "max" &&
        Number(before.kernel["memory.max"]) < SDK_MEMORY_BYTES) ||
      Number(before.kernel["memory.current"]) >= SDK_MEMORY_BYTES ||
      before.kernel["memory.swap.current"] !== "0"
    ) {
      throw new Error("SDK budget cannot raise a tighter limit or cap an already pressured runner");
    }
    receipt = {
      version: 1,
      sample,
      runId: process.env.GITHUB_RUN_ID,
      job: process.env.GITHUB_JOB,
      before,
    };
  } else {
    const stat = fs.lstatSync(receiptPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16 * 1024) {
      throw new Error("Invalid SDK budget receipt");
    }
    receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    if (
      receipt.version !== 1 ||
      receipt.sample !== sample ||
      receipt.runId !== process.env.GITHUB_RUN_ID ||
      receipt.job !== process.env.GITHUB_JOB ||
      !sameRoot(receipt.before) ||
      receipt.before.kernel["cpu.max"] !== before.kernel["cpu.max"] ||
      !["MemoryMax", "MemorySwapMax"].every((key) =>
        /^(?:infinity|\d+)$/u.test(receipt.before.properties[key] ?? ""),
      )
    ) {
      throw new Error("SDK budget receipt does not belong to this job");
    }
  }
  const values =
    command === "prepare"
      ? { MemoryMax: String(SDK_MEMORY_BYTES), MemorySwapMax: "0" }
      : sdkBudgetRestoreProperties(
          receipt.before.properties,
          before.properties,
          process.env.SDK_BUDGET_PREPARED === "true",
        );
  const admitted = context();
  if (!sameRoot(admitted) || admitted.kernel["cpu.max"] !== before.kernel["cpu.max"]) {
    throw new Error("SDK budget Worker changed before effect");
  }
  if (command === "release") {
    if (
      process.env.SDK_BUDGET_PREPARED === "true" &&
      !fs.existsSync(path.join(directory, "budget-applied.txt"))
    ) {
      throw new Error("Successful SDK budget setup has no applied receipt");
    }
    sdkBudgetRestoreProperties(
      receipt.before.properties,
      admitted.properties,
      process.env.SDK_BUDGET_PREPARED === "true",
    );
  } else if (
    admitted.properties.MemoryMax !== before.properties.MemoryMax ||
    admitted.properties.MemorySwapMax !== before.properties.MemorySwapMax ||
    Number(admitted.kernel["memory.current"]) >= SDK_MEMORY_BYTES ||
    admitted.kernel["memory.swap.current"] !== "0"
  ) {
    throw new Error("SDK budget memory settings or usage changed before effect");
  }
  if (command === "prepare") {
    fs.writeFileSync(receiptPath, JSON.stringify(receipt) + "\n", { flag: "wx", mode: 0o600 });
  }
  execFileSync(
    "sudo",
    [
      "-n",
      "systemctl",
      "set-property",
      "--runtime",
      SDK_RUNNER_UNIT,
      `MemoryMax=${values.MemoryMax}`,
      `MemorySwapMax=${values.MemorySwapMax}`,
    ],
    { timeout: 10_000 },
  );
  const after = context();
  const kernelLimit = (value) => (value === "infinity" ? "max" : value);
  if (
    !sameRoot(after) ||
    after.kernel["cpu.max"] !== before.kernel["cpu.max"] ||
    after.properties.MemoryMax !== values.MemoryMax ||
    after.properties.MemorySwapMax !== values.MemorySwapMax ||
    after.kernel["memory.max"] !== kernelLimit(values.MemoryMax) ||
    after.kernel["memory.swap.max"] !== kernelLimit(values.MemorySwapMax)
  ) {
    fs.writeFileSync(
      path.join(directory, `budget-${command}-failed.txt`),
      JSON.stringify(after) + "\n",
      {
        flag: "wx",
        mode: 0o600,
      },
    );
    throw new Error("SDK budget enforcement or restoration failed");
  }
  let capacityBytes;
  if (command === "prepare") {
    const { readProcessMemoryCapacity } = await import(
      pathToFileURL(path.join(rootPath, "scripts/lib/process-memory.mts")).href
    );
    capacityBytes = readProcessMemoryCapacity({}).capacityBytes;
    if (capacityBytes !== SDK_MEMORY_BYTES) {
      throw new Error(`SDK effective memory budget differs: ${capacityBytes ?? "unknown"}`);
    }
  }
  // The original receipt is immutable: even failed readback must leave undo data intact.
  fs.writeFileSync(
    path.join(directory, `budget-${command === "prepare" ? "applied" : "restored"}.txt`),
    JSON.stringify({ ...after, ...(command === "prepare" ? { capacityBytes } : {}) }) + "\n",
    { flag: "wx", mode: 0o600 },
  );
  console.log(
    `SDK budget ${command === "prepare" ? "applied" : "restored"}: ${values.MemoryMax} bytes; swap=${values.MemorySwapMax}`,
  );
  return 0;
}

/** @param {string} root @param {string} sample @param {string} socketRoot */
export function windowPaths(root, sample, socketRoot) {
  if (!/^[a-z0-9_-]{1,80}$/u.test(sample)) {
    throw new Error("Invalid SDK window sample");
  }
  const key = createHash("sha256").update(`${root}\0${sample}`).digest("hex").slice(0, 20);
  const directory = path.join(socketRoot, `sdk-window-${key}`);
  const socket = path.join(directory, "ipc");
  if (Buffer.byteLength(socket) > 100) {
    throw new Error("SDK monitor socket path is too long");
  }
  return {
    directory,
    socket,
    output: path.join(root, ".artifacts/ci-sdk-benchmark", sample, "window.json"),
  };
}

/** @param {string} file */
function assertAbsent(file) {
  if (fs.lstatSync(file, { throwIfNoEntry: false })) {
    throw new Error("SDK window output or socket already exists");
  }
}

/** @param {string} directory */
function privateDirectory(directory) {
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.()) {
    throw new Error("SDK window directory must be owned and regular");
  }
}

/**
 * @param {{sample:string, sourceSha:string, harnessSha:string, root:RunnerRoot, paths:ReturnType<typeof windowPaths>, clockTicks:number, read:()=>WindowObservation, sampleIntervalMs?:number, deadlineMs?:number, image?:{os?:string,version?:string}}} options
 */
export async function monitorSdkWindow(options) {
  const { sample, sourceSha, harnessSha, root, paths, clockTicks, read, image } = options;
  const sampleIntervalMs = options.sampleIntervalMs ?? 50;
  const deadlineMs = options.deadlineMs ?? 45 * 60_000;
  if (
    !Number.isSafeInteger(clockTicks) ||
    clockTicks <= 0 ||
    deadlineMs <= 0 ||
    deadlineMs > 45 * 60_000
  ) {
    throw new Error("Invalid SDK monitor bounds");
  }
  privateDirectory(path.dirname(paths.directory));
  privateDirectory(path.dirname(paths.output));
  assertAbsent(paths.directory);
  assertAbsent(paths.output);
  fs.mkdirSync(paths.directory, { mode: 0o700 });
  const cpuBefore = process.cpuUsage();
  const startedAt = new Date().toISOString();
  const start = performance.now();
  /** @type {string[]} */
  const errors = [];
  /** @type {Map<string,CacheObservation>} */
  const cacheProcesses = new Map();
  /** @type {Set<import("node:net").Socket>} */
  const connections = new Set();
  let sampleCount = 0;
  let maxSampleGapMs = 0;
  let lastSample = start;
  let peakFamilyRssBytes = 0;
  let peakProcessRssBytes = 0;
  /** @type {WindowObservation | undefined} */
  let first;
  /** @type {WindowObservation | undefined} */
  let latest;
  /** @type {ReturnType<typeof setInterval> | undefined} */
  let interval;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let deadline;
  let bound = false;
  let settling = false;
  /** @type {(status:number)=>void} */
  let resolveResult = () => {};
  /** @type {Promise<number>} */
  const result = new Promise((resolve) => {
    resolveResult = resolve;
  });
  const sampleNow = () => {
    const snapshot = read();
    const current = snapshot.rows.find((row) => row.pid === root.pid);
    if (
      !current ||
      current.startTicks !== root.startTicks ||
      path.basename(snapshot.rootExe) !== root.exe
    ) {
      throw new Error("SDK runner identity changed or disappeared");
    }
    if (first && snapshot.bootId !== first.bootId) {
      throw new Error("SDK runner boot identity changed");
    }
    if (snapshot.swapMax !== "0") {
      first ??= snapshot;
      latest = snapshot;
      throw new Error(
        `SDK window observed an unknown or enabled swap limit: ${snapshot.swapMax ?? "unknown"}`,
      );
    }
    const family = processFamily(snapshot.rows, root.pid);
    const at = performance.now();
    maxSampleGapMs = Math.max(maxSampleGapMs, at - lastSample);
    lastSample = at;
    sampleCount++;
    peakFamilyRssBytes = Math.max(
      peakFamilyRssBytes,
      family.reduce((sum, row) => sum + row.rssBytes, 0),
    );
    peakProcessRssBytes = Math.max(peakProcessRssBytes, ...family.map((row) => row.rssBytes));
    for (const row of family) {
      if (!row.cacheOperation) {
        continue;
      }
      const key = `${row.pid}:${row.startTicks}`;
      const observed = cacheProcesses.get(key);
      const atIso = new Date().toISOString();
      if (observed) {
        observed.lastSeenAt = atIso;
      } else {
        if (cacheProcesses.size >= 32) {
          throw new Error("Unexpected SDK cache process count");
        }
        cacheProcesses.set(key, {
          operation: row.cacheOperation,
          pid: row.pid,
          startTicks: row.startTicks,
          firstSeenAt: atIso,
          lastSeenAt: atIso,
          cgroup: row.cgroup,
        });
      }
    }
    first ??= snapshot;
    latest = snapshot;
  };
  const server = net.createServer((connection) => {
    connections.add(connection);
    connection.setTimeout(5_000, () => connection.destroy());
    connection.on("close", () => connections.delete(connection));
    connection.on("error", () => connection.destroy());
    let request = "";
    connection.on("data", (chunk) => {
      request += chunk.toString("utf8");
      if (request.length > 64) {
        connection.destroy();
        return;
      }
      if (!request.endsWith("\n")) {
        return;
      }
      if (request === "ready\n" && !settling) {
        connection.end(`${JSON.stringify({ schema: SCHEMA, event: "ready", sample, root })}\n`);
      } else if (request === "stop\n" && !settling) {
        void finish(0, connection);
      } else {
        connection.destroy();
      }
    });
  });
  /** @param {number} initialStatus @param {import("node:net").Socket} [connection] */
  const finish = async (initialStatus, connection) => {
    let status = initialStatus;
    if (settling) {
      return;
    }
    settling = true;
    clearInterval(interval);
    clearTimeout(deadline);
    try {
      sampleNow();
    } catch (error) {
      errors.push(String(error));
      status = 125;
    }
    const finishedAt = new Date().toISOString();
    let delta;
    if (first && latest) {
      const before = first.hostCpu;
      const after = latest.hostCpu;
      delta = Object.fromEntries(
        CPU_FIELDS.map((name) => {
          const firstValue = before[name];
          const lastValue = after[name];
          return [
            name,
            typeof firstValue === "number" && typeof lastValue === "number"
              ? lastValue - firstValue
              : Number.NaN,
          ];
        }),
      );
      // Linux iowait can decrease; only the reported active/steal totals need monotonic counters.
      if (
        Object.entries(delta).some(
          ([name, value]) =>
            !Number.isFinite(value) || (name !== "idle" && name !== "iowait" && value < 0),
        )
      ) {
        errors.push("Host CPU counters decreased");
        status = 125;
      }
    } else {
      errors.push("SDK window has no complete observations");
      status = 125;
    }
    for (const other of connections) {
      if (other !== connection) {
        other.destroy();
      }
    }
    if (server.listening) {
      server.close();
    }
    try {
      if (bound && fs.existsSync(paths.socket)) {
        fs.unlinkSync(paths.socket);
      }
      fs.rmdirSync(paths.directory);
    } catch (error) {
      errors.push(String(error));
      status = 125;
    }
    const used = process.cpuUsage(cpuBefore);
    const report = {
      schema: SCHEMA,
      sample,
      sourceSha,
      harnessSha,
      startedAt,
      finishedAt,
      status,
      timedOut: status === 124,
      root,
      sampleCount,
      sampleIntervalMs,
      maxSampleGapMs,
      peakFamilyRssBytes,
      peakProcessRssBytes,
      monitorCpuSeconds: (used.user + used.system) / 1e6,
      elapsedSeconds: (performance.now() - start) / 1000,
      cacheProcesses: [...cacheProcesses.values()],
      hostCpu: {
        scope: "whole-host-including-background",
        clockTicks,
        bootId: first?.bootId,
        before: first?.hostCpu,
        after: latest?.hostCpu,
        delta,
      },
      cgroups: {
        scope: "observed-hierarchy-not-summed",
        before: first?.cgroups,
        after: latest?.cgroups,
      },
      memorySwapMax: { before: first?.swapMax, after: latest?.swapMax },
      image,
      errors,
    };
    try {
      const json = `${JSON.stringify(report)}\n`;
      if (Buffer.byteLength(json) > 2 * 1024 * 1024) {
        throw new Error("SDK window report exceeds 2 MiB");
      }
      fs.writeFileSync(paths.output, json, { flag: "wx", mode: 0o600 });
    } catch (error) {
      errors.push(String(error));
      status = 125;
    }
    if (connection) {
      connection.once("error", () => resolveResult(125));
      connection.end(
        `${JSON.stringify({ schema: SCHEMA, event: "complete", sample, status })}\n`,
        () => resolveResult(status),
      );
    } else {
      resolveResult(status);
    }
  };
  try {
    sampleNow();
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(paths.socket, () => {
        bound = true;
        resolve(undefined);
      });
    });
    server.on("error", (error) => {
      errors.push(String(error));
      void finish(125);
    });
    interval = setInterval(() => {
      try {
        sampleNow();
      } catch (error) {
        errors.push(String(error));
        void finish(125);
      }
    }, sampleIntervalMs);
    deadline = setTimeout(() => {
      errors.push("SDK window deadline expired");
      void finish(124);
    }, deadlineMs);
    return await result;
  } catch (error) {
    errors.push(String(error));
    await finish(125);
    return await result;
  }
}

/** @param {ReturnType<typeof windowPaths>} paths @param {string} sample @param {"ready"|"stop"} command @returns {Promise<{schema:string,event:string,sample:string,status?:number,root?:RunnerRoot}>} */
export async function requestSdkWindow(paths, sample, command) {
  const expires = performance.now() + 5_000;
  do {
    try {
      return await new Promise((resolve, reject) => {
        const socket = net.createConnection(paths.socket);
        let response = "";
        socket.setTimeout(5_000, () =>
          socket.destroy(new Error("SDK monitor acknowledgement timed out")),
        );
        socket.on("connect", () => socket.write(`${command}\n`));
        socket.on("data", (chunk) => {
          response += chunk.toString("utf8");
          if (response.length > 2048) {
            socket.destroy(new Error("Oversized SDK monitor acknowledgement"));
          }
        });
        socket.once("error", reject);
        socket.once("end", () => {
          try {
            const value = JSON.parse(response);
            if (
              value.schema !== SCHEMA ||
              value.sample !== sample ||
              value.event !== (command === "ready" ? "ready" : "complete") ||
              (command === "stop" && value.status !== 0)
            ) {
              throw new Error("Invalid or failed SDK monitor acknowledgement");
            }
            resolve(value);
          } catch (error) {
            reject(
              error instanceof Error ? error : new Error("Invalid SDK monitor acknowledgement"),
            );
          }
        });
      });
    } catch (error) {
      if (
        command !== "ready" ||
        performance.now() >= expires ||
        !(error instanceof Error) ||
        !("code" in error) ||
        !["ENOENT", "ECONNREFUSED"].includes(String(error.code))
      ) {
        throw error;
      }
      await delay(20);
    }
  } while (performance.now() < expires);
  throw new Error("SDK monitor did not become ready");
}

/** @param {string[]} args */
export async function runSdkWindow(args) {
  const [command, sample] = args;
  if (args.length !== 2 || !["watch", "ready", "stop"].includes(command ?? "") || !sample) {
    throw new Error("Use --sdk-window <watch|ready|stop> <sample>");
  }
  if (process.platform !== "linux") {
    throw new Error("SDK window measurement requires Linux");
  }
  const rootPath = fs.realpathSync.native(process.cwd());
  if (!process.env.RUNNER_TEMP) {
    throw new Error("SDK window requires RUNNER_TEMP");
  }
  privateDirectory(process.env.RUNNER_TEMP);
  const socketRoot = fs.realpathSync.native(process.env.RUNNER_TEMP);
  const paths = windowPaths(rootPath, sample, socketRoot);
  let directory = rootPath;
  for (const name of [".artifacts", "ci-sdk-benchmark", sample]) {
    directory = path.join(directory, name);
    privateDirectory(directory);
  }
  if (command !== "watch") {
    await requestSdkWindow(paths, sample, command);
    return 0;
  }
  const sourceSha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: rootPath,
    encoding: "utf8",
  }).trim();
  const harnessRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const harnessSha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: harnessRoot,
    encoding: "utf8",
  }).trim();
  if (![sourceSha, harnessSha].every((sha) => /^[a-f0-9]{40}$/u.test(sha))) {
    throw new Error("Invalid SDK source identity");
  }
  if (
    execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], {
      cwd: rootPath,
      encoding: "utf8",
    }).trim()
  ) {
    throw new Error("SDK window requires a clean committed workload");
  }
  const root = findRunnerRoot(readProcessRows(), process.pid, (pid) =>
    fs.readlinkSync(`/proc/${pid}/exe`),
  );
  const { readProcessCgroupV2Snapshot } = await import(
    pathToFileURL(path.join(rootPath, "scripts/lib/process-memory.mts")).href
  );
  const clockTicks = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim());
  const read = () => {
    const rows = readProcessRows();
    for (const row of processFamily(rows, root.pid)) {
      if (!isNodeProcessName(row.comm)) {
        continue;
      }
      try {
        const operation = cacheOperation(fs.readFileSync(`/proc/${row.pid}/cmdline`, "utf8"));
        if (operation) {
          Object.assign(row, {
            cacheOperation: operation,
            cgroup: fs.readFileSync(`/proc/${row.pid}/cgroup`, "utf8").trim(),
          });
        }
      } catch (error) {
        if (
          error instanceof Error &&
          "code" in error &&
          ["ENOENT", "ESRCH"].includes(String(error.code))
        ) {
          continue;
        }
        throw error;
      }
    }
    return {
      rows,
      rootExe: fs.readlinkSync(`/proc/${root.pid}/exe`),
      bootId: fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
      hostCpu: parseHostCpu(fs.readFileSync("/proc/stat", "utf8")),
      cgroups: readProcessCgroupV2Snapshot(
        {},
        { includeMemoryDetails: true, requireFullHierarchy: true },
      ),
      swapMax: fs.readFileSync(`/sys/fs/cgroup${SDK_RUNNER_GROUP}/memory.swap.max`, "utf8").trim(),
    };
  };
  const deadline = sdkWorkDeadline(rootPath, sample);
  return monitorSdkWindow({
    sample,
    sourceSha,
    harnessSha,
    root,
    paths,
    clockTicks,
    read,
    ...(deadline === undefined
      ? {}
      : {
          deadlineMs: Math.max(1, deadline - Date.now()),
        }),
    image: { os: process.env.ImageOS, version: process.env.ImageVersion },
  });
}
