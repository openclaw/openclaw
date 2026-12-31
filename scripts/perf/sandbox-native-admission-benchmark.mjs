/// <reference lib="esnext.disposable" />
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { constants, createReadStream, existsSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs, promisify } from "node:util";
import { applyMockOpenAiModelConfig } from "../e2e/lib/fixtures/mock-openai-config.mjs";
import { parseJsonOutputValues } from "../e2e/lib/json-output.mjs";
import { stopProcessGroup } from "../e2e/lib/stop-process-group.mjs";
import {
  resolveSandboxBenchmarkDockerSocket,
  verifySandboxBenchmarkDockerDaemon,
} from "./sandbox-benchmark-docker.mjs";
import {
  assertSandboxBenchmarkPreparationLog,
  assertSandboxUpgradeRegistration,
  getSandboxBenchmarkDistribution as stats,
  getSandboxBenchmarkEngineFailures,
  getSandboxBenchmarkPreparationOutcome,
  getSandboxEngineOperation,
  getSandboxIdleChatOverlaps,
  getSandboxIdleEligibleNames,
  getSandboxPreparedEngineRegressions,
  readSandboxEngineCommands,
  readSandboxUpgradeBuildInfo,
  SANDBOX_IDLE_STOP_MS,
  SANDBOX_MAX_IDLE_STOPS_PER_PASS,
  waitForSandboxBenchmarkProcess,
  withSandboxChatEngineActivity,
} from "./sandbox-workspace-upgrade-integrity.mjs";

const { values } = parseArgs({
  options: {
    before: { type: "string" },
    after: { type: "string" },
    "before-sha256": { type: "string" },
    "after-sha256": { type: "string" },
    backend: { type: "string", default: "podman" },
    layout: { type: "string", default: "legacy" },
    "docker-daemon-id": { type: "string" },
    "docker-data-root": { type: "string" },
    "sandbox-image-archive": { type: "string" },
    "sandbox-image-sha256": { type: "string" },
    "sandbox-image-id": { type: "string" },
    stable: { type: "string", default: "2026.12.16" },
    pairs: { type: "string", default: "5" },
    sandboxes: { type: "string", default: "85" },
    managed: { type: "string", default: "67" },
    entries: { type: "string", default: "3779" },
    repetitions: { type: "string", default: "3" },
    "sandbox-image": { type: "string", default: "localhost/openclaw-sandbox:trixie-slim" },
    output: { type: "string" },
    retain: { type: "boolean", default: false },
    "upgrade-only": { type: "boolean", default: false },
    "shared-upgrade": { type: "boolean", default: false },
  },
});
assert.equal(process.platform, "linux");
assert(["docker", "podman"].includes(values.backend));
assert(["legacy", "current"].includes(values.layout));
const backend = values.backend;
const fixtureArm = values.layout === "current" ? "after" : "stable";
assert(!values["shared-upgrade"] || values.layout === "legacy");
let dockerHost = process.env.DOCKER_HOST;
if (backend === "docker") {
  dockerHost = `unix://${await resolveSandboxBenchmarkDockerSocket(dockerHost)}`;
  assert(values["sandbox-image-archive"]);
}
assert(process.getuid() !== 0, "Use a disposable unprivileged Linux user");
assert(values.before && values.after && values.output);
assert.match(values.stable, /^\d{4}\.\d{1,2}\.\d{1,2}(?:-[a-z0-9.-]+)?$/u);
const number = (name, min = 1) => {
  const n = Number(values[name]);
  assert(Number.isSafeInteger(n) && n >= min, `Invalid --${name}`);
  return n;
};
const pairs = number("pairs");
const count = number("sandboxes");
const managed = number("managed");
const entries = number("entries");
const repetitions = number("repetitions");
assert(managed <= count && entries >= count);
assert(
  !values["upgrade-only"] || values["shared-upgrade"],
  "Upgrade-only proof requires --shared-upgrade",
);
const output = path.resolve(values.output);
assert(!existsSync(output));
const cancellation = new AbortController();
const requestCancellation = () =>
  cancellation.abort(new Error("Native admission measurement interrupted"));
process.once("SIGINT", requestCancellation);
process.once("SIGTERM", requestCancellation);
let cleaningUp = false;
let disposeStore;
await using task = {
  root: await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-native-admission-")),
  async [Symbol.asyncDispose]() {
    cleaningUp = true;
    if (values.retain) {
      return;
    }
    await disposeStore?.();
    await fs.rm(this.root, { recursive: true, force: true });
  },
};
const root = task.root;
const data = path.join(root, "data");
const proof = path.join(root, "proof");
const snapshot = path.join(root, "snapshot");
const runtime = path.join(root, "runtime");
const engineHome = path.join(root, "engine-home");
for (const dir of [data, proof, runtime, engineHome, path.join(proof, "bin")]) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
}
const prefix = `ocna-${randomUUID().slice(0, 8)}-`;
const token = randomUUID();
const realEngine = execFileSync("which", [backend], {
  encoding: "utf8",
  env: { PATH: process.env.PATH },
}).trim();
const engineArgs = backend === "podman" ? ["--remote=false"] : ["--host", dockerHost];
const env = {
  HOME: engineHome,
  USER: os.userInfo().username,
  TMPDIR: root,
  LANG: "C.UTF-8",
  CI: "1",
  XDG_RUNTIME_DIR: runtime,
  XDG_CONFIG_HOME: path.join(engineHome, ".config"),
  XDG_DATA_HOME: path.join(engineHome, ".local/share"),
  XDG_CACHE_HOME: path.join(engineHome, ".cache"),
  OPENCLAW_HOME: data,
  OPENCLAW_STATE_DIR: path.join(data, "state"),
  OPENCLAW_CONFIG_PATH: path.join(data, "state/openclaw.json"),
  OPENCLAW_GATEWAY_TOKEN: token,
  OPENAI_API_KEY: "synthetic-local-provider",
  OPENCLAW_SKIP_CHANNELS: "1",
  OPENCLAW_SKIP_STARTUP_MODEL_PREWARM: "1",
  OPENCLAW_SKIP_CRON: "1",
  OPENCLAW_DISABLE_BONJOUR: "1",
  OPENCLAW_ALLOW_OLDER_BINARY_DESTRUCTIVE_ACTIONS: "1",
  OPENCLAW_PATH_BOOTSTRAPPED: "1",
  PATH: `${path.join(proof, "bin")}:${process.env.PATH}`,
};
if (backend === "docker") {
  env.DOCKER_HOST = dockerHost;
}
const storageRoot = path.join(engineHome, "storage");
const storageRunRoot = path.join(runtime, "storage");
if (backend === "podman") {
  const userBus = `/run/user/${process.getuid()}/bus`;
  assert((await fs.stat(userBus).catch(() => null))?.isSocket(), "Podman needs a systemd user bus");
  env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${userBus}`;
  env.CONTAINERS_CONF = path.join(engineHome, "containers.conf");
  env.CONTAINERS_STORAGE_CONF = path.join(engineHome, "storage.conf");
  await fs.writeFile(env.CONTAINERS_CONF, "[engine]\nremote=false\n");
  await fs.writeFile(
    env.CONTAINERS_STORAGE_CONF,
    `[storage]\ndriver="overlay"\nrunroot=${JSON.stringify(storageRunRoot)}\ngraphroot=${JSON.stringify(storageRoot)}\nrootless_storage_path=${JSON.stringify(storageRoot)}\n`,
  );
}
const run = (bin, args, options = {}) => {
  if (!cleaningUp) {
    cancellation.signal.throwIfAborted();
  }
  return execFileSync(bin, args, {
    env,
    encoding: "utf8",
    timeout: 600_000,
    maxBuffer: 32 * 1024 * 1024,
    ...options,
  });
};
const execute = (bin, args, options = {}) =>
  promisify(execFile)(bin, args, {
    env,
    encoding: "utf8",
    timeout: 600_000,
    maxBuffer: 32 * 1024 * 1024,
    signal: cleaningUp ? undefined : cancellation.signal,
    ...options,
  }).then((x) => x.stdout);
const engine = (args) => run(realEngine, [...engineArgs, ...args]);
const engineInfo =
  backend === "docker"
    ? await verifySandboxBenchmarkDockerDaemon(
        engine,
        values["docker-daemon-id"],
        values["docker-data-root"],
      )
    : JSON.parse(engine(["info", "--format", "json"]));
async function assertPrivatePodmanStore(info, graphRoot = storageRoot, runRoot = storageRunRoot) {
  assert.equal(info.host.security.rootless, true);
  assert.equal(await fs.realpath(info.store.graphRoot), await fs.realpath(graphRoot));
  assert.equal(await fs.realpath(info.store.runRoot), await fs.realpath(runRoot));
}
if (backend === "podman") {
  await assertPrivatePodmanStore(engineInfo);
  assert.equal(engine(["ps", "-aq", "--no-trunc"]).trim(), "", "Test engine must be empty");
  disposeStore = async () => {
    await assertPrivatePodmanStore(JSON.parse(engine(["info", "--format", "json"])));
    engine(["system", "reset", "--force"]);
  };
  assert.equal(engineInfo.host.cgroupManager, "systemd", "Podman needs systemd cgroups");
  assert.equal(engineInfo.host.cgroupVersion, "v2", "Rootless Podman needs cgroups v2");
}
const json = (text) => {
  const results = parseJsonOutputValues(text);
  assert(results.length, "Missing JSON output");
  return results.at(-1);
};
const record = async (value) => {
  const row = JSON.stringify(value);
  await fs.appendFile(output, row + "\n");
  console.log(row);
};
const digest = async (file) => {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(file)) {
    hash.update(bytes);
  }
  return hash.digest("hex");
};
const freePort = async () => {
  const s = createServer();
  await new Promise((resolve, reject) => {
    s.once("error", reject);
    s.listen(0, "127.0.0.1", resolve);
  });
  const port = s.address().port;
  await new Promise((resolve) => {
    s.close(resolve);
  });
  return port;
};
const port = await freePort();
const mockPort = await freePort();
const packages = {};
for (const arm of ["before", "after"]) {
  const archive = path.resolve(values[arm]);
  assert.match(values[`${arm}-sha256`] ?? "", /^[a-f0-9]{64}$/u);
  const sha256 = await digest(archive);
  assert.equal(sha256, values[`${arm}-sha256`]);
  packages[arm] = {
    archive,
    sha256,
    identity: readSandboxUpgradeBuildInfo(archive, run),
  };
}
assert.notEqual(packages.before.identity.commit, packages.after.identity.commit);
const shim = `#!/usr/bin/env node
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
const prefix = ${JSON.stringify(engineArgs)};
const forwarded = ${JSON.stringify(backend)} === 'docker' && args[0] === prefix[0] && args[1] === prefix[1]
  ? args.slice(2)
  : args;
const operation = (${getSandboxEngineOperation.toString()})(args);
const id = randomUUID();
const measured = fs.existsSync(${JSON.stringify(path.join(proof, "measure"))});
const append = event => fs.appendFileSync(${JSON.stringify(path.join(proof, "commands.jsonl"))}, JSON.stringify({id,...event})+'\\n');
const startedAtMs = performance.timeOrigin + performance.now();
if (measured) append({operation,args,trace:process.env.OPENCLAW_NATIVE_ADMISSION_TRACE,startedAtMs});
const result = spawnSync(${JSON.stringify(realEngine)}, [...prefix, ...forwarded], { stdio: 'inherit' });
if (measured) append({finishedAtMs:performance.timeOrigin+performance.now(),code:result.status});
if (result.error) process.stderr.write(String(result.error));
process.exit(result.status ?? 1);
`;
await fs.writeFile(path.join(proof, `bin/${backend}`), shim, { mode: 0o700 });
const roots = {};
const [npmMajor, npmMinor] = run("npm", ["--version"]).trim().split(".").map(Number);
assert(Number.isSafeInteger(npmMajor) && Number.isSafeInteger(npmMinor), "Invalid npm version");
const needsNpmApproval = npmMajor > 11 || (npmMajor === 11 && npmMinor >= 16);
for (const arm of ["stable", "before", "after"]) {
  const install = path.join(root, `npm-${arm}`);
  const identity = arm === "stable" ? "openclaw" : `file:${packages[arm].archive}`;
  assert(
    !needsNpmApproval || !identity.includes(","),
    "npm cannot approve a package path containing commas",
  );
  run(
    "npm",
    [
      "install",
      "--global",
      "--prefix",
      install,
      "--no-audit",
      "--no-fund",
      ...(needsNpmApproval ? [`--allow-scripts=${identity}`] : []),
      arm === "stable" ? `openclaw@${values.stable}` : packages[arm].archive,
    ],
    { stdio: "inherit", cwd: root },
  );
  roots[arm] = path.join(install, "lib/node_modules/openclaw");
  for (const marker of [".openclaw-lifecycle-pending", "dist/openclaw-install-guard"]) {
    assert(!existsSync(path.join(roots[arm], marker)), `Package lifecycle is pending: ${arm}`);
  }
  if (arm !== "stable") {
    assert.deepEqual(
      JSON.parse(readFileSync(path.join(roots[arm], "dist/build-info.json"))),
      packages[arm].identity,
    );
  }
}
process.env = { ...env };
const stableRequire = createRequire(path.join(roots.stable, "package.json"));
const { GatewayClient } = await import(
  pathToFileURL(stableRequire.resolve("openclaw/plugin-sdk/gateway-runtime")).href
);
let gateway;
let client;
let mock;
let cpuClock;
let cpuClockReader;
let cpuClockClosed;
let currentArm;
let gatewayTrace;
let gatewayLog;
let storeVerified = false;
const owned = new Set();
const samples = [];
const cli = (args) =>
  execute(process.execPath, [path.join(roots[currentArm], "openclaw.mjs"), ...args], {
    cwd: roots[currentArm],
  });
async function connect() {
  if (client) {
    return;
  }
  const ready = Promise.withResolvers();
  client = new GatewayClient({
    url: `ws://127.0.0.1:${port}`,
    token,
    deviceIdentity: null,
    clientName: "cli",
    mode: "cli",
    role: "operator",
    scopes: ["operator.admin"],
    onHelloOk: ready.resolve,
    onConnectError: ready.reject,
  });
  client.start();
  const timeout = setTimeout(
    () => ready.reject(new Error("Gateway RPC connection timed out")),
    30_000,
  );
  try {
    await ready.promise;
  } finally {
    clearTimeout(timeout);
  }
}
const rpc = async (method, params = {}) => {
  cancellation.signal.throwIfAborted();
  await connect();
  return await client.request(method, params, { timeoutMs: 600_000, signal: cancellation.signal });
};
const list = async () => json(await cli(["sandbox", "list", "--json"])).containers;
const inspect = (id) => JSON.parse(engine(["inspect", id]))[0];
const key = (i) => `agent:${i < managed ? "main" : "other"}:dashboard:native-admission-${i}`;
const activeKeys = Array.from({ length: Math.min(4, count) }, (_, i) => key(i));
async function spawnNode(label, args, options) {
  try {
    const child = spawn(process.execPath, args, options);
    await once(child, "spawn");
    return child;
  } catch (cause) {
    throw new Error(`Could not start ${label}`, { cause });
  }
}
async function start(arm, label) {
  currentArm = arm;
  gatewayTrace = randomUUID();
  const began = performance.now();
  const gatewayLabel = `Gateway ${arm} (${label})`;
  gatewayLog = path.join(proof, `${label}.log`);
  await using log = await fs.open(gatewayLog, "w");
  gateway = await spawnNode(
    gatewayLabel,
    [
      path.join(roots[arm], "openclaw.mjs"),
      "gateway",
      "run",
      "--port",
      String(port),
      "--allow-unconfigured",
    ],
    {
      cwd: roots[arm],
      env: { ...env, OPENCLAW_NATIVE_ADMISSION_TRACE: gatewayTrace },
      stdio: ["ignore", log.fd, log.fd],
      detached: true,
    },
  );
  await waitForSandboxBenchmarkProcess(
    gateway,
    async () => {
      const response = await fetch(`http://127.0.0.1:${port}/readyz`, {
        signal: AbortSignal.timeout(1_000),
      });
      await response.arrayBuffer();
      return response.ok;
    },
    gatewayLabel,
  );
  const readyMs = performance.now() - began;
  assert.equal(
    gatewayProcess().pid,
    gateway.pid,
    "Measured Gateway must own the foreground process",
  );
  return { readyMs, startedAt: began };
}
async function stop(child = gateway, requireCleanExit = false) {
  if (!child) {
    return;
  }
  try {
    if (child === gateway) {
      const connection = client;
      client = undefined;
      await connection?.stopAndWait({ timeoutMs: 5_000 });
    }
  } finally {
    await stopProcessGroup(child, {
      graceMs: 30_000,
      foreground: child === gateway,
      requireCleanExit,
    });
    if (child === gateway) {
      gateway = undefined;
    }
  }
}
function gatewayProcess() {
  const lock = JSON.parse(
    readFileSync(
      path.join(
        env.OPENCLAW_STATE_DIR,
        "tmp",
        `openclaw-${process.getuid()}`,
        "gateway.state.lock",
      ),
      "utf8",
    ),
  );
  assert.equal(lock.role, "gateway");
  assert.equal(lock.port, port);
  assert(Number.isSafeInteger(lock.pid) && lock.pid > 0);
  const proc = `/proc/${lock.pid}`;
  const stat = readFileSync(`${proc}/stat`, "utf8");
  const processStat = stat
    .slice(stat.lastIndexOf(")") + 2)
    .trim()
    .split(/\s+/u);
  assert.equal(Number(processStat[2]), gateway.pid, "Gateway process group changed");
  assert.equal(Number(processStat[19]), lock.startTime, "Gateway process identity changed");
  return lock;
}
async function gatewayResources() {
  const lock = gatewayProcess();
  const proc = `/proc/${lock.pid}`;
  const reply = await cpuClock.question(`${lock.pid}\n`, { signal: AbortSignal.timeout(5000) });
  const [processCpuNs, mainThreadCpuNs] = reply.split(" ").map(Number);
  assert(
    [processCpuNs, mainThreadCpuNs].every((value) => Number.isFinite(value) && value > 0),
    "Gateway CPU measurements require a POSIX process CPU clock and active Linux scheduler accounting",
  );
  const status = readFileSync(`${proc}/status`, "utf8");
  const rssMiB = Number(/^VmRSS:\s+(\d+)\s+kB$/mu.exec(status)?.[1]) / 1024;
  const peakRssMiB = Number(/^VmHWM:\s+(\d+)\s+kB$/mu.exec(status)?.[1]) / 1024;
  assert([rssMiB, peakRssMiB].every(Number.isFinite));
  return {
    processCpuMs: processCpuNs / 1e6,
    mainThreadCpuMs: mainThreadCpuNs / 1e6,
    rssMiB,
    peakRssMiB,
  };
}
async function turn(sessionKey, useSandbox = false) {
  const marker = useSandbox ? "OPENCLAW_E2E_DRAFTPROOF" : `update-verified-${randomUUID()}`;
  const started = await rpc("chat.send", {
    sessionKey,
    message: useSandbox
      ? `Run the sandbox command and reply with exactly: ${marker}`
      : `This is an OpenClaw update serving check. Do not use tools. Reply with exactly: ${marker}`,
    idempotencyKey: randomUUID(),
  });
  assert.equal(started.status, "started");
  assert.equal(typeof started.runId, "string");
  const settled = await rpc("agent.wait", { runId: started.runId, timeoutMs: 300_000 });
  assert.equal(settled.status, "ok", `${sessionKey}: ${JSON.stringify(settled)}`);
  if (useSandbox) {
    assert(settled.terminalReceipt?.successfulToolNames?.includes("exec"), "Sandbox exec failed");
  } else {
    assert.deepEqual(
      settled.terminalReceipt?.successfulToolNames ?? [],
      [],
      "Text-only turn used a tool",
    );
  }
  return marker;
}
async function verifyTurn(sessionKey, marker) {
  const history = await rpc("chat.history", { sessionKey, limit: 4 });
  const answer = history.messages?.findLast((message) => message.role === "assistant");
  const answerText =
    typeof answer?.content === "string"
      ? answer.content
      : (answer?.content ?? [])
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("");
  assert.equal(answerText.trim(), marker, "Missing final assistant response");
}
async function admitFixtureSession(sessionKey) {
  if (sessionKey.startsWith("agent:main:")) {
    await verifyTurn(sessionKey, await turn(sessionKey, true));
  } else {
    assert.equal((await rpc("projects.moveSessionOptions", { sessionKey })).available, true);
  }
}
const commands = () => readSandboxEngineCommands(path.join(proof, "commands.jsonl"));
const counts = (rows, duration = false) =>
  rows.reduce((result, row) => {
    result[row.operation] = (result[row.operation] ?? 0) + (duration ? row.ms : 1);
    return result;
  }, {});
const dockerOrphanChecks = (rows) =>
  rows.filter(
    (row) =>
      row.trace === gatewayTrace &&
      row.operation === "ps" &&
      row.code === 0 &&
      row.args.some((arg) => arg.startsWith("label=openclaw.streamStore=")),
  ).length;
const sandboxExecSucceeded = (rows, id) =>
  rows.some(
    (command) =>
      command.operation === "exec" &&
      command.code === 0 &&
      command.args.includes(id) &&
      command.args.includes("--env-file"),
  );
async function measuredFiles(sessionKey, expected) {
  const startedAtMs = performance.timeOrigin + performance.now();
  const began = performance.now();
  const response = await rpc("sessions.files.get", {
    sessionKey,
    path: path.basename(workspaceMarker(expected)),
  });
  const ms = performance.now() - began;
  const finishedAtMs = performance.timeOrigin + performance.now();
  assert.equal(response.file.content, expected.sessionKey);
  if (expected.workspaceSource !== "managed-worktree") {
    assert.equal(response.root, expected.workspaceDir);
  }
  return { startedAtMs, finishedAtMs, settledAtMs: finishedAtMs, ms };
}
async function waitForPreparations(offset, expectedCount, label) {
  let records = [];
  let log = "";
  await waitForSandboxBenchmarkProcess(
    gateway,
    () => {
      log = readFileSync(gatewayLog).subarray(offset).toString("utf8");
      records = log.match(/managed worktree preparation kind=sandbox [^\n]*\n/gu) ?? [];
      return records.length >= expectedCount;
    },
    label,
    180_000,
    { signal: cancellation.signal },
  );
  assert.equal(records.length, expectedCount, `${label}: unexpected number of preparation records`);
  const outcomes = records.map(getSandboxBenchmarkPreparationOutcome);
  assertSandboxBenchmarkPreparationLog(log, backend, label);
  return outcomes;
}
async function measured(name, sessionKey, expected, waitForPreparation = true) {
  await connect();
  const logOffset = waitForPreparation ? (await fs.stat(gatewayLog)).size : 0;
  const beforeResources = cpuClock && (await gatewayResources());
  const health = [];
  const sampling = { active: true };
  const sampler = (async () => {
    while (sampling.active) {
      const t = performance.now();
      try {
        const r = await fetch(`http://127.0.0.1:${port}/healthz`, {
          signal: AbortSignal.timeout(5000),
        });
        await r.arrayBuffer();
        health.push({ ms: performance.now() - t, ok: r.ok });
      } catch {
        health.push({ ms: performance.now() - t, ok: false });
      }
      await delay(100);
    }
  })();
  const startedAtMs = performance.timeOrigin + performance.now();
  const began = performance.now();
  let elapsedMs;
  let finishedAtMs;
  let afterResources;
  let marker;
  try {
    marker = await turn(sessionKey);
    elapsedMs = performance.now() - began;
    finishedAtMs = performance.timeOrigin + performance.now();
    sampling.active = false;
    afterResources = beforeResources && (await gatewayResources());
  } finally {
    sampling.active = false;
    await sampler;
  }
  assert(
    health.length > 0 && health.every((probe) => probe.ok),
    "Gateway health failed during admission",
  );
  let settledAtMs;
  let preparationOutcome;
  if (waitForPreparation) {
    [preparationOutcome] = await waitForPreparations(
      logOffset,
      1,
      `Gateway ${currentArm} waiting for ${name} sandbox preparation`,
    );
    settledAtMs = performance.timeOrigin + performance.now();
  }
  await verifyTurn(sessionKey, marker);
  const row = (await list()).find((entry) => entry.containerName === expected.name);
  assert(
    row && row.workspaceSource === "managed-worktree",
    "Managed-worktree registration missing",
  );
  assertSandboxUpgradeRegistration(row, expected);
  assert.equal(inspect(expected.name).Id, expected.id);
  assert(
    commands().some((command) => command.trace === gatewayTrace),
    "Gateway-side container trace missing",
  );
  return {
    name,
    sessionKey,
    startedAtMs,
    finishedAtMs,
    ...(settledAtMs !== undefined && { settledAtMs, preparationOutcome }),
    ms: elapsedMs,
    runtimeRefreshed: row.lastUsedAtMs >= startedAtMs,
    ...(afterResources && {
      processCpuMs: afterResources.processCpuMs - beforeResources.processCpuMs,
      mainThreadCpuMs: afterResources.mainThreadCpuMs - beforeResources.mainThreadCpuMs,
      rssMiB: afterResources.rssMiB,
      peakRssMiB: afterResources.peakRssMiB,
    }),
    health,
  };
}
const runtimeIds = () =>
  engine(["ps", "-aq", "--no-trunc"]).trim().split("\n").filter(Boolean).toSorted();
const assertInventory = (saved, retainedIds = []) =>
  assert.deepEqual(
    runtimeIds(),
    [...saved.map((row) => row.id), ...retainedIds].toSorted((left, right) =>
      left.localeCompare(right),
    ),
    "Run-owned container inventory changed",
  );
async function reset(saved) {
  assertInventory(saved);
  for (const x of saved) {
    if (inspect(x.id).State.Running) {
      engine(["stop", "--time", "2", x.id]);
    }
  }
  await fs.rm(data, { recursive: true, force: true });
  run("cp", ["-a", "--reflink=auto", snapshot, data]);
  for (const row of saved.filter((entry) => entry.running)) {
    engine(["start", row.id]);
  }
  return await refreshActive(saved);
}
async function refreshActive(saved) {
  let refreshStartedAtMs;
  let ready = false;
  try {
    await start(fixtureArm, `refresh-${randomUUID()}`);
    ready = true;
    refreshStartedAtMs = Date.now();
    for (const sessionKey of activeKeys) {
      await admitFixtureSession(sessionKey);
    }
  } finally {
    await stop(gateway, ready);
  }
  const rows = await list();
  for (const active of saved.filter((row) => row.running)) {
    const refreshed = rows.find((row) => row.containerName === active.name);
    assert(refreshed?.lastUsedAtMs >= refreshStartedAtMs, "Active runtime was not refreshed");
  }
  assertInventory(saved);
  return rows;
}
async function settleIdleSnapshot(saved, lastInactiveDeadline) {
  await delay(Math.max(0, lastInactiveDeadline - Date.now()), undefined, {
    signal: cancellation.signal,
  });
  let rows = await reset(saved);
  let eligible = getSandboxIdleEligibleNames(rows, Date.now());
  while (eligible.length) {
    rows = await refreshActive(saved);
    const remaining = getSandboxIdleEligibleNames(rows, Date.now());
    assert(remaining.length < eligible.length, "Fixture Gateway did not settle idle registrations");
    eligible = remaining;
  }
  await assertPreserved(saved);
  await fs.rm(snapshot, { recursive: true, force: true });
  run("cp", ["-a", "--reflink=auto", data, snapshot]);
}
const workspaceMarker = (row) => path.join(row.workspaceDir, `.native-admission-${row.id}`);
async function assertPreserved(saved, retainedIds = []) {
  assertInventory(saved, retainedIds);
  const rows = await list();
  for (const old of saved) {
    const current = inspect(old.name);
    assert.equal(current.Id, old.id, "Private runtime generation changed");
    assert.equal(current.State.Running, old.running, "Private runtime running state changed");
    const row = rows.find((x) => x.containerName === old.name);
    assert(row, "Private runtime registration disappeared");
    assertSandboxUpgradeRegistration(row, old);
    const marker = workspaceMarker(old);
    assert((await fs.lstat(marker)).isFile(), "Workspace marker changed type");
    assert.equal(await fs.readFile(marker, "utf8"), old.sessionKey, "Workspace file changed");
  }
  assert.equal(
    commands().filter((x) => x.operation === "export").length,
    0,
    "Unexpected container export",
  );
  return rows;
}
const failures = [];
try {
  await fs.mkdir(path.join(data, "state"), { recursive: true });
  await fs.mkdir(path.join(data, "state", "sandboxes"), { recursive: true });
  const config = {
    gateway: {
      mode: "local",
      bind: "loopback",
      auth: { mode: "token", token },
      controlUi: { enabled: false },
    },
    update: { checkOnStart: false },
    browser: { enabled: false },
    tools: { codeMode: false },
    agents: {
      ownership: "explicit",
      entries: {
        main: { workspace: path.join(data, "workspace-main") },
        other: { workspace: path.join(data, "workspace-other") },
      },
      defaults: {
        skipBootstrap: true,
        sandbox: {
          mode: "all",
          backend,
          scope: "session",
          workspaceAccess: "none",
          prune: { idleHours: 0, maxAgeDays: 0 },
          browser: { enabled: false },
          docker: {
            image: values["sandbox-image"],
            containerPrefix: prefix,
            network: "none",
            readOnlyRoot: false,
          },
        },
      },
    },
    worktreeAcceleration: false,
  };
  applyMockOpenAiModelConfig(config, { mockPort, modelRef: "openai/gpt-4.1" });
  await fs.writeFile(env.OPENCLAW_CONFIG_PATH, JSON.stringify(config), { mode: 0o600 });
  const mockServer = fileURLToPath(new URL("../e2e/mock-openai-server.mjs", import.meta.url));
  mock = await spawnNode("mock provider", [mockServer], {
    env: { ...env, MOCK_PORT: String(mockPort) },
    stdio: "ignore",
    detached: true,
  });
  await waitForSandboxBenchmarkProcess(
    mock,
    async () => {
      const response = await fetch(`http://127.0.0.1:${mockPort}/health`, {
        signal: AbortSignal.timeout(1_000),
      });
      await response.arrayBuffer();
      return response.status < 500;
    },
    "mock provider",
  );
  storeVerified = true;
  let imageArchiveSha256;
  if (values["sandbox-image-archive"]) {
    assert.match(values["sandbox-image-sha256"] ?? "", /^[a-f0-9]{64}$/u);
    assert.match(values["sandbox-image-id"] ?? "", /^sha256:[a-f0-9]{64}$/u);
    imageArchiveSha256 = await digest(values["sandbox-image-archive"]);
    assert.equal(imageArchiveSha256, values["sandbox-image-sha256"]);
    if (backend === "podman") {
      engine(["load", "--input", values["sandbox-image-archive"]]);
    }
  }
  const imageExists = () => {
    try {
      engine(["image", "inspect", values["sandbox-image"]]);
      return true;
    } catch {
      return false;
    }
  };
  if (!imageExists()) {
    assert(
      !values["sandbox-image-archive"],
      backend === "docker"
        ? "Preload the expected sandbox image on the dedicated Docker daemon"
        : "Image archive did not contain the expected tag",
    );
    engine([
      "build",
      "-t",
      values["sandbox-image"],
      "-f",
      path.resolve("scripts/docker/sandbox/Dockerfile"),
      process.cwd(),
    ]);
  }
  const inspectedImage = JSON.parse(engine(["image", "inspect", values["sandbox-image"]]))[0];
  const imageId = `sha256:${String(inspectedImage.Id ?? inspectedImage.ID).replace(/^sha256:/u, "")}`;
  if (values["sandbox-image-id"]) {
    assert.equal(imageId, values["sandbox-image-id"], "Unexpected sandbox image");
  }
  await record({
    type: "manifest",
    sandboxImage: { id: imageId, archiveSha256: imageArchiveSha256 },
    workloadSha256: await digest(fileURLToPath(import.meta.url)),
    before: packages.before.identity,
    after: packages.after.identity,
    packageDigests: { before: packages.before.sha256, after: packages.after.sha256 },
    stable: values.stable,
    pairs,
    count,
    managed,
    entries,
    repetitions,
    backend,
    layout: values.layout,
    fixtureArm,
    engine:
      backend === "podman"
        ? { host: engineInfo.host, store: engineInfo.store }
        : { id: engineInfo.ID, version: engineInfo.ServerVersion, root: engineInfo.DockerRootDir },
    cpus: os.availableParallelism(),
    memory: os.totalmem(),
    load: os.loadavg(),
    root,
  });
  await start(fixtureArm, "fixture");
  for (let i = 0; i < count; i++) {
    await rpc("sessions.create", {
      key: key(i),
      agentId: i < managed ? "main" : "other",
      ...(i < managed
        ? { message: "", worktree: true, worktreeSource: "empty" }
        : { worktree: false }),
    });
    await admitFixtureSession(key(i));
    if (i % 10 === 0) {
      console.log(JSON.stringify({ fixture: i + 1, count }));
    }
  }
  const rows = await list();
  assert.equal(rows.length, count);
  const saved = [];
  for (const row of rows) {
    const c = inspect(row.containerName);
    owned.add(c.Id);
    assert.doesNotMatch(c.Config.Labels["openclaw.configHash"], /^shared-workspace-v1:/u);
    saved.push({
      ...row,
      id: c.Id,
      name: row.containerName,
      running: false,
    });
  }
  const managedRows = saved.filter((row) => row.workspaceSource === "managed-worktree");
  assert.equal(managedRows.length, managed);
  const dataRoot = await fs.realpath(data);
  for (const row of saved) {
    const workspace = await fs.realpath(row.workspaceDir);
    assert(workspace.startsWith(`${dataRoot}${path.sep}`), "Workspace escaped the test state");
    await fs.writeFile(workspaceMarker(row), row.sessionKey, { flag: "wx" });
  }
  const runtimeFor = (sessionKey) => {
    const hash = createHash("sha256").update(sessionKey).digest("hex").slice(0, 32);
    const matches = saved.filter(
      (row) =>
        row.sessionKey.startsWith(
          `agent:${sessionKey.split(":")[1]}:required-session:${hash}:workspace:`,
        ) || row.sessionKey.startsWith(`${sessionKey}:workspace:`),
    );
    assert.equal(matches.length, 1, "Expected one runtime for the measured session");
    return matches[0];
  };
  for (let i = 0; i < entries; i++) {
    await fs.mkdir(
      path.join(data, "state", "sandboxes", `agent-fixture-${String(i).padStart(8, "0")}`),
      {
        recursive: true,
      },
    );
  }
  await stop(gateway, true);
  for (const x of saved) {
    if (inspect(x.id).State.Running) {
      engine(["stop", "--time", "2", x.id]);
    }
  }
  const active = activeKeys.map(runtimeFor);
  for (const x of active) {
    engine(["start", x.id]);
    x.running = true;
  }
  const snapshotRegistrations = await list();
  run("cp", ["-a", "--reflink=auto", data, snapshot]);
  await record({
    type: "fixture",
    backend,
    layout: values.layout,
    runtimeCount: saved.length,
    managedCount: managed,
    managedEntries: (await fs.readdir(path.join(data, "state", "sandboxes"))).length,
    running: saved.filter((x) => x.running).length,
  });
  if (!values["upgrade-only"]) {
    cpuClockReader = spawn(
      "python3",
      [
        "-I",
        "-u",
        "-c",
        `import ctypes, os, sys, time
libc = ctypes.CDLL(None)
for line in sys.stdin:
    pid = int(line)
    clock = ctypes.c_int()
    error = libc.clock_getcpuclockid(pid, ctypes.byref(clock))
    if error:
        raise OSError(error, os.strerror(error))
    try:
        with open(f"/proc/{pid}/schedstat", encoding="ascii") as status:
            main_ns = int(status.read().split()[0])
    except FileNotFoundError:
        main_ns = 0
    print(time.clock_gettime_ns(clock.value), main_ns)`,
      ],
      { env, stdio: ["pipe", "pipe", "inherit"] },
    );
    await once(cpuClockReader, "spawn");
    cpuClockClosed = once(cpuClockReader, "close");
    cpuClock = createInterface({ input: cpuClockReader.stdout, output: cpuClockReader.stdin });
  }
  const inactive = snapshotRegistrations.filter(
    (row) => !active.some((entry) => entry.name === row.containerName),
  );
  const lastInactiveDeadline = Math.max(
    0,
    ...inactive.map((row) => row.lastUsedAtMs + SANDBOX_IDLE_STOP_MS + 1),
  );
  const requireIdleWork =
    !values["upgrade-only"] &&
    pairs > 1 &&
    getSandboxIdleEligibleNames(inactive, lastInactiveDeadline).length >
      SANDBOX_MAX_IDLE_STOPS_PER_PASS;
  let excludedPairs = 0;
  for (let sample = requireIdleWork ? -1 : 0; sample < (values["upgrade-only"] ? 0 : pairs);) {
    const contention = sample < 0;
    if (contention) {
      await delay(Math.max(0, lastInactiveDeadline - Date.now()), undefined, {
        signal: cancellation.signal,
      });
    }
    const pair = [];
    let exclusion;
    for (const arm of ["before", "after"]) {
      const registrations = await reset(saved);
      const idleEligible = getSandboxIdleEligibleNames(registrations, Date.now());
      if (!contention && idleEligible.length) {
        exclusion = { arm, reason: "idle work would overlap ordinary chats", idleEligible };
        break;
      }
      if (pair.length && !isDeepStrictEqual(pair[0].idleEligible, idleEligible)) {
        exclusion = { arm, reason: "idle eligibility differs between arms", idleEligible };
        break;
      }
      await fs.writeFile(path.join(proof, "commands.jsonl"), "");
      await fs.writeFile(path.join(proof, "measure"), "");
      const { readyMs, startedAt } = await start(arm, `${arm}-${sample}`);
      const readyResources = await gatewayResources();
      const startupEngineWait = performance.now();
      if (!contention && backend === "docker") {
        await waitForSandboxBenchmarkProcess(
          gateway,
          () => dockerOrphanChecks(commands()) >= 2,
          `Gateway ${arm}-${sample} waiting for Docker startup orphan checks`,
        );
      }
      const startupEngineWaitMs = performance.now() - startupEngineWait;
      await connect();
      const measurementReadyMs = performance.now() - startedAt;
      const filesKey = key(managed < count ? managed : 0);
      const filesRuntime = runtimeFor(filesKey);
      const firstFiles = !contention && (await measuredFiles(filesKey, filesRuntime));
      const contentionOffset = contention ? (await fs.stat(gatewayLog)).size : 0;
      const first = await measured("first", key(0), runtimeFor(key(0)), !contention);
      const warmFiles = [];
      const warm = [];
      for (let n = 0; n < repetitions; n++) {
        warm.push(await measured("warm", key(0), runtimeFor(key(0)), !contention));
        if (!contention) {
          warmFiles.push(await measuredFiles(filesKey, filesRuntime));
        }
      }
      const load = os.loadavg();
      const idlePreparationOutcomes = contention
        ? await waitForPreparations(
            contentionOffset,
            warm.length + 1,
            `Gateway ${arm} waiting for idle-contention sandbox preparations`,
          )
        : undefined;
      const preparationFinishedAtMs = performance.timeOrigin + performance.now();
      await stop(gateway, true);
      assertSandboxBenchmarkPreparationLog(
        await fs.readFile(gatewayLog, "utf8"),
        backend,
        `Gateway ${arm}-${sample}`,
      );
      const eligibleAtEnd = getSandboxIdleEligibleNames(registrations, Date.now());
      const allCommands = commands().filter((command) => command.trace === gatewayTrace);
      if (!contention && backend === "docker") {
        assert.equal(
          dockerOrphanChecks(allCommands),
          2,
          "Additional Docker orphan checks overlapped ordinary chats",
        );
      }
      await fs.rm(path.join(proof, "measure"));
      const idleSettled = (await assertPreserved(saved))
        .filter(
          (entry) =>
            idleEligible.includes(entry.containerName) &&
            entry.idleStoppedAtLastUsedMs === entry.lastUsedAtMs &&
            entry.lastUsedAtMs ===
              registrations.find((row) => row.containerName === entry.containerName)?.lastUsedAtMs,
        )
        .map((entry) => entry.containerName)
        .toSorted();
      const row = {
        type: contention ? "idle-contention" : "sample",
        backend,
        layout: values.layout,
        arm,
        sample,
        idleEligible,
        idleSettled,
        ...(contention && {
          idleChatOverlaps: getSandboxIdleChatOverlaps(allCommands, idleSettled, [first, ...warm]),
          idlePreparationOutcomes,
          idleEngineFailures: getSandboxBenchmarkEngineFailures(
            allCommands,
            [{ startedAtMs: first.startedAtMs, settledAtMs: preparationFinishedAtMs }],
            true,
          ),
        }),
        readyMs,
        measurementReadyMs,
        readyResources,
        startupEngineWaitMs,
        ...(firstFiles && {
          firstFiles: withSandboxChatEngineActivity(firstFiles, allCommands),
          warmFiles: warmFiles.map((files) => withSandboxChatEngineActivity(files, allCommands)),
        }),
        first: withSandboxChatEngineActivity(first, allCommands),
        warm: warm.map((chat) => withSandboxChatEngineActivity(chat, allCommands)),
        allCounts: counts(allCommands),
        allOperationMs: counts(allCommands, true),
        allEngineMs: allCommands.reduce((total, command) => total + command.ms, 0),
        load,
      };
      pair.push(row);
      if (!isDeepStrictEqual(idleEligible, eligibleAtEnd)) {
        exclusion = { arm, reason: "idle eligibility changed during the arm", eligibleAtEnd };
        break;
      }
    }
    if (!exclusion && !isDeepStrictEqual(pair[0].idleSettled, pair[1].idleSettled)) {
      exclusion = { arm: "pair", reason: "settled idle work differs between arms" };
    }
    if (!exclusion && contention && !pair[0].idleSettled.length) {
      exclusion = { arm: "pair", reason: "no idle work settled during the contention probe" };
    }
    if (
      !exclusion &&
      contention &&
      pair.some((row) => !row.idleChatOverlaps?.some((names) => names.length))
    ) {
      exclusion = {
        arm: "pair",
        reason: "idle work did not overlap a chat in both contention arms",
      };
    }
    if (exclusion) {
      await record({
        type: "excluded-pair",
        backend,
        layout: values.layout,
        sample,
        ...exclusion,
        measurements: pair,
      });
      excludedPairs++;
      assert(excludedPairs <= 3, "Could not obtain matched idle-pruning work");
      if (!contention) {
        await settleIdleSnapshot(saved, lastInactiveDeadline);
      }
      continue;
    }
    for (const row of pair) {
      if (!contention) {
        samples.push(row);
      }
      await record(row);
    }
    if (contention) {
      await settleIdleSnapshot(saved, lastInactiveDeadline);
    }
    sample++;
  }
  assert(
    samples.every((row) => !row.idleEligible.length && !row.idleSettled.length),
    "Ordinary chat comparisons include idle pruning",
  );
  if (values["shared-upgrade"]) {
    assert(managed < count, "Shared upgrade proof needs a private standalone workspace");
    await reset(saved);
    const privateRuntime = runtimeFor(key(managed));
    const legacyRoot = path.join(data, "state", "sandboxes");
    assert.equal(path.dirname(privateRuntime.workspaceDir), legacyRoot);
    const privateMarker = randomUUID();
    const privateFile = path.join(privateRuntime.workspaceDir, "private-upgrade-marker.txt");
    await fs.writeFile(privateFile, privateMarker, { flag: "wx" });
    await fs.writeFile(path.join(legacyRoot, "shared-upgrade-marker.txt"), "previous shared work", {
      flag: "wx",
    });
    config.agents.entries.shared = {
      workspace: path.join(data, "workspace-shared"),
      sandbox: { scope: "shared" },
    };
    await fs.writeFile(env.OPENCLAW_CONFIG_PATH, JSON.stringify(config), { mode: 0o600 });
    const sharedKey = "agent:shared:dashboard:shared-upgrade";
    await start("stable", "shared-upgrade-stable");
    await rpc("sessions.create", { key: sharedKey, agentId: "shared", worktree: false });
    await verifyTurn(sharedKey, await turn(sharedKey));
    const previous = (await list()).find((row) => row.sessionKey === "shared");
    assert(previous, "Published stable did not create a shared runtime");
    const recreatePrevious = (...confirmation) =>
      cli(["sandbox", "recreate", "--runtime", previous.containerName, "--force", ...confirmation]);
    const expectRecoveryHold = async (confirmation, message) => {
      await assert.rejects(recreatePrevious(...confirmation), (error) => {
        assert.match(error.stderr, message);
        assert(error.stderr.includes(previous.containerName));
        return true;
      });
      assert((await list()).some((row) => row.containerName === previous.containerName));
    };
    const previousContainer = inspect(previous.containerName);
    const id = previousContainer.Id;
    owned.add(id);
    assert.doesNotMatch(
      previousContainer.Config.Labels["openclaw.configHash"],
      /^shared-workspace-v1:/u,
    );
    assert.equal(
      previousContainer.Mounts.find((mount) => mount.Destination === "/workspace")?.Source,
      legacyRoot,
    );
    assert.equal(previousContainer.HostConfig.ReadonlyRootfs, false);
    const containerPrivateFile = `/workspace/${path.relative(legacyRoot, privateFile)}`;
    assert.equal(engine(["exec", id, "cat", containerPrivateFile]), privateMarker);
    const marker = randomUUID();
    const markerPath = "/opt/native-admission-retained-marker";
    engine([
      "exec",
      "--user",
      "0:0",
      id,
      "sh",
      "-c",
      'printf %s "$1" > /opt/native-admission-retained-marker',
      "fixture",
      marker,
    ]);
    await stop(gateway, true);
    if (!inspect(id).State.Running) {
      engine(["start", id]);
    }
    if (backend === "podman") {
      const originalStorage = env.CONTAINERS_STORAGE_CONF;
      const originalRuntime = env.XDG_RUNTIME_DIR;
      const alternateRuntime = path.join(root, "alternate-runtime");
      const alternateGraph = path.join(engineHome, "alternate-storage");
      const alternateRun = path.join(alternateRuntime, "storage");
      const alternateConfig = path.join(engineHome, "alternate-storage.conf");
      await fs.mkdir(alternateRuntime, { mode: 0o700 });
      await fs.writeFile(
        alternateConfig,
        `[storage]\ndriver="overlay"\nrunroot=${JSON.stringify(alternateRun)}\ngraphroot=${JSON.stringify(alternateGraph)}\nrootless_storage_path=${JSON.stringify(alternateGraph)}\n`,
      );
      env.CONTAINERS_STORAGE_CONF = alternateConfig;
      env.XDG_RUNTIME_DIR = alternateRuntime;
      env.TMPDIR = alternateRuntime;
      let verified = false;
      try {
        await assertPrivatePodmanStore(
          JSON.parse(engine(["info", "--format", "json"])),
          alternateGraph,
          alternateRun,
        );
        verified = true;
        assert.equal(engine(["ps", "-aq"]).trim(), "");
        await start("after", "shared-upgrade-alternate-store");
        for (const sessionKey of [sharedKey, key(managed)]) {
          await assert.rejects(rpc("sessions.files.list", { sessionKey }), (error) => {
            assert.match(
              String(error),
              /needs recovery.*Podman account and storage configuration/su,
            );
            assert(String(error).includes(previous.containerName));
            return true;
          });
        }
        await stop(gateway, true);
        await expectRecoveryHold([], /--original-podman-store <path>/u);
        await expectRecoveryHold(
          ["--original-podman-store", storageRoot],
          /does not match --original-podman-store/u,
        );
      } finally {
        try {
          await stop(gateway, true);
          if (verified) {
            await assertPrivatePodmanStore(
              JSON.parse(engine(["info", "--format", "json"])),
              alternateGraph,
              alternateRun,
            );
            engine(["system", "reset", "--force"]);
          }
        } finally {
          env.CONTAINERS_STORAGE_CONF = originalStorage;
          env.XDG_RUNTIME_DIR = originalRuntime;
          env.TMPDIR = root;
        }
      }
      await assertPrivatePodmanStore(JSON.parse(engine(["info", "--format", "json"])));
      await expectRecoveryHold(["--original-podman-store", storageRoot], /runtime is present/u);
      assert.equal(inspect(id).State.Running, true);
      assert.equal(engine(["exec", id, "cat", containerPrivateFile]), privateMarker);
    }
    await fs.writeFile(path.join(proof, "commands.jsonl"), "");
    await fs.writeFile(path.join(proof, "measure"), "");
    const { readyMs } = await start("after", "shared-upgrade-after");
    await connect();
    const startedAtMs = performance.timeOrigin + performance.now();
    const began = performance.now();
    const opened = await rpc("sessions.files.list", { sessionKey: sharedKey });
    const finishedAtMs = performance.timeOrigin + performance.now();
    const firstFiles = {
      startedAtMs,
      finishedAtMs,
      settledAtMs: finishedAtMs,
      ms: performance.now() - began,
    };
    const nextRoot = path.join(legacyRoot, "shared-a4d26868");
    assert.equal(opened.root, nextRoot);
    assert(!JSON.stringify(opened).includes("shared-upgrade-marker.txt"));
    assert(!JSON.stringify(opened).includes("private-upgrade-marker.txt"));
    const assertRetained = () => {
      const retained = inspect(id);
      assert.equal(retained.State.Running, false);
      assert.equal(retained.HostConfig.RestartPolicy.Name, "no");
      assert.equal(retained.Name, previousContainer.Name);
    };
    assertRetained();
    assert((await list()).some((row) => row.containerName === previous.containerName));
    assert(
      commands().some(
        (command) =>
          command.trace === gatewayTrace &&
          command.operation === "stop" &&
          command.args.includes(id),
      ),
      "Candidate did not stop the running legacy generation",
    );
    const original = runtimeFor(key(0));
    const offset = commands().filter((command) => command.trace === gatewayTrace).length;
    const first = await measured("shared-upgrade-first", key(0), original);
    const warm = await measured("shared-upgrade-warm", key(0), original);
    const privateToolStarted = Date.now();
    const privateToolOffset = commands().filter((command) => command.trace === gatewayTrace).length;
    await verifyTurn(key(0), await turn(key(0), true));
    const privateRegistration = (await list()).find((row) => row.containerName === original.name);
    assert(
      privateRegistration?.lastUsedAtMs >= privateToolStarted,
      "Private sandbox tool did not refresh its runtime",
    );
    assertSandboxUpgradeRegistration(privateRegistration, original);
    assert.equal(inspect(original.name).Id, original.id);
    assert(
      sandboxExecSucceeded(
        commands()
          .filter((command) => command.trace === gatewayTrace)
          .slice(privateToolOffset),
        original.id,
      ),
      "The sandbox tool did not run in the original private runtime",
    );
    const sharedTurnStarted = Date.now();
    const sharedTurnOffset = commands().filter((command) => command.trace === gatewayTrace).length;
    await verifyTurn(sharedKey, await turn(sharedKey));
    await verifyTurn(sharedKey, await turn(sharedKey, true));
    const sharedTurnCommands = commands()
      .filter((command) => command.trace === gatewayTrace)
      .slice(sharedTurnOffset);
    const replacement = (await list()).find(
      (row) => row.sessionKey === "shared" && row.containerName !== previous.containerName,
    );
    assert(replacement, "The upgraded Gateway did not allocate a new shared runtime");
    const current = inspect(replacement.containerName);
    owned.add(current.Id);
    assertRetained();
    assert(
      replacement.lastUsedAtMs >= sharedTurnStarted,
      "Shared turn did not admit the replacement runtime",
    );
    assert(
      sharedTurnCommands.some(
        (command) => command.operation === "start" && command.args.includes(current.Id),
      ),
      "The candidate did not start the replacement runtime",
    );
    assert(
      sandboxExecSucceeded(sharedTurnCommands, current.Id),
      "The sandbox tool did not run in the replacement runtime",
    );
    assert.match(current.Config.Labels["openclaw.configHash"], /^shared-workspace-v1:/u);
    assert.equal(
      current.Mounts.find((mount) => mount.Destination === "/workspace")?.Source,
      nextRoot,
    );
    engine(["exec", current.Id, "test", "!", "-e", containerPrivateFile]);
    await fs.copyFile(
      path.join(legacyRoot, "shared-upgrade-marker.txt"),
      path.join(nextRoot, "shared-upgrade-marker.txt"),
      constants.COPYFILE_EXCL,
    );
    await fs.appendFile(path.join(nextRoot, "shared-upgrade-marker.txt"), " in the new workspace");
    const restored = await rpc("sessions.files.get", {
      sessionKey: sharedKey,
      path: "shared-upgrade-marker.txt",
    });
    assert.equal(restored.root, nextRoot);
    assert.equal(restored.file.content, "previous shared work in the new workspace");
    await stop(gateway, true);
    assertSandboxBenchmarkPreparationLog(
      await fs.readFile(gatewayLog, "utf8"),
      backend,
      "shared-upgrade",
    );
    assert.equal(await fs.readFile(privateFile, "utf8"), privateMarker);
    assert.equal(
      await fs.readFile(path.join(legacyRoot, "shared-upgrade-marker.txt"), "utf8"),
      "previous shared work",
    );
    const allCommands = commands().filter((command) => command.trace === gatewayTrace);
    assert(
      !allCommands
        .slice(offset)
        .some(
          (command) => command.args.includes(id) || command.args.includes(previous.containerName),
        ),
      "The Gateway accessed the retired runtime after admission",
    );
    await fs.rm(path.join(proof, "measure"));
    await assertPreserved(saved, [id, current.Id]);
    const recovered = path.join(proof, "retained-marker");
    engine(["cp", `${id}:${markerPath}`, recovered]);
    assert.equal(await fs.readFile(recovered, "utf8"), marker);
    if (backend === "podman") {
      engine(["rm", id]);
      await expectRecoveryHold([], /--original-podman-store <path>/u);
      await recreatePrevious("--original-podman-store", storageRoot);
      assert(!(await list()).some((row) => row.containerName === previous.containerName));
    }
    await record({
      type: "shared-upgrade",
      publishedStable: values.stable,
      previousReadPrivate: true,
      replacementCannotReadPrivate: true,
      privateToolSucceeded: true,
      sandboxToolSucceeded: true,
      ...(backend === "podman" && {
        alternateStoreRequiredRecovery: true,
        alternateStoreNamedRecoveryHeld: true,
        originalStorePresentRetained: true,
        originalStoreConfirmedAbsence: true,
      }),
      retained: true,
      writableLayerPreserved: true,
      sharedRestoreOpened: true,
      readyMs,
      firstFiles: withSandboxChatEngineActivity(firstFiles, allCommands),
      retirement: allCommands
        .filter(
          (command) => command.args.includes(id) && ["update", "stop"].includes(command.operation),
        )
        .map(({ operation, ms }) => ({ operation, ms })),
      first: withSandboxChatEngineActivity(first, allCommands),
      warm: withSandboxChatEngineActivity(warm, allCommands),
    });
  }
  const summary = {};
  const operations = new Set(samples.flatMap((sample) => Object.keys(sample.allCounts)));
  for (const arm of samples.length ? ["before", "after"] : []) {
    const a = samples.filter((x) => x.arm === arm);
    summary[arm] = {
      readyMs: stats(a.map((x) => x.readyMs)),
      measurementReadyMs: stats(a.map((x) => x.measurementReadyMs)),
      firstFilesMs: stats(a.map((x) => x.firstFiles.ms)),
      warmFilesMs: stats(a.flatMap((x) => x.warmFiles.map((y) => y.ms))),
      firstFilesEngineMs: stats(a.map((x) => x.firstFiles.requestEngineMs)),
      warmFilesEngineMs: stats(a.flatMap((x) => x.warmFiles.map((y) => y.requestEngineMs))),
      firstMs: stats(a.map((x) => x.first.ms)),
      warmMs: stats(a.flatMap((x) => x.warm.map((y) => y.ms))),
      readyProcessCpuMs: stats(a.map((x) => x.readyResources.processCpuMs)),
      readyMainThreadCpuMs: stats(a.map((x) => x.readyResources.mainThreadCpuMs)),
      firstProcessCpuMs: stats(a.map((x) => x.first.processCpuMs)),
      firstMainThreadCpuMs: stats(a.map((x) => x.first.mainThreadCpuMs)),
      warmProcessCpuMs: stats(a.flatMap((x) => x.warm.map((y) => y.processCpuMs))),
      warmMainThreadCpuMs: stats(a.flatMap((x) => x.warm.map((y) => y.mainThreadCpuMs))),
      readyRssMiB: stats(a.map((x) => x.readyResources.rssMiB)),
      firstRssMiB: stats(a.map((x) => x.first.rssMiB)),
      warmRssMiB: stats(a.flatMap((x) => x.warm.map((y) => y.rssMiB))),
      peakRssMiB: stats(a.map((x) => x.warm.at(-1).peakRssMiB)),
      allEngineMs: stats(a.map((x) => x.allEngineMs)),
      firstEngineMs: stats(a.map((x) => x.first.requestEngineMs)),
      warmEngineMs: stats(a.flatMap((x) => x.warm.map((y) => y.requestEngineMs))),
      firstInspects: stats(a.map((x) => x.first.requestCounts.inspect ?? 0)),
      warmInspects: stats(a.flatMap((x) => x.warm.map((y) => y.requestCounts.inspect ?? 0))),
      firstHealthMs: stats(a.flatMap((x) => x.first.health.map((y) => y.ms))),
      warmHealthMs: stats(a.flatMap((x) => x.warm.flatMap((y) => y.health.map((z) => z.ms)))),
    };
    for (const operation of operations) {
      const name = operation[0].toUpperCase() + operation.slice(1);
      summary[arm][`all${name}Calls`] = stats(a.map((x) => x.allCounts[operation] ?? 0));
      summary[arm][`firstFiles${name}Calls`] = stats(
        a.map((x) => x.firstFiles.requestCounts[operation] ?? 0),
      );
      summary[arm][`warmFiles${name}Calls`] = stats(
        a.flatMap((x) => x.warmFiles.map((y) => y.requestCounts[operation] ?? 0)),
      );
      if (operation === "inspect") {
        continue;
      }
      summary[arm][`first${name}Calls`] = stats(
        a.map((x) => x.first.requestCounts[operation] ?? 0),
      );
      summary[arm][`warm${name}Calls`] = stats(
        a.flatMap((x) => x.warm.map((y) => y.requestCounts[operation] ?? 0)),
      );
    }
  }
  const regressions = [];
  const introduced = [];
  for (const before of samples.filter((row) => row.arm === "before")) {
    const after = samples.find((row) => row.arm === "after" && row.sample === before.sample);
    for (const phase of ["warmFiles", "warm"]) {
      regressions.push(
        ...getSandboxPreparedEngineRegressions(before[phase], after[phase], before.sample, phase),
      );
    }
  }
  for (const metric of Object.keys(summary.before ?? {})) {
    for (const quantile of ["median", "p95"]) {
      const baseline = summary.before[metric][quantile];
      const candidate = summary.after[metric][quantile];
      if (baseline === 0 && candidate > 0) {
        introduced.push({ metric, quantile, before: baseline, after: candidate });
      }
      const warmCalls =
        metric === "warmInspects" || (metric.startsWith("warm") && metric.endsWith("Calls"));
      if (!warmCalls && baseline > 0 && candidate >= baseline * 1.2) {
        regressions.push({
          metric,
          quantile,
          before: summary.before[metric][quantile],
          after: summary.after[metric][quantile],
        });
      }
    }
  }
  const runtimeChanges = samples
    .filter((sample) => sample.arm === "after")
    .map((sample) => ({
      sample: sample.sample,
      operations: ["update", "stop", "rename"]
        .filter((operation) => sample.allCounts[operation])
        .map((operation) => ({
          operation,
          count: sample.allCounts[operation],
          ms: sample.allOperationMs[operation],
        })),
    }));
  await record({
    type: "summary",
    backend,
    layout: values.layout,
    summary,
    regressions,
    introduced,
    runtimeChanges,
  });
  if (regressions.length) {
    process.exitCode = 1;
  }
} catch (error) {
  failures.push(error);
} finally {
  cleaningUp = true;
  cpuClock?.close();
  cpuClockReader?.stdin.end();
  const cpuClockKill = cpuClockReader && setTimeout(() => cpuClockReader.kill("SIGKILL"), 1000);
  cpuClockKill?.unref();
  for (const child of [gateway, mock]) {
    try {
      await stop(child);
    } catch (error) {
      failures.push(error);
    }
  }
  try {
    if (storeVerified) {
      const containers = engine(["ps", "-a", "--no-trunc", "--format", "{{.ID}}\t{{.Names}}"]);
      for (const row of containers.trim().split("\n")) {
        const [id, name] = row.split("\t");
        if (name?.startsWith(prefix)) {
          owned.add(id);
        }
      }
    }
  } catch (error) {
    failures.push(error);
  }
  for (const id of owned) {
    try {
      engine(["rm", "--force", id]);
    } catch (error) {
      try {
        if (runtimeIds().includes(id)) {
          failures.push(error);
        }
      } catch {
        failures.push(error);
      }
    }
  }
  if (cpuClockClosed) {
    await cpuClockClosed;
  }
  clearTimeout(cpuClockKill);
}
if (failures.length === 1) {
  throw failures[0];
}
if (failures.length > 1) {
  throw new AggregateError(failures, "Native admission measurement and cleanup failed");
}
