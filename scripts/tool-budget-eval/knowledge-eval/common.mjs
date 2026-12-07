import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import experiment from "../experiment.json" with { type: "json" };
import modelCatalog from "../verified-model-catalog.json" with { type: "json" };
export const RESPONSE_MODEL_IDS = modelCatalog.responseModelIds;
export const BASE = experiment.baseCommit;
export const MODELS = experiment.models;
export const ARMS = experiment.budgets;
export const REPETITIONS = experiment.repetitions;
export const MARKED = [
  "knowledge_grep",
  "knowledge_record",
  "knowledge_remember",
  "knowledge_lookup",
  "knowledge_source_check",
  "knowledge_status",
  "knowledge_mutation",
  "knowledge_ontology",
];
export const EXPECTED = {
  0: [],
  8000: ["knowledge_grep", "knowledge_record", "knowledge_remember", "knowledge_source_check"],
  13000: MARKED,
};
export const sha = (x) => createHash("sha256").update(x).digest("hex");
export const readJson = async (p) => JSON.parse(await fs.readFile(p, "utf8"));
export async function writeJson(p, value) {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
}
export function remoteOnly() {
  assert.equal(
    process.env.KNOWLEDGE_EVAL_REMOTE,
    "1",
    "Use the destination-machine launcher to create isolated evaluation state.",
  );
  assert(
    process.env.KNOWLEDGE_EVAL_ROOT && path.isAbsolute(process.env.KNOWLEDGE_EVAL_ROOT),
    "Set a task-owned absolute KNOWLEDGE_EVAL_ROOT.",
  );
}
export function locations() {
  const root = process.env.KNOWLEDGE_EVAL_ROOT;
  const repo = process.env.KNOWLEDGE_EVAL_REPO;
  assert(root && repo && path.isAbsolute(repo), "Set KNOWLEDGE_EVAL_ROOT and KNOWLEDGE_EVAL_REPO.");
  assert(
    !root.startsWith(path.join(repo, "extensions")),
    "Keep experiment state outside plugin files.",
  );
  const port = Number(process.env.KNOWLEDGE_EVAL_PORT || 23900);
  assert(
    Number.isInteger(port) && port >= 1024 && port <= 65535 && port !== 18789,
    "Use an explicit non-default isolated Gateway port.",
  );
  return {
    root,
    repo,
    home: path.join(root, "gateway-home"),
    state: path.join(root, "state"),
    workspace: path.join(root, "participant"),
    control: path.join(root, "controller"),
    configPath: path.join(root, "state", "openclaw.json"),
    port,
  };
}
export async function enableProxyEnv(repo) {
  const require = createRequire(path.join(repo, "package.json"));
  const { EnvHttpProxyAgent, setGlobalDispatcher } = require("undici");
  process.env.NO_PROXY = [process.env.NO_PROXY, "127.0.0.1", "localhost"].filter(Boolean).join(",");
  process.env.no_proxy = process.env.NO_PROXY;
  const dispatcher = new EnvHttpProxyAgent();
  setGlobalDispatcher(dispatcher);
  return dispatcher;
}

const supervisorGraceMs = Number(process.env.TOOL_BUDGET_GRACE_MS || 20000);
const terminationCleanups = new Set();
let terminating = false;
function handleTermination(signal) {
  if (terminating) return;
  terminating = true;
  const code = signal === "SIGINT" ? 130 : 143;
  const timeout = setTimeout(() => process.exit(code), supervisorGraceMs + 3000);
  Promise.allSettled(
    [...terminationCleanups].map((cleanup) => Promise.resolve().then(cleanup)),
  ).finally(() => {
    clearTimeout(timeout);
    process.exit(code);
  });
}
export function termination(cleanup) {
  if (terminationCleanups.size === 0) {
    process.on("SIGINT", handleTermination);
    process.on("SIGTERM", handleTermination);
  }
  terminationCleanups.add(cleanup);
  return () => {
    terminationCleanups.delete(cleanup);
    if (terminationCleanups.size === 0 && !terminating) {
      process.removeListener("SIGINT", handleTermination);
      process.removeListener("SIGTERM", handleTermination);
    }
  };
}

export async function command(argv, { cwd, env = process.env, log, timeoutMs = 600000 } = {}) {
  let handle;
  if (log) handle = await fs.open(log, "a", 0o600);
  const child = spawn(argv[0], argv.slice(1), {
    cwd,
    env: { ...env, TOOL_BUDGET_GRACE_MS: String(Math.max(5000, supervisorGraceMs - 5000)) },
    detached: true,
    stdio: ["ignore", handle ? handle.fd : "pipe", handle ? handle.fd : "pipe"],
  });
  let output = "",
    errors = "";
  child.stdout?.on("data", (x) => {
    output += x;
  });
  child.stderr?.on("data", (x) => {
    errors += x;
  });
  const removeSignals = termination(() => stopProcess(child, supervisorGraceMs));
  const timer = setTimeout(() => stopProcess(child, supervisorGraceMs).catch(() => {}), timeoutMs);
  try {
    const [code, signal] = await once(child, "close");
    assert.equal(
      code,
      0,
      "Command failed: " +
        argv[0] +
        " (" +
        (signal || code) +
        ")" +
        (log ? "; see " + log : "\n" + (errors + output).slice(-4000)),
    );
    return output;
  } finally {
    clearTimeout(timer);
    removeSignals();
    await handle?.close();
  }
}
export async function stopProcess(child, graceMs = 5000) {
  if (!child?.pid) return;
  const kill = (signal) => {
    try {
      process.kill(-child.pid, signal);
    } catch (e) {
      if (e.code !== "ESRCH") throw e;
    }
  };
  const running = child.exitCode === null && child.signalCode === null;
  const exit = running ? once(child, "exit") : Promise.resolve();
  kill("SIGTERM");
  const timer = setTimeout(() => kill("SIGKILL"), graceMs);
  try {
    await exit;
  } finally {
    clearTimeout(timer);
    kill("SIGKILL");
  }
}
export async function makeConfig({ model = MODELS[0], writes, providerUrl, runName }) {
  const loc = locations();
  await fs.mkdir(loc.state, { recursive: true, mode: 0o700 });
  await fs.mkdir(loc.home, { recursive: true, mode: 0o700 });
  await fs.mkdir(loc.workspace, { recursive: true, mode: 0o700 });
  await fs.mkdir(loc.control, { recursive: true, mode: 0o700 });
  const token = randomUUID();
  const modelRef = "openai/" + model;
  const config = {
    gateway: {
      mode: "local",
      port: loc.port,
      bind: "loopback",
      auth: { mode: "token", token },
      controlUi: { enabled: false },
    },
    agents: {
      defaults: {
        model: { primary: modelRef, fallbacks: [] },
        workspace: loc.workspace,
        skipBootstrap: true,
        timeoutSeconds: 240,
        thinkingDefault: "low",
        heartbeat: { every: "0m" },
        models: {
          [modelRef]: {
            agentRuntime: { id: "openclaw" },
            params: { transport: "sse", openaiWsWarmup: false },
          },
        },
      },
    },
    plugins: {
      enabled: true,
      slots: { memory: "knowledge" },
      allow: ["openai", "knowledge"],
      entries: {
        openai: { enabled: true },
        knowledge: {
          enabled: true,
          config: {
            writesEnabled: writes,
            maintenance: { enabled: false },
            recallGate: { mode: "off" },
          },
        },
      },
    },
    skills: { allowBundled: [] },
    tools: {
      allow: ["knowledge_*", "tool_search", "tool_describe", "dispatch_action"],
      codeMode: false,
      toolSearch: { enabled: true, mode: "tools", searchDefaultLimit: 5, maxSearchLimit: 10 },
    },
    browser: { enabled: false },
    update: { checkOnStart: false },
    cron: { enabled: false },
  };
  if (providerUrl) {
    assert(
      process.env.OPENAI_API_KEY,
      "Provide OPENAI_API_KEY through the destination environment or protected egress.",
    );
    const catalogPath = process.env.KNOWLEDGE_EVAL_MODEL_CATALOG;
    assert(
      catalogPath,
      "Provide a verified model-catalog JSON with source and checkedAt; do not invent model limits.",
    );
    const catalog = await readJson(catalogPath);
    assert(
      catalog.source && catalog.checkedAt && catalog.models?.some((x) => x.id === model),
      "Catalog provenance/model missing.",
    );
    config.models = {
      mode: "merge",
      providers: {
        openai: {
          api: "openai-responses",
          apiKey: { source: "env", provider: "default", id: "OPENAI_API_KEY" },
          baseUrl: providerUrl,
          agentRuntime: { id: "openclaw" },
          models: catalog.models,
        },
      },
    };
  }
  await writeJson(loc.configPath, config);
  const redacted = structuredClone(config);
  redacted.gateway.auth.token = "<isolated-gateway-token>";
  await writeJson(path.join(loc.control, runName + ".config.json"), redacted);
  return {
    ...loc,
    config,
    token,
    env: {
      ...process.env,
      HOME: loc.home,
      OPENCLAW_HOME: loc.home,
      OPENCLAW_STATE_DIR: loc.state,
      OPENCLAW_CONFIG_PATH: loc.configPath,
      OPENCLAW_GATEWAY_PORT: String(loc.port),
      OPENCLAW_DISABLE_BONJOUR: "1",
      OPENCLAW_NO_AUTO_UPDATE: "1",
      NODE_USE_ENV_PROXY: "1",
    },
  };
}
export async function startGateway(ctx, { onSpawn } = {}) {
  const reservation = createServer();
  reservation.listen(ctx.port, "127.0.0.1");
  await once(reservation, "listening");
  await new Promise((resolve, reject) =>
    reservation.close((error) => (error ? reject(error) : resolve())),
  );
  const logPath = path.join(ctx.control, "gateway-" + Date.now() + ".log");
  const log = await fs.open(logPath, "a", 0o600);
  const child = spawn(
    process.execPath,
    [
      path.join(ctx.repo, "openclaw.mjs"),
      "gateway",
      "run",
      "--bind",
      "loopback",
      "--port",
      String(ctx.port),
    ],
    { cwd: ctx.repo, env: ctx.env, detached: true, stdio: ["ignore", log.fd, log.fd] },
  );
  await log.close();
  onSpawn?.(child);
  let stopping;
  const stop = () => (stopping ||= stopProcess(child).finally(() => removeSignals()));
  const removeSignals = termination(stop);
  const deadline = Date.now() + 120000;
  try {
    while (true) {
      assert(child.exitCode === null, "Gateway exited; see " + logPath);
      try {
        if ((await fetch("http://127.0.0.1:" + ctx.port + "/readyz")).ok) break;
      } catch {}
      assert(Date.now() < deadline, "Gateway readiness timeout; see " + logPath);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const require = createRequire(path.join(ctx.repo, "package.json"));
    const { GatewayClient } = await import(
      pathToFileURL(require.resolve("openclaw/plugin-sdk/gateway-runtime")).href
    );
    const events = [];
    const client = await new Promise((resolve, reject) => {
      const c = new GatewayClient({
        url: "ws://127.0.0.1:" + ctx.port,
        token: ctx.token,
        deviceIdentity: null,
        clientName: "gateway-client",
        mode: "backend",
        role: "operator",
        scopes: ["operator.admin", "operator.read", "operator.write"],
        onHelloOk: () => resolve(c),
        onConnectError: reject,
        onEvent: (event) => events.push(event),
      });
      c.start();
    });
    return {
      child,
      client,
      events,
      logPath,
      stop: async () => {
        client.stop();
        await stop();
      },
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
export function unwrapTool(value) {
  const result = value?.output ?? value?.result ?? value;
  if (result?.isError || value?.ok === false)
    throw new Error("Tool rejected: " + JSON.stringify(result));
  if (result?.details && typeof result.details === "object") return result.details;
  if (result?.structuredContent) return result.structuredContent;
  for (const part of result?.content || [])
    if (part.type === "text") {
      try {
        return JSON.parse(part.text);
      } catch {}
    }
  return result;
}
export async function invoke(ctx, tool, args) {
  const response = await fetch("http://127.0.0.1:" + ctx.port + "/tools/invoke", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + ctx.token },
    body: JSON.stringify({ tool, args, sessionKey: "agent:main:main" }),
    signal: AbortSignal.timeout(120000),
  });
  const raw = await response.json();
  assert(response.ok && raw.ok !== false, "Tool HTTP failed: " + JSON.stringify(raw));
  return unwrapTool(raw);
}
export async function settled(ctx, requestId, initial) {
  let result = await invoke(ctx, "knowledge_mutation", { requestId, includeFiles: false });
  if (result.receipt?.state === "accepted") {
    await invoke(ctx, "knowledge_resume", { requestId });
    result = await invoke(ctx, "knowledge_mutation", { requestId, includeFiles: false });
  }
  assert.equal(
    result.receipt?.state,
    "published",
    "Unsettled seed write: preserve original requestId and receipt; " +
      JSON.stringify({ requestId, initial, result }),
  );
  return result.receipt;
}
