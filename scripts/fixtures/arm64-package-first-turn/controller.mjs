import { spawn } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { PROTOCOL_VERSION } from "/source/packages/gateway-protocol/src/version.ts";
import { applyMockOpenAiModelConfig } from "/source/scripts/e2e/lib/fixtures/mock-openai-config.mjs";
import { createGatewayWsClient } from "/source/scripts/lib/gateway-ws-client.ts";
const mono = () => Number(process.hrtime.bigint() / 1000n),
  origin = mono(),
  MARKER = "ARM_CA4_EXPECTED_REPLY";
const PRECHAT_REPORT = fs.existsSync("/proof/prechat-report.json");
const HEADLESS = false,
  DELAY_PICKER = false,
  MODEL_ID = "gpt-5.4-mini",
  MODEL_REF = "openai/" + MODEL_ID,
  UNMATCHED_MARKER = "ARM_UNMATCHED_MODEL_REPLY";
const canonical = (x) =>
  Array.isArray(x)
    ? x.map(canonical)
    : x && typeof x === "object"
      ? Object.fromEntries(
          Object.keys(x)
            .sort()
            .map((k) => [k, canonical(x[k])]),
        )
      : x;
const configHash = (x) =>
  createHash("sha256")
    .update(JSON.stringify(canonical(x)))
    .digest("hex");
const state = {
  arm: DELAY_PICKER ? "delayed-picker" : "original-order",
  uiGate: HEADLESS ? "intentionally-disabled" : "required",
  stage: "setup",
  timeline: [],
  ready: false,
  ack: false,
  ackMonoUs: null,
  reply: false,
  picker: false,
  ui: false,
  soak: false,
  prePickerSoak: false,
  prePickerSoakReady: 0,
  soakReady: 0,
  pickerSent: false,
  pickerSentMonoUs: null,
  pickerReturnedMonoUs: null,
  persistedReplyMonoUs: null,
  mockBefore: null,
  mockAfter: null,
};
const step = (s) => {
  state.stage = s;
  state.timeline.push([s, mono()]);
  fs.writeFileSync(
    "/out/state.json",
    JSON.stringify({ stage: s, ack: state.ack, ackMonoUs: state.ackMonoUs }),
  );
};
const requireTrue = (x, label) => {
  if (!x) throw new Error(label);
};
const env = {
  PATH: process.env.PATH,
  HOME: "/tmp/fixture",
  TMPDIR: "/tmp",
  LANG: "C.UTF-8",
  NO_COLOR: "1",
  MALLOC_ARENA_MAX: "2",
  OPENAI_API_KEY: "public-invalid-offline-fixture",
  OPENCLAW_CONFIG_PATH: "/tmp/fixture/openclaw.json",
  OPENCLAW_STATE_DIR: "/tmp/fixture/state",
  OPENCLAW_HOME: "/tmp/fixture",
  OPENCLAW_NO_RESPAWN: "1",
  npm_config_update_notifier: "false",
};
if (PRECHAT_REPORT) env.NODE_OPTIONS = "--report-exclude-env --report-exclude-network";
let mock, gateway, client;
let gatewayExit = null,
  mockExit = null;
const manifest = JSON.parse(fs.readFileSync("/proof/manifest.json", "utf8")),
  phases = manifest.phases,
  plugins = manifest.plugins;
const pluginFd = fs.openSync("/out/plugin-startup.jsonl", "a");
let pluginRows = 0;
const phaseFd = fs.openSync("/out/phases.jsonl", "a");
let phaseRows = 0,
  phaseDropped = 0;
function drain(stream, which) {
  let buf = "";
  stream.on("data", (d) => {
    buf += d.toString();
    if (buf.length > 65536) {
      buf = buf.slice(-32768);
      phaseDropped++;
    }
    let n;
    while ((n = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, n);
      buf = buf.slice(n + 1);
      const pt = /startup trace: plugins\.gateway-load\.plugin\.([a-zA-Z0-9_-]+)(.*)/u.exec(line);
      if (pt && pluginRows < 128) {
        const code = plugins.indexOf(pt[1]) + 1;
        if (code) {
          const numbers = {};
          for (const v of pt[2].matchAll(/([A-Za-z][A-Za-z0-9]*)=([0-9.]+)/gu)) {
            if (["modulePreparationMs", "loadMs", "registerMs", "workersStarted"].includes(v[1]))
              numbers[v[1]] = Number(v[2]);
          }
          fs.writeSync(
            pluginFd,
            JSON.stringify([
              which,
              mono(),
              code,
              numbers.modulePreparationMs ?? null,
              numbers.loadMs ?? null,
              numbers.registerMs ?? null,
              numbers.workersStarted ?? null,
              /plugin-generation-preparation/u.test(pt[2]) ? 1 : 0,
            ]) + "\n",
          );
          pluginRows++;
        }
      }
      const m = /startup phase: ([a-zA-Z0-9_.-]+)(.*)/u.exec(line);
      if (!m) continue;
      const code = phases.indexOf(m[1]) + 1;
      if (!code) continue;
      if (phaseRows++ >= 512) {
        phaseDropped++;
        continue;
      }
      const numbers = {};
      for (const v of m[2].matchAll(/([A-Za-z][A-Za-z0-9]*)=([0-9.]+)(?:ms|Mb)?/gu)) {
        if (["total", "rssMb", "heapUsedMb", "workerHeapMb", "workers"].includes(v[1]))
          numbers[v[1]] = Number(v[2]);
      }
      const samples = /workerHeapSamples=(\d+)\/(\d+)/u.exec(m[2]);
      const duration = /^\s+([0-9.]+)ms/u.exec(m[2]);
      fs.writeSync(
        phaseFd,
        JSON.stringify([
          which,
          mono(),
          code,
          Number(m[2].includes(" starting ")),
          numbers.total ?? null,
          duration ? Number(duration[1]) : null,
          numbers.rssMb ?? null,
          numbers.heapUsedMb ?? null,
          numbers.workers ?? null,
          samples ? Number(samples[1]) : null,
          samples ? Number(samples[2]) : null,
          numbers.workerHeapMb ?? null,
        ]) + "\n",
      );
    }
  });
}

const getJson = async (url) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(2000) });
  return { status: r.status, data: await r.json() };
};
const wire = async () => {
  try {
    const v = (await getJson("http://127.0.0.1:19882/health")).data;
    const r = v.requests;
    return {
      id: r.id,
      ingress: r.ingress,
      selections: r.selections,
      catalogGets: Number.isSafeInteger(r.catalogGets) ? r.catalogGets : null,
    };
  } catch {
    return null;
  }
};
async function stop(c) {
  if (!c || c.exitCode !== null || c.signalCode !== null) return;
  c.kill("SIGTERM");
  await Promise.race([new Promise((r) => c.once("close", r)), sleep(3000)]);
  if (c.exitCode === null && c.signalCode === null) {
    c.kill("SIGKILL");
    await new Promise((r) => c.once("close", r));
  }
}
try {
  fs.mkdirSync("/tmp/fixture/workspace", { recursive: true, mode: 0o700 });
  requireTrue(!fs.existsSync("/tmp/fixture/state"), "fresh-state");
  const config = {
    gateway: {
      mode: "local",
      bind: "loopback",
      port: 18789,
      auth: { mode: "token", token: "public-isolated-fixture-token" },
    },
    agents: {
      defaults: {
        workspace: "/tmp/fixture/workspace",
        thinkingDefault: "off",
        skipBootstrap: true,
      },
      entries: { main: {} },
    },
  };
  applyMockOpenAiModelConfig(config, { mockPort: 19882, modelRef: MODEL_REF });
  config.agents.defaults.model = { primary: MODEL_REF, fallbacks: [] };
  config.agents.entries.main.model = { primary: MODEL_REF, fallbacks: [] };
  requireTrue(!Object.hasOwn(config.gateway, "controlUi"), "unexpected-control-ui-owner");
  if (HEADLESS) config.gateway.controlUi = { enabled: false };
  const normalized = structuredClone(config);
  normalized.gateway.auth.token = "<synthetic-token>";
  normalized.agents.defaults.workspace = "<fresh-empty-workspace>";
  normalized.models.providers.openai.baseUrl = "<local-synthetic-openai>";
  state.configIdentity = {
    schema: 1,
    normalized: canonical(normalized),
    sha256: configHash(normalized),
  };
  const common = structuredClone(normalized);
  if (HEADLESS) delete common.gateway.controlUi;
  state.configIdentity.commonSha256 = configHash(common);
  fs.writeFileSync(
    "/tmp/fixture/mock-response-control.json",
    JSON.stringify({ models: { [MODEL_ID]: { text: MARKER } } }),
    { mode: 0o600 },
  );
  const expectedConfig = JSON.parse(fs.readFileSync("/proof/config-contract.json", "utf8"));
  requireTrue(
    state.configIdentity.sha256 === expectedConfig[HEADLESS ? "headless" : "default"] &&
      state.configIdentity.commonSha256 === expectedConfig.common &&
      expectedConfig.model === MODEL_REF,
    "config-contract",
  );
  fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, JSON.stringify(config), { mode: 0o600 });
  mock = spawn(process.execPath, ["/proof/mock.bundle.mjs"], {
    env: {
      PATH: env.PATH,
      HOME: env.HOME,
      MOCK_PORT: "19882",
      MOCK_BIND_HOST: "127.0.0.1",
      SUCCESS_MARKER: UNMATCHED_MARKER,
      MOCK_RESPONSE_CONTROL: "/tmp/fixture/mock-response-control.json",
    },
    stdio: ["ignore", "ignore", "ignore"],
  });
  state.mockPid = mock.pid;
  mock.once("exit", (code, signal) => {
    mockExit = { code, signal };
  });
  for (let i = 0; i < 100; i++) {
    state.mockBefore = await wire();
    if (state.mockBefore) break;
    await sleep(100);
  }
  requireTrue(state.mockBefore, "mock-ready");
  step("launch");
  gateway = spawn("python3", ["/proof/launch.py"], { env, stdio: ["ignore", "pipe", "pipe"] });
  gateway.once("exit", (code, signal) => {
    gatewayExit = { code, signal, monoUs: mono() };
  });
  drain(gateway.stdout, 1);
  drain(gateway.stderr, 2);
  for (let i = 0; i < 480; i++) {
    try {
      const r = await getJson("http://127.0.0.1:18789/readyz");
      if (r.status === 200 && r.data.ready === true) {
        state.ready = true;
        break;
      }
    } catch {}
    if (gatewayExit) break;
    await sleep(250);
  }
  requireTrue(state.ready, "strict-ready");
  step("ready");
  client = createGatewayWsClient({
    url: "ws://127.0.0.1:18789",
    handshakeTimeoutMs: 15000,
    openTimeoutMs: 15000,
  });
  await client.waitOpen();
  const call = async (method, params, timeout = 20000) => {
    const r = await client.request(method, params, timeout);
    requireTrue(r.ok, "rpc-" + method);
    return r.payload;
  };
  step("connect");
  await call("connect", {
    minProtocol: PROTOCOL_VERSION,
    maxProtocol: PROTOCOL_VERSION,
    client: {
      id: "gateway-client",
      displayName: "isolated-arm-proof",
      version: "1.0.0",
      platform: "linux",
      mode: "backend",
    },
    role: "operator",
    scopes: ["operator.read", "operator.write", "operator.admin"],
    caps: [],
    auth: { token: "public-isolated-fixture-token" },
  });
  if (PRECHAT_REPORT) {
    const birth = (pid) =>
      Number(fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1).split(" ")[19]);
    step("prechat-report");
    fs.writeFileSync(
      "/out/prechat-ready.tmp",
      JSON.stringify({
        schema: 1,
        controller: [process.pid, birth(process.pid)],
        gateway: [gateway.pid, birth(gateway.pid)],
        monoUs: mono(),
      }),
      { mode: 0o600, flag: "wx" },
    );
    fs.renameSync("/out/prechat-ready.tmp", "/out/prechat-ready.json");
    const deadline = Date.now() + 15000;
    while (!fs.existsSync("/out/prechat-done.json")) {
      requireTrue(!gatewayExit && Date.now() < deadline, "prechat-report-timeout");
      await sleep(50);
    }
    const done = JSON.parse(fs.readFileSync("/out/prechat-done.json", "utf8"));
    requireTrue(
      done.schema === 1 &&
        done.gateway[0] === gateway.pid &&
        done.gateway[1] === birth(gateway.pid),
      "prechat-report-binding",
    );
    state.prechatReportComplete = true;
    step("prechat-report-complete");
  } else {
    const sessionKey = "agent:main:arm-ca4-first-chat",
      runId = randomUUID();
    step("chat");
    const accepted = await call("chat.send", {
      sessionKey,
      message: "Reply with exactly " + MARKER + " and no other text.",
      idempotencyKey: runId,
    });
    state.ack =
      accepted?.runId === runId && ["started", "accepted", "ok"].includes(accepted?.status);
    requireTrue(state.ack, "chat-ack");
    state.ackMonoUs = mono();
    step("wait");
    const waited = await call("agent.wait", { runId, timeoutMs: 90000 }, 95000);
    state.waitStatus = ["ok", "error", "timeout"].indexOf(waited?.status) + 1;
    requireTrue(waited?.status === "ok" && waited?.runId === runId, "agent-wait");
    step("history");
    const history = await call("chat.history", { sessionKey, limit: 10 });
    state.reply =
      history?.messages?.some(
        (m) =>
          m.role === "assistant" &&
          (m.content === MARKER ||
            (Array.isArray(m.content) &&
              m.content.some((b) => b.type === "text" && b.text === MARKER))),
      ) === true;
    requireTrue(state.reply, "reply-marker");
    state.persistedReplyMonoUs = mono();
    if (!HEADLESS) {
      step("ui");
      const html = await fetch("http://127.0.0.1:18789/", { signal: AbortSignal.timeout(10000) });
      const body = await html.text();
      state.ui = html.status === 200 && body.includes("<html");
      requireTrue(state.ui, "ui-index");
    } else state.ui = null;
    if (DELAY_PICKER) {
      step("pre-picker-soak");
      for (let i = 0; i < 12; i++) {
        await sleep(5000);
        const r = await getJson("http://127.0.0.1:18789/readyz");
        requireTrue(r.status === 200 && r.data.ready === true, "pre-picker-soak-ready");
        state.prePickerSoakReady++;
      }
      state.prePickerSoak = true;
      step("pre-picker-soak-complete");
    }
    step("picker");
    state.pickerSent = true;
    state.pickerSentMonoUs = mono();
    const models = await call(
      "models.list",
      { view: "configured", agentId: "main", sessionKey, refresh: false },
      60000,
    );
    state.pickerReturnedMonoUs = mono();
    state.picker =
      models?.models?.some((m) => m.provider === "openai" && m.id === MODEL_ID) === true;
    state.modelCount = Array.isArray(models?.models) ? models.models.length : null;
    requireTrue(state.picker, "configured-picker");
    step("soak");
    let health = 0;
    for (let i = 0; i < 12; i++) {
      await sleep(5000);
      const r = await getJson("http://127.0.0.1:18789/readyz");
      requireTrue(r.status === 200 && r.data.ready === true, "soak-ready");
      health++;
      state.soakReady = health;
    }
    state.soak = true;
    state.soakReady = health;
    step("complete");
  }
} catch (e) {
  state.failedStage = state.stage;
  state.failureClass = e?.name === "Error" ? 1 : e?.name === "TimeoutError" ? 2 : 0;
  state.stage = "failed";
} finally {
  state.mockAfter = await wire();
  state.sameMock =
    !!state.mockBefore && !!state.mockAfter && state.mockBefore.id === state.mockAfter.id;
  const before = state.mockBefore,
    after = state.mockAfter;
  state.exactModelIngress =
    !!before &&
    !!after &&
    state.sameMock &&
    Number.isSafeInteger(before.catalogGets) &&
    before.catalogGets === 0 &&
    Number.isSafeInteger(after.catalogGets) &&
    after.catalogGets >= 0 &&
    Object.values(before.ingress).every((n) => n === 0) &&
    Object.values(before.selections).every((n) => n === 0) &&
    after.ingress.responses > 0 &&
    after.ingress.responses === after.selections.model &&
    after.ingress.chatCompletions === 0 &&
    after.ingress.embeddings === 0 &&
    after.ingress.other === 0 &&
    after.selections.global === 0 &&
    after.selections.automaticText === 0 &&
    after.selections.automaticTool === 0;
  if (state.stage === "complete" && !state.exactModelIngress) {
    state.stage = "failed";
    state.failedStage = "model-ingress";
    state.failureClass = 1;
  }
  state.syntheticAcceptance =
    state.stage === "complete" &&
    state.ready &&
    state.ack &&
    state.reply &&
    state.picker &&
    state.soak &&
    (HEADLESS || state.ui) &&
    state.exactModelIngress;
  state.defaultMockFunctionalPass = !HEADLESS && state.syntheticAcceptance;
  for (const k of ["mockBefore", "mockAfter"]) if (state[k]) delete state[k].id;
  state.stopRequestedMonoUs = mono();
  client?.close();
  await stop(gateway);
  await stop(mock);
  state.gatewayExit = gatewayExit;
  state.mockExit = mockExit;
  state.phaseRows = phaseRows;
  state.phaseDropped = phaseDropped;
  state.originMonoUs = origin;
  state.endMonoUs = mono();
  fs.writeFileSync("/out/result.json", JSON.stringify(state), { mode: 0o600 });
  while (!fs.existsSync("/out/host-collected")) await sleep(100);
}
