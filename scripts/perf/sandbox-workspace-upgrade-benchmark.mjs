import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { constants, createReadStream, existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { parseJsonOutputValues } from "../e2e/lib/json-output.mjs";
import {
  resolveSandboxBenchmarkDockerSocket,
  verifySandboxBenchmarkDockerDaemon,
} from "./sandbox-benchmark-docker.mjs";
import {
  assertSandboxUpgradeFilesResponse,
  assertSandboxUpgradeProjectFiles,
  assertSandboxUpgradeRegistration,
  getSandboxBenchmarkDistribution,
  getSandboxEngineOperation,
  getSandboxPreparedEngineRegressions,
  readSandboxEngineCommands,
  readSandboxUpgradeBuildInfo,
  withSandboxChatEngineActivity,
} from "./sandbox-workspace-upgrade-integrity.mjs";

const { values } = parseArgs({
  options: {
    before: { type: "string" },
    after: { type: "string" },
    "before-sha256": { type: "string" },
    "after-sha256": { type: "string" },
    "after-only": { type: "boolean", default: false },
    stable: { type: "string", default: "2026.12.14" },
    pairs: { type: "string", default: "5" },
    sandboxes: { type: "string", default: "16" },
    files: { type: "string", default: "2048" },
    "large-bytes": { type: "string", default: "1073741824" },
    "sandbox-image": { type: "string" },
    "sandbox-image-id": { type: "string" },
    "docker-daemon-id": { type: "string" },
    "docker-data-root": { type: "string" },
    "skip-interruption": { type: "boolean", default: false },
    output: { type: "string" },
  },
});
assert(values.after && values.output, "Required: --after --output");
assert(values["after-only"] || values.before, "Required: --before unless --after-only");
if (values["sandbox-image"]) {
  assert.match(values["sandbox-image-id"] ?? "", /^sha256:[a-f0-9]{64}$/u);
}
assert.match(values.stable, /^\d{4}\.\d{1,2}\.\d{1,2}(?:-[a-z0-9.-]+)?$/u);
const integer = (name, min) => {
  const value = Number(values[name]);
  assert(Number.isSafeInteger(value) && value >= min, `Invalid --${name}`);
  return value;
};
const pairs = integer("pairs", 1);
const sandboxes = integer("sandboxes", 1);
const files = integer("files", 1);
const largeBytes = integer("large-bytes", 1024);
const arms = values["after-only"] ? ["after"] : ["before", "after"];
const packages = Object.fromEntries(arms.map((arm) => [arm, path.resolve(values[arm])]));
const packageDigests = {};
for (const arm of arms) {
  assert.match(values[`${arm}-sha256`] ?? "", /^[a-f0-9]{64}$/u, `Required: --${arm}-sha256`);
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(packages[arm])) {
    hash.update(bytes);
  }
  packageDigests[arm] = hash.digest("hex");
  assert.equal(packageDigests[arm], values[`${arm}-sha256`], `${arm} package digest changed`);
}
const output = path.resolve(values.output);
assert(!existsSync(output), "Output must be a new file");
const socket = await resolveSandboxBenchmarkDockerSocket(process.env.DOCKER_HOST);
const cancellation = new AbortController();
const requestCancellation = () =>
  cancellation.abort(new Error("Workspace upgrade measurement interrupted"));
process.once("SIGINT", requestCancellation);
process.once("SIGTERM", requestCancellation);
let cleaningUp = false;
const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-sandbox-upgrade-measure-"));
const dockerConfig = path.join(root, "docker-config");
await fs.mkdir(dockerConfig, { mode: 0o700 });
const environment = {
  PATH: process.env.PATH,
  HOME: root,
  TMPDIR: root,
  LANG: "C.UTF-8",
  DOCKER_HOST: `unix://${socket}`,
  DOCKER_CONFIG: dockerConfig,
};
const run = (bin, args, options = {}) => {
  if (!cleaningUp) {
    cancellation.signal.throwIfAborted();
  }
  return execFileSync(bin, args, {
    env: environment,
    encoding: "utf8",
    timeout: 600_000,
    ...options,
  });
};
const docker = (args, options) => run("docker", args, options);
const dockerAsync = (args, options = {}) =>
  promisify(execFile)("docker", args, {
    env: environment,
    encoding: "utf8",
    timeout: 600_000,
    maxBuffer: 32 * 1024 * 1024,
    signal: cleaningUp ? undefined : cancellation.signal,
    ...options,
  }).then(({ stdout }) => stdout);
const json = (text) => {
  const results = parseJsonOutputValues(text);
  assert(results.length, "Expected JSON output");
  return results.at(-1);
};
const inspect = (id) => JSON.parse(docker(["inspect", id]))[0];
let expected;
let engineInfo;
try {
  engineInfo = await verifySandboxBenchmarkDockerDaemon(
    docker,
    values["docker-daemon-id"],
    values["docker-data-root"],
  );
  expected = Object.fromEntries(
    arms.map((arm) => [arm, readSandboxUpgradeBuildInfo(packages[arm], run)]),
  );
  if (expected.before) {
    assert.notEqual(
      expected.before.commit,
      expected.after.commit,
      "Select distinct exact package builds",
    );
  }
  if (process.getuid?.() !== 0) {
    for (let index = 0; index < pairs; index++) {
      for (const arm of arms) {
        await removeFixtureDirectory(path.join(root, `${arm}-${index}`));
      }
    }
    if (!values["skip-interruption"]) {
      await removeFixtureDirectory(path.join(root, "after-interruption"));
    }
  }
} catch (error) {
  await fs.rm(root, { recursive: true, force: true });
  throw error;
}
const workloadId = randomUUID();
const runtimePrefix = `ocum-${workloadId.slice(0, 8)}-`;
const stableImage = `openclaw-upgrade-measure-${workloadId}:stable`;
const sandboxImage = values["sandbox-image"] ?? `openclaw-upgrade-measure-${workloadId}:sandbox`;
const samples = [];
const owned = new Set();
const cleanupRuntimeIds = new Set();
let gateway;
let gatewayContainer;
let data;
let proof;
let gatewayUrl;
let token;
let activeHealthSampler;
let filesPeer;

const filesClientProgram = String.raw`
import { createInterface } from "node:readline";
import { GatewayClient } from "openclaw/plugin-sdk/gateway-runtime";
let client;
async function close() {
  const current = client;
  client = undefined;
  await current?.stopAndWait({ timeoutMs: 5000 });
}
try {
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    try {
      const { action, params } = JSON.parse(line);
      let result;
      if (action === "connect") {
        await close();
        const ready = Promise.withResolvers();
        client = new GatewayClient({
          url: "ws://127.0.0.1:18789",
          token: process.env.OPENCLAW_GATEWAY_TOKEN,
          deviceIdentity: null,
          clientName: "cli",
          mode: "cli",
          role: "operator",
          scopes: [params?.admin ? "operator.admin" : "operator.read"],
          onHelloOk: ready.resolve,
          onConnectError: ready.reject,
        });
        client.start();
        const timeout = setTimeout(() => ready.reject(new Error("Files connection timed out")), 30000);
        try { await ready.promise; } finally { clearTimeout(timeout); }
      } else if (action === "get" || action === "list") {
        const startedAtMs = performance.timeOrigin + performance.now();
        const started = performance.now();
        const response = await client.request("sessions.files." + action, params, { timeoutMs: 600000 });
        result = { response, ms: performance.now() - started, startedAtMs,
          finishedAtMs: performance.timeOrigin + performance.now() };
      } else if (action === "disconnect") {
        await close();
      } else if (action !== "ready") {
        throw new Error("Unknown Files client action");
      }
      process.stdout.write("OPENCLAW_FILES " + JSON.stringify({ result }) + "\n");
    } catch (error) {
      process.stdout.write("OPENCLAW_FILES " + JSON.stringify({ error: String(error) }) + "\n");
    }
  }
} finally {
  await close();
}
`;

const wrapper = `#!/usr/bin/env node
const fs = require('node:fs');
const {spawnSync} = require('node:child_process');
const args = process.argv.slice(2);
const operation = (${getSandboxEngineOperation.toString()})(args);
let target;
try { target = JSON.parse(fs.readFileSync('/proof/migration-target.json','utf8')); } catch {}
const migration = Boolean(target && ['update','stop','rename','pause','unpause','export','rm'].includes(operation) && (args.includes(target.id) || args.includes(target.name)));
const id = require('node:crypto').randomUUID();
const measured = fs.existsSync('/proof/measure');
const append = event => fs.appendFileSync('/proof/commands.jsonl', JSON.stringify({id,...event})+'\\n');
const startedAtMs = performance.timeOrigin + performance.now();
if (measured) append({operation,trace:process.env.OPENCLAW_WORKSPACE_UPGRADE_TRACE,startedAtMs,migration});
const result = spawnSync('/usr/bin/docker', args, {stdio:'inherit'});
if (measured) append({finishedAtMs:performance.timeOrigin+performance.now(),code:result.status});
let hook;
try { hook = JSON.parse(fs.readFileSync('/proof/interrupt.json','utf8')); } catch {}
if (result.status === 0 && hook && operation === hook.operation && args.includes(hook.id)) {
  fs.writeFileSync('/proof/interrupted', JSON.stringify({operation,id:hook.id}));
  while (!fs.existsSync('/proof/release')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,50);
}
if (result.error) { process.stderr.write(String(result.error)); process.exit(1); }
process.exit(result.status ?? 1);
`;

const dexec = (args) => docker(["exec", "--workdir", "/app", gatewayContainer, ...args]);
const cli = (args) => dexec(["node", "/app/openclaw.mjs", ...args]);
const rpc = async (method, params = {}, admin = false) =>
  json(
    await dockerAsync([
      "exec",
      "--workdir",
      "/app",
      gatewayContainer,
      "node",
      "/app/openclaw.mjs",
      "gateway",
      "call",
      method,
      ...(admin ? ["--admin"] : []),
      "--timeout",
      "600000",
      "--params",
      JSON.stringify(params),
      "--port",
      "18789",
      "--expect-url",
      "ws://127.0.0.1:18789",
      "--json",
    ]),
  );
async function filesCall(action, params) {
  if (!cleaningUp) {
    cancellation.signal.throwIfAborted();
  }
  const peer = filesPeer;
  assert(peer, "Files client is unavailable");
  await new Promise((resolve, reject) => {
    peer.child.stdin.write(`${JSON.stringify({ action, params })}\n`, (error) => {
      if (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      } else {
        resolve();
      }
    });
  });
  let timeout;
  try {
    const read = async () => {
      for (;;) {
        const row = await peer.lines.next();
        assert(!row.done, "Files client exited before replying");
        if (row.value.startsWith("OPENCLAW_FILES ")) {
          const message = JSON.parse(row.value.slice("OPENCLAW_FILES ".length));
          if (message.error) {
            throw new Error(message.error);
          }
          return message.result;
        }
      }
    };
    return await Promise.race([
      read(),
      new Promise((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error("Files client deadline")),
          action === "get" || action === "list" ? 610_000 : 45_000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}
async function startFilesPeer() {
  const id = docker([
    "create",
    "--interactive",
    "--network",
    `container:${gatewayContainer}`,
    "--env",
    `OPENCLAW_GATEWAY_TOKEN=${token}`,
    stableImage,
    "node",
    "--input-type=module",
    "--eval",
    filesClientProgram,
  ]).trim();
  owned.add(id);
  const child = spawn("docker", ["start", "--attach", "--interactive", id], {
    env: environment,
    stdio: ["pipe", "pipe", "inherit"],
  });
  child.stdin.on("error", () => {});
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[
    Symbol.asyncIterator
  ]();
  filesPeer = { id, child, lines };
  await filesCall("ready");
}
async function stopFilesPeer() {
  const peer = filesPeer;
  filesPeer = undefined;
  if (!peer) {
    return;
  }
  try {
    if (peer.child.exitCode === null && peer.child.signalCode === null) {
      const closed = once(peer.child, "exit");
      peer.child.stdin.end();
      const timer = setTimeout(() => peer.child.kill("SIGKILL"), 10_000);
      try {
        const [code, signal] = await closed;
        assert.equal(code, 0, `Files client exited ${code}/${signal}`);
      } finally {
        clearTimeout(timer);
      }
    }
  } finally {
    removeOwnedContainer(peer.id);
  }
}
async function measuredFiles(expectedRoot) {
  const result = await filesCall("get", { sessionKey: sessionKey("main"), path: "notes.md" });
  assertSandboxUpgradeFilesResponse(result.response, expectedRoot);
  return result;
}
const list = () => json(cli(["sandbox", "list", "--json"])).containers;
const sessionKey = (agent) => `agent:${agent}:workspace-upgrade-measure`;
const pick = (entries, agent) => {
  const matches = entries.filter((value) =>
    agent === "main"
      ? value.sessionKey === "shared"
      : value.sessionKey.startsWith(`agent:${agent}:`),
  );
  const entry =
    matches.length > 1
      ? matches.find((value) => inspect(value.containerName).State.Running)
      : matches[0];
  assert(entry, `Missing ${agent} runtime`);
  return entry;
};
async function admit(agent) {
  const key = sessionKey(agent);
  await rpc("sessions.create", { key });
  assert.equal((await rpc("projects.moveSessionOptions", { sessionKey: key })).available, true);
  return pick(list(), agent);
}
function launchGateway(label, trace) {
  const began = performance.now();
  const child = spawn(
    "docker",
    [
      "exec",
      "--workdir",
      "/app",
      ...(trace ? ["--env", `OPENCLAW_WORKSPACE_UPGRADE_TRACE=${trace}`] : []),
      gatewayContainer,
      "sh",
      "-c",
      'echo $$ > /data/gateway.pid; exec "$@"',
      "workspace-upgrade-measure",
      "node",
      "/app/openclaw.mjs",
      "gateway",
      "run",
      "--port",
      "18789",
      "--bind",
      "lan",
      "--token",
      token,
      "--allow-unconfigured",
    ],
    { env: environment, stdio: ["ignore", "pipe", "pipe"] },
  );
  gateway = child;
  const ready = new Promise((resolve, reject) => {
    let tail = "";
    const timer = setTimeout(
      () => reject(new Error(`${label} readiness deadline: ${tail}`)),
      180_000,
    );
    const capture = (chunk) => {
      tail = (tail + chunk.toString().replaceAll(token, "[task-token]")).slice(-12_000);
      if (/\[gateway\] ready(?:\s|$)/u.test(tail)) {
        clearTimeout(timer);
        resolve(performance.now() - began);
      }
    };
    child.stdout.on("data", capture);
    child.stderr.on("data", capture);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error instanceof Error ? error : new Error(String(error)));
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`${label} exited ${code}/${signal}: ${tail}`));
    });
  });
  void ready.catch(() => {});
  return ready;
}
async function stopGateway(signal = "SIGTERM", requireCleanExit = false) {
  if (filesPeer) {
    await filesCall("disconnect");
  }
  const child = gateway;
  gateway = undefined;
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    assert(
      !requireCleanExit,
      `Gateway exited before shutdown: ${child?.exitCode}/${child?.signalCode}`,
    );
    return;
  }
  const closed = once(child, "exit");
  dexec([
    "node",
    "-e",
    "process.kill(Number(require('node:fs').readFileSync('/data/gateway.pid','utf8').trim()),process.argv[1])",
    signal,
  ]);
  let timer;
  try {
    const [code, exitSignal] = await Promise.race([
      closed,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Gateway shutdown deadline")), 45_000);
      }),
    ]);
    if (requireCleanExit) {
      assert.equal(code, 0, `Gateway shutdown failed: ${code}/${exitSignal}`);
    }
  } finally {
    clearTimeout(timer);
  }
}
async function health() {
  const began = performance.now();
  const response = await fetch(`${gatewayUrl}/healthz`, { signal: AbortSignal.timeout(10_000) });
  assert.equal(response.status, 200, "Unrelated Gateway health request failed");
  await response.arrayBuffer();
  return performance.now() - began;
}
async function startHealthSampler(intervalMs = 10) {
  const worker = new Worker(
    new URL("./sandbox-workspace-upgrade-benchmark-health.mjs", import.meta.url),
    {
      workerData: { url: `${gatewayUrl}/healthz`, intervalMs },
    },
  );
  let resolveReady;
  let rejectReady;
  let resolveComplete;
  let rejectComplete;
  let completed = false;
  let stopped;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const complete = new Promise((resolve, reject) => {
    resolveComplete = resolve;
    rejectComplete = reject;
  });
  void ready.catch(() => {});
  void complete.catch(() => {});
  worker.on("message", (message) => {
    if (message.type === "ready") {
      resolveReady();
    } else if (message.type === "complete") {
      completed = true;
      resolveComplete(message.samples);
    }
  });
  worker.once("error", (error) => {
    rejectReady(error);
    rejectComplete(error);
  });
  worker.once("exit", (code) => {
    if (!completed) {
      const error = new Error(`Independent health sampler exited before completion (${code})`);
      rejectReady(error);
      rejectComplete(error);
    }
  });
  const sampler = {
    stop() {
      stopped ??= (async () => {
        worker.postMessage("stop", []);
        let timer;
        try {
          return await Promise.race([
            complete,
            new Promise((_, reject) => {
              timer = setTimeout(
                () => reject(new Error("Health sampler shutdown deadline")),
                15_000,
              );
            }),
          ]);
        } finally {
          clearTimeout(timer);
          await worker.terminate();
        }
      })();
      return stopped;
    },
  };
  activeHealthSampler = sampler;
  try {
    await ready;
  } catch (error) {
    await sampler.stop().catch(() => {});
    activeHealthSampler = undefined;
    throw error;
  }
  return sampler;
}
async function until(predicate, label, timeout = 120_000) {
  const deadline = performance.now() + timeout;
  while (!(await predicate())) {
    assert(performance.now() < deadline, `${label} timed out`);
    await delay(20, undefined, { signal: cancellation.signal });
  }
}
function commandRecords() {
  return readSandboxEngineCommands(path.join(proof, "commands.jsonl"));
}
function commandCounts(records) {
  const counts = {};
  for (const { operation } of records) {
    counts[operation] = (counts[operation] ?? 0) + 1;
  }
  return counts;
}
async function removeFixtureDirectory(directory) {
  assert.equal(path.dirname(directory), root);
  if (process.getuid?.() === 0) {
    await fs.rm(directory, { recursive: true, force: true });
  } else {
    run("sudo", ["-n", "rm", "-rf", "--", directory]);
  }
}
async function cleanupSample() {
  for (const container of owned) {
    cleanupRuntimeIds.add(container);
  }
  const failures = [];
  const settle = async (operation) => {
    try {
      await operation();
      return true;
    } catch (error) {
      failures.push(error);
      return false;
    }
  };
  if (activeHealthSampler) {
    const sampler = activeHealthSampler;
    activeHealthSampler = undefined;
    await settle(() => sampler.stop());
  }
  if (proof) {
    await fs.writeFile(path.join(proof, "release"), "release").catch(() => {});
  }
  await settle(stopFilesPeer);
  await settle(stopGateway);
  if (gatewayContainer && (await settle(() => removeOwnedContainer(gatewayContainer)))) {
    gatewayContainer = undefined;
  }
  const discover = async (filter, visit) => {
    let complete = true;
    const listed = await settle(async () => {
      const matches = docker(["ps", "-aq", "--filter", filter])
        .trim()
        .split(/\s+/u)
        .filter(Boolean);
      for (const candidate of matches) {
        if (!(await settle(() => visit(inspect(candidate))))) {
          complete = false;
        }
      }
    });
    return listed && complete;
  };
  const runtimesDiscovered = await discover(`ancestor=${sandboxImage}`, (container) => {
    if (container.Name.startsWith(`/${runtimePrefix}`)) {
      cleanupRuntimeIds.add(container.Id);
      owned.add(container.Id);
    }
  });
  const helpersDiscovered = await discover("label=openclaw.sandbox.recovery", (container) => {
    if (cleanupRuntimeIds.has(container.HostConfig.PidMode?.replace(/^container:/u, ""))) {
      owned.add(container.Id);
      removeOwnedContainer(container.Id);
    }
  });
  for (const container of owned) {
    await settle(() => removeOwnedContainer(container));
  }
  if (!gatewayContainer && runtimesDiscovered && helpersDiscovered && !owned.size && data) {
    await settle(async () => {
      await removeFixtureDirectory(path.dirname(data));
      data = undefined;
      proof = undefined;
      cleanupRuntimeIds.clear();
    });
  }
  if (failures.length) {
    throw new AggregateError(failures, "Workspace upgrade sample cleanup failed");
  }
}
function removeOwnedContainer(id) {
  try {
    docker(["rm", "-f", id]);
    owned.delete(id);
  } catch (error) {
    if (!docker(["ps", "-aq", "--no-trunc", "--filter", `id=${id}`]).trim()) {
      owned.delete(id);
      return;
    }
    throw error;
  }
}
async function fixture(arm, sampleIndex) {
  const sampleRoot = path.join(root, `${arm}-${sampleIndex}`);
  data = path.join(sampleRoot, "data");
  proof = path.join(sampleRoot, "proof");
  for (const directory of [
    data,
    proof,
    path.join(proof, "bin"),
    ...["home", "state", "state/sandboxes", "workspace-main"].map((entry) =>
      path.join(data, entry),
    ),
  ]) {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  }
  if (process.getuid?.() === 0) {
    await fs.chown(path.join(data, "state", "sandboxes"), 1000, 1000);
  }
  await fs.writeFile(path.join(proof, "bin", "docker"), wrapper, { mode: 0o700 });
  token = randomUUID();
  const entries = {
    main: { workspace: "/data/workspace-main", sandbox: { scope: "shared" } },
  };
  for (let index = 0; index < sandboxes; index++) {
    entries[`private${index}`] = { workspace: `/data/workspace-private${index}` };
  }
  const config = {
    gateway: { mode: "local", auth: { mode: "token", token } },
    agents: {
      ownership: "explicit",
      entries,
      defaults: {
        workspace: "/data/workspace-main",
        skipBootstrap: true,
        sandbox: {
          mode: "all",
          backend: "docker",
          scope: "agent",
          workspaceAccess: "none",
          prune: { idleHours: 0, maxAgeDays: 0 },
          browser: { enabled: false },
          docker: {
            image: sandboxImage,
            containerPrefix: runtimePrefix,
            network: "none",
            readOnlyRoot: false,
          },
        },
      },
    },
  };
  await fs.writeFile(path.join(data, "state", "openclaw.json"), JSON.stringify(config), {
    mode: 0o600,
  });
  const env = {
    HOME: "/data/home",
    OPENCLAW_HOME: "/data/home",
    OPENCLAW_STATE_DIR: "/data/state",
    OPENCLAW_CONFIG_PATH: "/data/state/openclaw.json",
    OPENCLAW_GATEWAY_TOKEN: token,
    OPENCLAW_SKIP_PROVIDERS: "1",
    OPENCLAW_SKIP_CHANNELS: "1",
    OPENCLAW_SKIP_STARTUP_MODEL_PREWARM: "1",
    OPENCLAW_SKIP_CRON: "1",
    OPENCLAW_DISABLE_BONJOUR: "1",
    OPENCLAW_ALLOW_OLDER_BINARY_DESTRUCTIVE_ACTIONS: "1",
    OPENCLAW_PATH_BOOTSTRAPPED: "1",
    DOCKER_HOST: "unix:///var/run/docker.sock",
    DOCKER_CONTEXT: "",
    PATH: "/proof/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  };
  gatewayContainer = docker([
    "run",
    "-d",
    "--publish",
    "127.0.0.1::18789",
    "--mount",
    `type=bind,src=${data},dst=/data`,
    "--mount",
    `type=bind,src=${proof},dst=/proof`,
    "--mount",
    `type=bind,src=${packages[arm]},dst=/candidate.tgz,readonly`,
    "--mount",
    `type=bind,src=${socket},dst=/var/run/docker.sock`,
    ...Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
    stableImage,
  ]).trim();
  owned.add(gatewayContainer);
  gatewayUrl = `http://127.0.0.1:${inspect(gatewayContainer).NetworkSettings.Ports["18789/tcp"][0].HostPort}`;
  cli(["config", "validate"]);
  await launchGateway("published release");
  const privateRuntimes = [];
  let privatePath;
  for (let index = 0; index < sandboxes; index++) {
    const entry = await admit(`private${index}`);
    const container = inspect(entry.containerName);
    assert.equal(container.State.Running, true, "Published private runtime is not running");
    privateRuntimes.push({
      ...entry,
      id: container.Id,
      name: container.Name,
    });
    owned.add(container.Id);
    if (index === 0) {
      privatePath = container.Mounts.find((mount) => mount.Destination === "/workspace").Source;
    }
  }
  docker([
    "exec",
    privateRuntimes[0].id,
    "sh",
    "-c",
    "printf %s private-data > /workspace/private-marker",
  ]);
  const old = inspect((await admit("main")).containerName);
  owned.add(old.Id);
  const originalOwner = await fs.stat(path.join(data, "state", "sandboxes"));
  assert.notEqual(originalOwner.uid, 0);
  assert.equal(old.Config.User, `${originalOwner.uid}:${originalOwner.gid}`);
  assert.equal(
    old.Mounts.find((mount) => mount.Destination === "/workspace").Source,
    path.join(data, "state", "sandboxes"),
  );
  assert.equal(
    docker([
      "exec",
      old.Id,
      "cat",
      `/workspace/${path.basename(privatePath)}/private-marker`,
    ]).trim(),
    "private-data",
  );
  const source = path.join(data, "state", "sandboxes", "large.dat");
  const large = await fs.open(source, "wx");
  try {
    await large.write(Buffer.from("large-begin"), 0, 11, 0);
    await large.truncate(largeBytes);
    await large.write(Buffer.from("large-end"), 0, 9, largeBytes - 9);
  } finally {
    await large.close();
  }
  await fs.writeFile(path.join(data, "state", "sandboxes", "notes.md"), "shared-notes");
  const tree = path.join(data, "state", "sandboxes", "project");
  await fs.mkdir(tree);
  for (let index = 0; index < files; index++) {
    await fs.writeFile(path.join(tree, `file-${index}`), `value-${index}`);
  }
  const sourceIdentity = await fs.stat(source, { bigint: true });
  const refreshedAtMs = Date.now();
  for (let index = 0; index < sandboxes; index++) {
    assert.equal(
      (await rpc("projects.moveSessionOptions", { sessionKey: sessionKey(`private${index}`) }))
        .available,
      true,
    );
  }
  assertPrivateRuntimes(privateRuntimes, "published fixture", refreshedAtMs);
  await stopGateway("SIGTERM", true);
  if (sampleIndex !== "interruption") {
    const dedicated = "/data/state/sandboxes/shared-a4d26868";
    dexec(["mkdir", "-m", "700", dedicated]);
    dexec(["chown", "--reference=/data/state/sandboxes", dedicated]);
  }
  const [npmMajor, npmMinor] = dexec(["npm", "--version"]).trim().split(".").map(Number);
  assert(Number.isSafeInteger(npmMajor) && Number.isSafeInteger(npmMinor), "Invalid npm version");
  dexec([
    "npm",
    "install",
    "--global",
    "--prefix",
    "/opt/measure",
    "--no-audit",
    "--no-fund",
    ...(npmMajor > 11 || (npmMajor === 11 && npmMinor >= 16)
      ? ["--allow-scripts=file:/candidate.tgz"]
      : []),
    "/candidate.tgz",
  ]);
  dexec([
    "sh",
    "-c",
    "test ! -e /app/.openclaw-lifecycle-pending && test ! -e /app/dist/openclaw-install-guard",
  ]);
  const actual = JSON.parse(
    dexec([
      "node",
      "-e",
      "process.stdout.write(require('node:fs').readFileSync('/app/dist/build-info.json','utf8'))",
    ]),
  );
  assert.deepEqual(actual, expected[arm]);
  for (const saved of privateRuntimes) {
    const container = inspect(saved.containerName);
    assert.equal(container.Id, saved.id, "Package installation changed a private generation");
    assert.equal(container.Name, saved.name, "Package installation renamed a private runtime");
    if (!container.State.Running) {
      docker(["start", saved.id]);
      assert.equal(inspect(saved.id).State.Running, true);
    }
  }
  await startFilesPeer();
  return { old, privateRuntimes, privatePath, source, sourceIdentity };
}
function assertPrivateRuntimes(privateRuntimes, stage, lastUsedSince) {
  const entries = list();
  for (const saved of privateRuntimes) {
    const bindings = entries.filter((entry) => entry.containerName === saved.containerName);
    assert.equal(bindings.length, 1, `${stage}: private registry binding changed`);
    const binding = bindings[0];
    assertSandboxUpgradeRegistration(binding, saved);
    assert.equal(binding.running, true, `${stage}: private registry runtime is not running`);
    if (lastUsedSince !== undefined) {
      assert(binding.lastUsedAtMs >= lastUsedSince, `${stage}: private runtime was not refreshed`);
    }
    const container = inspect(saved.containerName);
    assert.equal(
      container.Id,
      saved.id,
      `${stage}: original private name resolves to a replacement`,
    );
    assert.equal(container.Name, saved.name, `${stage}: private runtime was renamed`);
    assert.equal(container.State.Running, true, `${stage}: private runtime stopped`);
  }
}
async function runSample(arm, sampleIndex, interrupt = false) {
  const legacyBaseline = arm === "before";
  const workspaceLeaf = legacyBaseline ? "" : "shared-a4d26868";
  const expectedFilesRoot = path.posix.join("/data/state/sandboxes", workspaceLeaf);
  const beforeLoad = os.loadavg();
  const fixtureState = await fixture(arm, sampleIndex);
  const { old, privateRuntimes, privatePath, source, sourceIdentity } = fixtureState;
  const trace = randomUUID();
  const servingRecords = () => commandRecords().filter((command) => command.trace === trace);
  await fs.writeFile(path.join(proof, "measure"), "measure");
  await fs.writeFile(
    path.join(proof, "migration-target.json"),
    JSON.stringify({ id: old.Id, name: old.Name.replace(/^\//u, "") }),
  );
  if (interrupt) {
    await fs.writeFile(
      path.join(proof, "interrupt.json"),
      JSON.stringify({ operation: "stop", id: old.Id }),
    );
    void launchGateway("interrupted candidate", trace);
    await until(() => existsSync(path.join(proof, "interrupted")), "real old-container stop");
    assert.equal(inspect(old.Id).State.Running, false);
    await stopGateway("SIGKILL");
    await fs.writeFile(path.join(proof, "release"), "release");
    await fs.rm(path.join(proof, "interrupt.json"));
  }
  const sampler = await startHealthSampler();
  let readyMs;
  let readyAtMs;
  let healthRecords;
  let firstFilesMs;
  let firstFilesStartedAtMs;
  let firstFilesFinishedAtMs;
  let ownershipRecovered = false;
  try {
    readyMs = await launchGateway(`${arm} candidate`, trace);
    readyAtMs = Date.now();
    if (interrupt) {
      await filesCall("connect", { admin: true });
      await assert.rejects(
        filesCall("list", { sessionKey: sessionKey("main") }),
        /would change the container user/u,
      );
      assert.equal(inspect(old.Id).State.Running, false);
      const privateFiles = await filesCall("list", { sessionKey: sessionKey("private0") });
      assert.equal(privateFiles.response.root, privateRuntimes[0].workspaceDir);
      dexec(["chown", "--reference=/data/state/sandboxes", expectedFilesRoot]);
      ownershipRecovered = true;
    }
    await filesCall("connect");
    const firstFiles = await filesCall("list", { sessionKey: sessionKey("main") });
    assert.equal(firstFiles.response.root, expectedFilesRoot);
    if (!legacyBaseline) {
      assert(!JSON.stringify(firstFiles.response).includes("notes.md"));
      assert(!JSON.stringify(firstFiles.response).includes("private-marker"));
    }
    firstFilesStartedAtMs = firstFiles.startedAtMs;
    firstFilesMs = firstFiles.ms;
    firstFilesFinishedAtMs = firstFiles.finishedAtMs;
    await delay(Math.max(0, readyAtMs + 10_000 - Date.now()), undefined, {
      signal: cancellation.signal,
    });
  } finally {
    healthRecords = await sampler.stop();
    activeHealthSampler = undefined;
  }
  const migrationCommands = servingRecords().filter(
    (command) => command.migration && command.code === 0,
  );
  await fs.appendFile(
    output,
    `${JSON.stringify({ type: "migration-observation", arm, index: sampleIndex, interrupt, readyAtMs, migrationCommands, healthRecords })}\n`,
  );
  const overlap = healthRecords.filter(
    (request) =>
      request.status === 200 &&
      migrationCommands.some(
        (command) =>
          request.startedAtMs < command.finishedAtMs && request.finishedAtMs > command.startedAtMs,
      ),
  );
  assert.equal(
    healthRecords.filter((request) => request.startedAtMs >= readyAtMs && request.status !== 200)
      .length,
    0,
    "Unrelated health request failed after Gateway readiness",
  );
  const healthMs = overlap.map((request) => request.ms);
  const postReadyRequests = healthRecords.filter(
    (request) =>
      request.status === 200 &&
      request.startedAtMs >= readyAtMs &&
      request.startedAtMs < readyAtMs + 10_000,
  );
  assert(postReadyRequests.length > 0, "No health requests in fixed post-readiness window");
  const filesCutoverRequests = healthRecords.filter(
    (request) =>
      request.status === 200 &&
      request.startedAtMs < firstFilesFinishedAtMs &&
      request.finishedAtMs > firstFilesStartedAtMs,
  );
  const workspacePath = path.join(data, "state", "sandboxes", workspaceLeaf);
  if (!legacyBaseline) {
    await fs.copyFile(
      path.join(path.dirname(source), "notes.md"),
      path.join(workspacePath, "notes.md"),
      constants.COPYFILE_EXCL,
    );
  }
  const gatewayVerification = [];
  const assertWorkspace = async (stage) => {
    const verificationStart = servingRecords().length;
    const replacement = inspect((await admit("main")).containerName);
    owned.add(replacement.Id);
    assert.equal(replacement.Config.User, old.Config.User);
    if (!legacyBaseline) {
      assert.notEqual(replacement.Id, old.Id);
    }
    assert.equal(
      replacement.Mounts.find((mount) => mount.Destination === "/workspace").Source,
      workspacePath,
    );
    const markerPath = `/workspace/${path.basename(privatePath)}/private-marker`;
    assert.equal(docker(["exec", replacement.Id, "cat", "/workspace/notes.md"]), "shared-notes");
    assert.equal(
      await fs.readFile(path.join(path.dirname(source), "notes.md"), "utf8"),
      "shared-notes",
    );
    if (legacyBaseline) {
      assert.equal(
        docker(["exec", replacement.Id, "cat", markerPath]),
        "private-data",
        "Unpatched baseline no longer exposes private data",
      );
    } else {
      docker(["exec", replacement.Id, "test", "!", "-e", markerPath]);
    }
    assert.equal(
      await fs.readFile(path.join(privatePath, "private-marker"), "utf8"),
      "private-data",
    );
    await assertSandboxUpgradeProjectFiles(path.join(path.dirname(source), "project"), files);
    assertPrivateRuntimes(privateRuntimes, stage);
    const target = await fs.stat(source, { bigint: true });
    assert.equal(target.size, BigInt(largeBytes));
    const contents = JSON.parse(
      dexec([
        "node",
        "-e",
        "const fs=require('node:fs');const file=fs.openSync(process.argv[1],'r');try{const begin=Buffer.alloc(11);const end=Buffer.alloc(9);fs.readSync(file,begin,0,begin.length,0);fs.readSync(file,end,0,end.length,Number(process.argv[2])-end.length);process.stdout.write(JSON.stringify({begin:begin.toString(),end:end.toString()}));}finally{fs.closeSync(file)}",
        "/data/state/sandboxes/large.dat",
        String(largeBytes),
      ]),
    );
    assert.deepEqual(contents, { begin: "large-begin", end: "large-end" });
    if (arm === "after") {
      assert.equal(target.dev, sourceIdentity.dev, "Large file crossed filesystems");
      assert.equal(target.ino, sourceIdentity.ino, "Large file was replaced");
      assert.equal(
        existsSync(path.join(workspacePath, "large.dat")),
        false,
        "Large file was copied into the shared workspace",
      );
      assert.equal(
        existsSync(path.join(workspacePath, "project")),
        false,
        "Project was copied into the shared workspace",
      );
      const retained = inspect(old.Id);
      assert.equal(retained.State.Running, false, "Old broad-mount runtime restarted");
      assert(
        ["", "no"].includes(retained.HostConfig.RestartPolicy.Name),
        "Old runtime retains automatic restart",
      );
      assert.equal(retained.Name, old.Name, "Retained runtime was renamed");
    } else {
      assert.equal(target.dev, sourceIdentity.dev, "Unpatched baseline moved the ordinary file");
      assert.equal(target.ino, sourceIdentity.ino, "Unpatched baseline replaced the ordinary file");
      assert(existsSync(source), "Unpatched baseline removed the original shared file");
    }
    const records = servingRecords().slice(verificationStart);
    gatewayVerification.push({
      stage,
      commands: commandCounts(records),
      engineMs: records.reduce((total, command) => total + command.ms, 0),
    });
    return {
      before: {
        dev: String(sourceIdentity.dev),
        ino: String(sourceIdentity.ino),
        blocks: String(sourceIdentity.blocks),
      },
      after: { dev: String(target.dev), ino: String(target.ino), blocks: String(target.blocks) },
      sourceRemains: existsSync(source),
    };
  };
  const coldRecords = servingRecords();
  const coldCommands = commandCounts(coldRecords);
  assert.equal(coldCommands.export ?? 0, 0, "Automatic cutover exported a whole container");
  const fileIdentity = await assertWorkspace("cutover");
  const warmHealthMs = [];
  for (let index = 0; index < 10; index++) {
    warmHealthMs.push(await health());
  }
  const preparedStartedAtMs = performance.timeOrigin + performance.now();
  const preparedSampler = await startHealthSampler(0);
  const preparedFilesMs = [];
  const preparedFilesIntervals = [];
  let preparedHealthRecords;
  try {
    for (let index = 0; index < 5; index++) {
      const { ms, startedAtMs, finishedAtMs } = await measuredFiles(expectedFilesRoot);
      preparedFilesMs.push(ms);
      preparedFilesIntervals.push({ startedAtMs, finishedAtMs, settledAtMs: finishedAtMs });
    }
  } finally {
    preparedHealthRecords = await preparedSampler.stop();
    activeHealthSampler = undefined;
  }
  const preparedHealthOverlap = preparedHealthRecords.filter((request) =>
    preparedFilesIntervals.some(
      (interval) =>
        request.startedAtMs < interval.finishedAtMs && request.finishedAtMs > interval.startedAtMs,
    ),
  );
  assert(preparedHealthOverlap.length > 0, "No health requests during prepared Files access");
  assert(
    preparedHealthRecords.every((request) => request.status === 200),
    "Prepared Files access interrupted unrelated health requests",
  );
  const preparedFinishedAtMs = performance.timeOrigin + performance.now();
  await stopGateway("SIGTERM", true);
  const restartMs = await launchGateway(`${arm} restart`, trace);
  await filesCall("connect");
  const restartFilesMs = (await measuredFiles(expectedFilesRoot)).ms;
  await assertWorkspace("restart");
  await stopGateway("SIGTERM", true);
  const observed = commandRecords();
  const allRecords = observed.filter((command) => command.trace === trace);
  const allCommands = commandCounts(allRecords);
  const preparedRecords = allRecords.filter(
    (command) =>
      command.startedAtMs >= preparedStartedAtMs && command.startedAtMs < preparedFinishedAtMs,
  );
  const preparedCommands = commandCounts(preparedRecords);
  if (values["after-only"]) {
    assert.deepEqual(preparedCommands, {}, "Prepared Files access triggered Docker calls");
  }
  assert.equal(commandCounts(observed).export ?? 0, 0, "Restart exported a whole container");
  const row = {
    arm,
    index: sampleIndex,
    interrupt,
    commit: expected[arm].commit,
    stable: values.stable,
    sandboxes,
    files,
    largeBytes,
    readyMs,
    firstFilesMs,
    restartMs,
    restartFilesMs,
    coldCommands,
    preparedCommands,
    allCommands,
    gatewayVerification,
    verificationCommands: commandCounts(observed.filter((command) => command.trace !== trace)),
    retirement: allRecords
      .filter(
        (command) => command.migration && ["update", "stop", "rename"].includes(command.operation),
      )
      .map(({ operation, ms }) => ({ operation, ms })),
    coldEngineMs: allRecords
      .slice(0, coldRecords.length)
      .reduce((total, command) => total + command.ms, 0),
    preparedEngineMs: preparedRecords.reduce((total, command) => total + command.ms, 0),
    allEngineMs: allRecords.reduce((total, command) => total + command.ms, 0),
    fileIdentity,
    ownershipRecovered,
    containerUser: old.Config.User,
    healthMs,
    postReadyHealthMs: postReadyRequests.map((request) => request.ms),
    preparedFilesMs,
    preparedHealthMs: preparedHealthOverlap.map((request) => request.ms),
    preparedFiles: {
      intervals: preparedFilesIntervals.map((interval) =>
        withSandboxChatEngineActivity(interval, allRecords),
      ),
      healthRecords: preparedHealthOverlap,
    },
    migrationOverlap: { operations: migrationCommands, requests: overlap },
    filesCutover: {
      startedAtMs: firstFilesStartedAtMs,
      finishedAtMs: firstFilesFinishedAtMs,
      requests: filesCutoverRequests,
    },
    warmHealthMs,
    hostLoadBefore: beforeLoad,
    hostLoadAfter: os.loadavg(),
  };
  samples.push(row);
  await fs.appendFile(output, `${JSON.stringify({ type: "sample", ...row })}\n`);
  await cleanupSample();
}
const distribution = (measurements) => {
  if (measurements.length === 0) {
    return null;
  }
  return { n: measurements.length, ...getSandboxBenchmarkDistribution(measurements) };
};
const runFailures = [];
try {
  if (!values["sandbox-image"]) {
    const context = path.resolve("scripts/docker/sandbox");
    docker(["build", "-f", path.join(context, "Dockerfile"), "-t", sandboxImage, context], {
      stdio: "inherit",
    });
  }
  const sandboxImageId = JSON.parse(docker(["image", "inspect", sandboxImage]))[0].Id;
  if (values["sandbox-image"]) {
    assert.equal(sandboxImageId, values["sandbox-image-id"], "Unexpected sandbox image");
  }
  await fs.mkdir(path.dirname(output), { recursive: true });
  await fs.writeFile(
    output,
    `${JSON.stringify({
      type: "workload",
      expected,
      packageDigests,
      engine: { id: engineInfo.ID, root: engineInfo.DockerRootDir },
      sandboxImage: { reference: sandboxImage, id: sandboxImageId },
      stable: values.stable,
      arms,
      pairs,
      sandboxes,
      files,
      largeBytes,
      platform: process.platform,
      arch: process.arch,
      cpus: os.availableParallelism(),
      memoryBytes: os.totalmem(),
    })}\n`,
    { flag: "wx" },
  );
  const context = path.join(root, "image");
  await fs.mkdir(context);
  await fs.writeFile(
    path.join(context, "Dockerfile"),
    `FROM node:24.22.1-trixie-slim@sha256:43b9ba1142b8dcf33fa8f922ca1be85714adc444e0586c7cf7726daaeabc1bea\nRUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git docker-cli && rm -rf /var/lib/apt/lists/*\nRUN version="$(npm --version)" && major="\${version%%.*}" && rest="\${version#*.}" && minor="\${rest%%.*}" && if [ "$major" -gt 11 ] || { [ "$major" -eq 11 ] && [ "$minor" -ge 16 ]; }; then npm install --global --prefix /opt/measure --no-audit --no-fund --allow-scripts=openclaw openclaw@${values.stable}; else npm install --global --prefix /opt/measure --no-audit --no-fund openclaw@${values.stable}; fi && ln -s /opt/measure/lib/node_modules/openclaw /app && test ! -e /app/.openclaw-lifecycle-pending && test ! -e /app/dist/openclaw-install-guard\nWORKDIR /app\nCMD ["sleep","infinity"]\n`,
  );
  docker(["build", "-t", stableImage, context], { stdio: "inherit" });
  for (let index = 0; index < pairs; index++) {
    for (const arm of arms) {
      await runSample(arm, index);
      process.stdout.write(`${JSON.stringify({ completed: { arm, index, pairs } })}\n`);
    }
  }
  if (!values["skip-interruption"]) {
    await runSample("after", "interruption", true);
  }
  const summary = {};
  const operations = new Set(samples.flatMap((sample) => Object.keys(sample.allCommands)));
  for (const arm of arms) {
    const selected = samples.filter((sample) => sample.arm === arm && !sample.interrupt);
    summary[arm] = Object.fromEntries(
      [
        "readyMs",
        "firstFilesMs",
        "restartMs",
        "restartFilesMs",
        "coldEngineMs",
        "preparedEngineMs",
        "allEngineMs",
      ].map((key) => [key, distribution(selected.map((sample) => sample[key]))]),
    );
    summary[arm].duringUpgradeHealthMs = distribution(
      selected.flatMap((sample) => sample.healthMs),
    );
    summary[arm].duringFilesCutoverHealthMs = distribution(
      selected.flatMap((sample) => sample.filesCutover.requests.map((request) => request.ms)),
    );
    summary[arm].warmHealthMs = distribution(selected.flatMap((sample) => sample.warmHealthMs));
    for (const metric of ["postReadyHealthMs", "preparedFilesMs", "preparedHealthMs"]) {
      summary[arm][metric] = distribution(selected.flatMap((sample) => sample[metric]));
    }
    summary[arm].engineCalls = selected.map((sample) => sample.coldCommands);
    summary[arm].preparedEngineCalls = selected.map((sample) => sample.preparedCommands);
    for (const operation of operations) {
      const name = operation[0].toUpperCase() + operation.slice(1);
      for (const phase of ["cold", "prepared", "all"]) {
        summary[arm][`${phase}${name}Calls`] = distribution(
          selected.map((sample) => sample[`${phase}Commands`][operation] ?? 0),
        );
      }
    }
  }
  const regressions = [];
  const introduced = [];
  for (const before of samples.filter((row) => row.arm === "before" && !row.interrupt)) {
    const after = samples.find((row) => row.arm === "after" && row.index === before.index);
    regressions.push(
      ...getSandboxPreparedEngineRegressions(
        [{ requestCounts: before.preparedCommands }],
        [{ requestCounts: after.preparedCommands }],
        before.index,
        "prepared",
      ),
      ...getSandboxPreparedEngineRegressions(
        before.preparedFiles.intervals,
        after.preparedFiles.intervals,
        before.index,
        "preparedFiles",
      ),
    );
  }
  for (const metric of Object.keys(summary.before ?? {})) {
    if (typeof summary.before[metric]?.median !== "number" || !summary.after?.[metric]) {
      continue;
    }
    for (const percentile of ["median", "p95"]) {
      const before = summary.before[metric][percentile];
      const after = summary.after[metric][percentile];
      if (before === 0 && after > 0) {
        introduced.push({ metric, percentile, before, after });
      }
      const preparedCalls = metric.startsWith("prepared") && metric.endsWith("Calls");
      if (!preparedCalls && before > 0 && after >= before * 1.2) {
        regressions.push({ metric, percentile, before, after });
      }
    }
  }
  const retirement = samples
    .filter((sample) => sample.arm === "after" && !sample.interrupt)
    .map((sample) => ({ index: sample.index, operations: sample.retirement }));
  await fs.appendFile(
    output,
    `${JSON.stringify({ type: "summary", summary, regressions, introduced, retirement })}\n`,
  );
  process.stdout.write(
    `${JSON.stringify({ output, summary, regressions, introduced, retirement })}\n`,
  );
  if (regressions.length) {
    process.exitCode = 1;
  }
} catch (error) {
  runFailures.push(error);
}
cleaningUp = true;
try {
  await cleanupAll();
} catch (error) {
  runFailures.push(error);
}
if (runFailures.length === 1) {
  throw runFailures[0];
}
if (runFailures.length > 1) {
  throw new AggregateError(runFailures, "Workspace upgrade measurement and cleanup failed");
}

async function cleanupAll() {
  const failures = [];
  try {
    await cleanupSample();
  } catch (error) {
    failures.push(error);
  }
  if (data || owned.size) {
    try {
      await cleanupSample();
    } catch (error) {
      failures.push(error);
    }
  }
  if (data || owned.size) {
    process.stderr.write(`Retained task resources and fixture: ${root}\n`);
    throw new AggregateError(failures, "Task-owned container cleanup did not settle");
  }
  for (const image of values["sandbox-image"] ? [stableImage] : [stableImage, sandboxImage]) {
    try {
      if (docker(["image", "ls", "--quiet", image]).trim()) {
        docker(["image", "rm", image]);
      }
    } catch (error) {
      failures.push(error);
    }
  }
  assert(path.basename(root).startsWith("openclaw-sandbox-upgrade-measure-"));
  await fs.rm(root, { recursive: true, force: true });
  if (failures.length) {
    throw new AggregateError(failures, "Task-owned cleanup had failures");
  }
}
