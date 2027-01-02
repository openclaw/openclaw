import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GatewayClientRequestError } from "../../packages/gateway-client/src/request-error.js";
import { GATEWAY_SERVER_CAPS } from "../../packages/gateway-protocol/src/server-capabilities.js";
import {
  configureExecutionIdentityAdmissionSink,
  hasExecutionIdentityAdmissionSink,
} from "../audit/execution-identity-admission.js";
import { recordAgentRunTerminalOutcome } from "../channels/turn/agent-run-terminal-outcome.js";
import {
  formatCliFailureLines,
  formatCliJsonFailure,
  formatCliOperatorError,
} from "../cli/failure-output.js";
import type { OpenClawConfig } from "../config/config.js";
import { GatewayFeatureUnsupportedError } from "../gateway/call-required-features.js";
import { createGatewayUnreachableTransportError } from "../gateway/transport-error.js";
import * as processSignalBridge from "../infra/process-signal-bridge.js";
import { captureNativeSignalBridge } from "../infra/process-signal-bridge.test-support.js";
import { SqliteSchemaVersionError } from "../infra/sqlite-user-version.js";
import { loggingState } from "../logging/state.js";
import type { RuntimeEnv } from "../runtime.js";
import { createDeferredCore } from "../shared/deferred.js";
import { createCanonicalAgentConfigFixture } from "../test-utils/config-roster.js";
import { agentCliCommand } from "./agent-via-gateway.js";
import {
  createExplicitSystemAgentConfig,
  createGatewayNormalCloseError,
  createGatewayTimeoutError,
  gatewaySuccessReply,
  remoteGatewayConfig,
  settleGatewayAgentRequest,
} from "./agent-via-gateway.test-support.js";
import type { agentCommand as AgentCommand } from "./agent.js";

const createNativeBridge = processSignalBridge.createProcessSignalBridge;

const loadConfig = vi.hoisted(() => vi.fn());
const loadConfigWithShellEnvFallback = vi.hoisted(() => vi.fn());
const loadRuntimeConfig = vi.hoisted(() => vi.fn());
const callGateway = vi.hoisted(() => vi.fn());
const agentCommand = vi.hoisted(() => vi.fn());
const agentModuleLoadCount = vi.hoisted(() => vi.fn());
const loadAgentSessionModuleMock = vi.hoisted(() => vi.fn());
const startOneShotDiagnosticsExporters = vi.hoisted(() => vi.fn());
const auditRecorderMocks = vi.hoisted(() => ({
  create: vi.fn(),
  recordExecutionIdentity: vi.fn(() => true),
  stop: vi.fn(async () => {}),
}));

function createRuntime() {
  return { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
}
const runtime: RuntimeEnv = createRuntime();
const jsonRuntime = { ...createRuntime(), writeJson: vi.fn(), writeStdout: vi.fn() };

function mockConfig(storePath: string, overrides?: Partial<OpenClawConfig>) {
  const config = {
    agents: {
      defaults: {
        timeoutSeconds: 600,
        ...overrides?.agents?.defaults,
      },
      ...(overrides?.agents?.ownership ? { ownership: overrides.agents.ownership } : {}),
      ...(overrides?.agents?.entries ? { entries: overrides.agents.entries } : {}),
    },
    session: {
      store: storePath,
      mainKey: "main",
      ...overrides?.session,
    },
    gateway: overrides?.gateway,
    logging: overrides?.logging,
  };
  loadConfig.mockReturnValue(config);
  loadConfigWithShellEnvFallback.mockResolvedValue(config);
  loadRuntimeConfig.mockReturnValue(config);
}

function createTempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-agent-cli-"));
  const store = path.join(dir, "sessions.json");
  mockConfig(store);
  return { dir, store };
}
let testStore: ReturnType<typeof createTempStore>;

type CommandOptions = Parameters<typeof agentCliCommand>[0];
let signalCaptures: ReturnType<typeof captureNativeSignalBridge>[] = [];
let originalExitCode: NodeJS.Process["exitCode"];

function captureAgentCliSignals() {
  const signals = captureNativeSignalBridge(createNativeBridge);
  signalCaptures.push(signals);
  vi.spyOn(processSignalBridge, "createProcessSignalBridge").mockImplementationOnce(signals.create);
  return signals;
}

function runText(options: CommandOptions, output = runtime) {
  return agentCliCommand({ message: "hi", ...options }, output);
}
function runTo(options: CommandOptions = {}) {
  return runText({ to: "+1555", ...options });
}
function runJson(options: CommandOptions) {
  return runText(options, jsonRuntime);
}
function runMessageFile(messageFile: string) {
  return agentCliCommand({ messageFile, sessionKey: "agent:main:incident-42" }, runtime);
}

function mockGatewaySuccessReply(text = "hello") {
  callGateway.mockResolvedValue(gatewaySuccessReply(text));
}

function expectUncalled(...mocks: unknown[]) {
  for (const mock of mocks) {
    expect(mock).not.toHaveBeenCalled();
  }
}

function expectCliError(error: Error, provenance = {}) {
  expect(formatCliJsonFailure(error, { env: {} })).toEqual({
    ok: false,
    error: { type: "cli_error", message: error.message },
    ...provenance,
  });
}

function mockRemoteGatewayRoster(ownership: "sole" | "legacy" | "explicit", agents = ["ops"]) {
  callGateway.mockImplementation(async (requestValue) => {
    const request = requireRecord(requestValue, "gateway request");
    return request.method === "agents.list"
      ? {
          defaultId: "ops",
          ownership,
          selectionRequired: ownership === "explicit",
          mainKey: "remote-main",
          scope: "per-sender",
          agents: agents.map((id) => ({ id })),
        }
      : gatewaySuccessReply("remote");
  });
}

function localResult(text = "local") {
  return {
    payloads: [{ text }],
    meta: { durationMs: 1, agentMeta: { sessionId: "s", provider: "p", model: "m" } },
  } as unknown as Awaited<ReturnType<typeof AgentCommand>>;
}

function mockLocalAgentReply(text = "local") {
  agentCommand.mockImplementationOnce(async (_opts, rt) => {
    rt?.log?.(text);
    return localResult(text);
  });
}

const requireRecord = createRequireRecord("record", "expected-label-object-short");

function gatewayRequest(index = 0) {
  return requireRecord(callGateway.mock.calls[index]?.[0], "gateway request");
}

function gatewayParams(index = 0) {
  return requireRecord(gatewayRequest(index).params, "gateway request params");
}

const backendAuthority = {
  clientName: "gateway-client",
  mode: "backend",
  scopes: ["operator.admin"],
};

function mockAbortableAgent(
  handleAgent: (request: Record<string, unknown>) => Promise<unknown>,
  handleFallback?: (request: Record<string, unknown>) => unknown,
) {
  callGateway.mockImplementation(async (value: unknown) => {
    const request = requireRecord(value, "gateway request");
    if (request.method === "agent") {
      return handleAgent(request);
    }
    if (request.method === "chat.abort" && handleFallback) {
      return handleFallback(request);
    }
    throw new Error(`unexpected gateway method ${String(request.method)}`);
  });
}

function expectNoSignalListeners(signals: ReturnType<typeof captureAgentCliSignals>) {
  expect([signals.listenerCount("SIGTERM"), signals.listenerCount("SIGINT")]).toEqual([0, 0]);
}

function rejectOnGatewayAbort(signal: AbortSignal | undefined, onAbort?: () => Promise<void>) {
  return new Promise<never>((_, reject) => {
    signal?.addEventListener(
      "abort",
      () => {
        void (async () => {
          await onAbort?.();
          reject(Object.assign(new Error("gateway request aborted"), { name: "AbortError" }));
        })();
      },
      { once: true },
    );
  });
}

type AcceptingRequest = { onAccepted?: (payload: unknown) => void };

function loseAcceptedTurn(error: Error) {
  return async (request: AcceptingRequest) => {
    request.onAccepted?.({
      status: "accepted",
      runId: "idem-1",
      sessionKey: "agent:main:restart",
    });
    throw error;
  };
}

type GatewaySignalAbort = (
  request: (method: string, params?: unknown, opts?: GatewayAbortCall["opts"]) => Promise<unknown>,
) => Promise<void>;

type GatewayAbortCall = {
  method: string;
  params: unknown;
  opts?: { timeoutMs?: number | null };
};

async function waitForGatewayCall(expectedCalls = 1) {
  await vi.waitFor(() => expect(callGateway).toHaveBeenCalledTimes(expectedCalls));
}

async function expectGatewayFailure(error: Error, runId?: string) {
  const signal = captureAgentCliSignals();
  const humanBefore = formatCliFailureLines({ title: "failed", error, env: {} });
  await expect(
    runJson({ sessionKey: "agent:ops:run-proof", runId: "local-idempotency", json: true }),
  ).rejects.toBe(error);
  expectCliError(error, runId ? { runId, origin: "gateway" } : {});
  expect(formatCliFailureLines({ title: "failed", error, env: {} })).toEqual(humanBefore);
  expect(callGateway).toHaveBeenCalledOnce();
  expect(agentCommand).not.toHaveBeenCalled();
  expect(signal.listenerCount("SIGINT") + signal.listenerCount("SIGTERM")).toBe(0);
}

function mockMessages(mock: unknown): string[] {
  const calls = (mock as { mock?: { calls?: unknown[][] } }).mock?.calls ?? [];
  return calls.map(([message]) => String(message));
}

vi.mock("../config/gateway-dispatch-config.js", () => ({
  readGatewayDispatchConfig: loadConfig,
  readGatewayDispatchConfigWithShellEnvFallback: loadConfigWithShellEnvFallback,
}));
// mock-isolation: Gateway dispatch fixtures control runtime config without loading operator state.
vi.mock("../config/io.js", () => ({
  getRuntimeConfig: loadRuntimeConfig,
  captureRuntimeConfigAsyncReader: () => async () => loadRuntimeConfig(),
  loadConfig: loadRuntimeConfig,
}));
vi.mock("../cli/local-state-owner.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runWithLocalStateOwner: async (params: { runLocal: () => unknown }) => params.runLocal(),
}));
// mock-isolation: exercise dispatch without opening a live Gateway connection.
vi.mock("../gateway/call.js", () => ({
  callGateway,
  isGatewayCredentialsRequiredError: (value: unknown) =>
    value instanceof Error && value.name === "GatewayCredentialsRequiredError",
  isGatewayExplicitAuthRequiredError: (value: unknown) =>
    value instanceof Error && value.name === "GatewayExplicitAuthRequiredError",
  isGatewayTransportError(value: unknown) {
    if (!(value instanceof Error) || value.name !== "GatewayTransportError") {
      return false;
    }
    const kind = (value as { kind?: unknown }).kind;
    return kind === "closed" || kind === "timeout";
  },
  randomIdempotencyKey: () => `idem-${(idempotencyKeyCount.value += 1)}`,
}));
const idempotencyKeyCount = vi.hoisted(() => ({ value: 0 }));
beforeEach(() => {
  idempotencyKeyCount.value = 0;
});
vi.mock("./agent.js", () => {
  agentModuleLoadCount();
  return { agentCommand };
});
vi.mock("../plugins/one-shot-diagnostics.js", () => ({
  startOneShotDiagnosticsExporters,
}));
vi.mock("../audit/audit-recorder.js", () => ({
  createAuditEventRecorder: (...args: unknown[]) => {
    auditRecorderMocks.create(...args);
    return {
      recordExecutionIdentity: auditRecorderMocks.recordExecutionIdentity,
      stop: auditRecorderMocks.stop,
    };
  },
}));

let originalForceConsoleToStderr = false;

beforeEach(() => {
  originalExitCode = process.exitCode;
  process.exitCode = undefined;
  signalCaptures = [];
  vi.clearAllMocks();
  startOneShotDiagnosticsExporters.mockReset();
  startOneShotDiagnosticsExporters.mockResolvedValue(null);
  vi.stubEnv("OPENCLAW_GATEWAY_URL", "");
  vi.doMock("./agent/session.runtime.js", async (importOriginal) => {
    loadAgentSessionModuleMock();
    return await importOriginal<typeof import("./agent/session.runtime.js")>();
  });
  originalForceConsoleToStderr = loggingState.forceConsoleToStderr;
  loggingState.forceConsoleToStderr = false;
  testStore = createTempStore();
});

afterEach(() => {
  try {
    for (const capture of signalCaptures) {
      capture.dispose();
    }
    fs.rmSync(testStore.dir, { recursive: true, force: true });
    vi.doUnmock("./agent/session.runtime.js");
    vi.unstubAllEnvs();
    configureExecutionIdentityAdmissionSink(() => false)();
    vi.useRealTimers();
    loggingState.forceConsoleToStderr = originalForceConsoleToStderr;
  } finally {
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
  }
});

it.each(["", "   "])("rejects blank --to %j before local or Gateway dispatch", async (to) => {
  for (const local of [false, true]) {
    await expect(runText({ local, to })).rejects.toMatchObject({
      name: "ExpectedCliError",
      message: "--to must not be blank",
    });
  }
  expectUncalled(callGateway, agentCommand);
});

it.each([
  { message: "hi", clientName: "cli", mode: "cli" },
  { message: "/reset check status", clientName: "gateway-client", mode: "backend" },
])(
  "uses $mode authority with the local gateway for $message",
  async ({ message, clientName, mode }) => {
    mockConfig(testStore.store, { agents: { ownership: "explicit", entries: { solo: {} } } });
    const thinkingClamp =
      "Thinking level clamped to off for ollama/llama3.2 (requested high; preference retained).";
    callGateway.mockResolvedValue({
      ...gatewaySuccessReply("hello"),
      result: {
        payloads: [{ text: "hello" }],
        meta: { requestShaping: { thinking: "off", thinkingClamp } },
      },
    });

    await agentCliCommand({ message, to: "+1555", timeout: "20" }, runtime);

    expect(callGateway).toHaveBeenCalledTimes(1);
    const request = gatewayRequest();
    expect(request).toMatchObject({
      clientName,
      mode,
      scopes: ["operator.admin"],
      caps: ["chat-only-assistant-text", "questions-in-chat-only"],
      timeoutMs: null,
      params: { message, agentId: "solo", timeout: 20 },
    });
    expect(request.params).not.toHaveProperty("cleanupBundleMcpOnRunEnd");
    expectUncalled(agentCommand, agentModuleLoadCount);
    expect(runtime.log).toHaveBeenCalledWith("hello");
    expect(runtime.log).toHaveBeenCalledWith(thinkingClamp);
    expectUncalled(startOneShotDiagnosticsExporters, loadRuntimeConfig);
  },
);

it("passes TRACEPARENT through an agent model override without changing backend authority", async () => {
  const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
  vi.stubEnv("TRACEPARENT", traceparent);
  mockConfig(testStore.store, { agents: { ownership: "explicit", entries: { solo: {} } } });
  callGateway.mockResolvedValue(gatewaySuccessReply("done"));
  await agentCliCommand({ message: "hi", to: "+1555", model: "test/example" }, runtime);
  const request = gatewayRequest();
  expect(request).toMatchObject({
    ...backendAuthority,
    method: "agent",
    params: { model: "test/example" },
  });
  const traceRequest = request.traceRequest;
  if (typeof traceRequest !== "function") {
    throw new Error("Expected the CLI trace callback on the agent RPC");
  }
  expect(traceRequest("connect")).toBeUndefined();
  expect(traceRequest("agent")).toMatchObject({ traceparent });
});

it("keeps ordinary gateway URL override runs least-privilege", async () => {
  vi.stubEnv("OPENCLAW_GATEWAY_URL", "wss://gateway-override.example");
  mockRemoteGatewayRoster("sole");

  await runTo();

  expect(callGateway).toHaveBeenCalledTimes(2);
  const request = gatewayRequest(1);
  expect(request).toMatchObject({ clientName: "cli", mode: "cli" });
  expect(request).not.toHaveProperty("scopes");
});

it("uses the explicit remote selection and session-id contract", async () => {
  mockConfig(testStore.store, remoteGatewayConfig);
  mockRemoteGatewayRoster("explicit", ["ops", "research"]);
  await expect(runText({})).rejects.toMatchObject({
    code: "AGENT_SELECTION_REQUIRED",
    agentIds: ["ops", "research"],
  });
  expect(callGateway).toHaveBeenCalledOnce();

  mockRemoteGatewayRoster("explicit", ["ops", "research"]);
  await runText({ sessionId: "remote-session" });
  const request = requireRecord(callGateway.mock.calls.at(-1)?.[0], "agent request");
  expect(request.params).toMatchObject({
    agentId: undefined,
    sessionId: "remote-session",
    sessionKey: undefined,
  });
  expect(loadAgentSessionModuleMock).not.toHaveBeenCalled();
});

it("forwards a remote bare key unchanged with an explicit agent", async () => {
  mockConfig(testStore.store, remoteGatewayConfig);
  await runText({ agent: "ops", sessionKey: "incident-42" });

  expect(gatewayParams()).toMatchObject({ agentId: "ops", sessionKey: "incident-42" });
  expect(loadAgentSessionModuleMock).not.toHaveBeenCalled();
});

it.each([
  ["retained-owner scoped main", "work", "per-sender", "agent:ops:work"],
  ["retained-owner global", "main", "global", undefined],
  ["persisted fixed-store global", "main", "global", "global"],
] as const)(
  "dispatches a bare turn to the %s session",
  async (name, mainKey, scope, sessionKey) => {
    const agents = {
      ownership: "explicit" as const,
      defaults: { sessionStore: { agentId: "ops" } },
      entries: { ops: {}, research: {} },
    };
    const config =
      name === "persisted fixed-store global"
        ? { agents, session: { scope } }
        : createCanonicalAgentConfigFixture({
            agents: { list: [{ id: "ops", default: true }, { id: "research" }] },
            session: { mainKey, scope },
          }).config;
    mockConfig(testStore.store, config);
    mockGatewaySuccessReply();
    await runText({});
    expect(gatewayRequest().params).toMatchObject({ agentId: undefined, sessionKey });
  },
);

it("keeps an ownerless explicit global session fail-closed through --local", async () => {
  mockConfig(testStore.store, {
    agents: { entries: { ops: {}, research: {} } },
    session: { scope: "global" },
  });
  const runtimeConfig = loadRuntimeConfig();
  loadRuntimeConfig.mockReturnValue({
    ...runtimeConfig,
    agents: { ...runtimeConfig.agents, ownership: "explicit" },
  });

  await expect(runText({ local: true, sessionKey: "global" })).rejects.toMatchObject({
    code: "AGENT_SELECTION_REQUIRED",
  });
  expect(agentCommand).not.toHaveBeenCalled();
});

it.each([false, true])("reads literal UTF-8 files (symlink chain=%s)", async (symlinks) => {
  const { dir } = testStore;
  const messageFile = path.join(dir, process.platform === "win32" ? "task.md" : " task.md ");
  const messageBody = 'first line\n```json\n{"ok":true}\n```\nsecond line\n';
  fs.writeFileSync(messageFile, `\uFEFF${messageBody}`, "utf8");
  if (process.platform !== "win32") {
    fs.writeFileSync(messageFile.trim(), "wrong neighboring prompt", "utf8");
  }
  let inputFile = messageFile;
  if (symlinks) {
    for (const name of ["link-a.md", "link-b.md", "link-c.md"]) {
      const link = path.join(dir, name);
      fs.symlinkSync(inputFile, link);
      inputFile = link;
    }
  }
  mockGatewaySuccessReply();

  await runMessageFile(inputFile);

  expect(callGateway).toHaveBeenCalledTimes(1);
  expect(gatewayParams()).toMatchObject({
    message: messageBody,
    sessionKey: "agent:main:incident-42",
  });
  expect(gatewayRequest().config).toBe(loadConfig.mock.results[0]?.value);
  expectUncalled(agentCommand, loadAgentSessionModuleMock);
});

it.each([
  ["missing", "Message file not found"],
  ["invalid UTF-8", "Message file must be valid UTF-8"],
  ["oversized", "File exceeds 4194304 bytes"],
  ["directory", "Message file is a directory:"],
])("rejects a %s message file before dispatch", async (kind, error) => {
  const { dir } = testStore;
  const messageFile = path.join(dir, "message");
  if (kind === "invalid UTF-8") {
    fs.writeFileSync(messageFile, Buffer.from([0xff]));
  } else if (kind === "oversized") {
    fs.writeFileSync(messageFile, Buffer.alloc(5 * 1024 * 1024, "x"));
  } else if (kind === "directory") {
    fs.mkdirSync(messageFile);
  }
  await expect(runMessageFile(messageFile)).rejects.toThrow(error);
  expect(callGateway).not.toHaveBeenCalled();
});

it.skipIf(process.platform !== "linux")(
  "reads a procfs file-descriptor link without resolving it to a pathname",
  async () => {
    const { dir } = testStore;
    const realFile = path.join(dir, "procfs-source.md");
    fs.writeFileSync(realFile, "hello from procfs descriptor", "utf-8");
    const sourceHandle = await fs.promises.open(realFile, "r");
    fs.unlinkSync(realFile);
    try {
      await runMessageFile(`/proc/self/fd/${sourceHandle.fd}`);
    } finally {
      await sourceHandle.close();
    }

    expect(callGateway).toHaveBeenCalledTimes(1);
    expect(gatewayParams().message).toBe("hello from procfs descriptor");
  },
);

it.skipIf(process.platform === "win32")("reads a FIFO message file until EOF", async () => {
  const { dir } = testStore;
  const messageFile = path.join(dir, "pipe.md");
  execFileSync("mkfifo", [messageFile]);
  mockGatewaySuccessReply();

  const dispatch = runMessageFile(messageFile);
  const writer = (async () => {
    const handle = await fs.promises.open(messageFile, "w");
    try {
      await handle.writeFile("hello from fifo");
    } finally {
      await handle.close();
    }
  })();
  await dispatch;
  await writer;

  expect(callGateway).toHaveBeenCalledTimes(1);
  expect(gatewayParams().message).toBe("hello from fifo");
});

it("uses an agent-scoped --to value as the gateway session selector", async () => {
  const sessionKey = "agent:main:openclaw-weixin:direct:o9cq802hhmfc@im.wechat";
  mockGatewaySuccessReply();

  await runText({ to: sessionKey });

  expect(callGateway).toHaveBeenCalledTimes(1);
  expect(gatewayParams()).toMatchObject({ sessionKey, to: undefined });
  expectUncalled(agentCommand, loadAgentSessionModuleMock);
});

it("retries gateway dispatch with shell env fallback for env URL auth", async () => {
  const fastConfig = loadConfig();
  loadConfig.mockReset();
  loadConfig.mockReturnValueOnce(fastConfig);
  loadConfigWithShellEnvFallback.mockReset();
  loadConfigWithShellEnvFallback.mockResolvedValueOnce(fastConfig);
  const authError = new Error("gateway url override requires explicit credentials");
  authError.name = "GatewayExplicitAuthRequiredError";
  callGateway.mockRejectedValueOnce(authError);
  mockGatewaySuccessReply();

  await runText({ sessionKey: "agent:main:incident-42" });

  expect(loadConfig).toHaveBeenCalledTimes(1);
  expect(loadConfig).toHaveBeenCalledWith();
  expect(loadConfigWithShellEnvFallback).toHaveBeenCalledTimes(1);
  expect(loadConfigWithShellEnvFallback).toHaveBeenCalledWith();
  expect(callGateway).toHaveBeenCalledTimes(2);
});

it("retries gateway dispatch with shell env fallback on a state database schema refusal and preserves it if the retry still refuses", async () => {
  const fastConfig = loadConfig();
  const refusal = new SqliteSchemaVersionError("State database uses newer schema version 999.");

  loadConfig.mockReset();
  loadConfig.mockReturnValueOnce(fastConfig);
  loadConfigWithShellEnvFallback.mockReset();
  loadConfigWithShellEnvFallback.mockResolvedValueOnce(fastConfig);
  callGateway.mockRejectedValueOnce(refusal);
  mockGatewaySuccessReply();

  await runText({ sessionKey: "agent:main:incident-42" });

  expect(loadConfigWithShellEnvFallback).toHaveBeenCalledTimes(1);
  expect(callGateway).toHaveBeenCalledTimes(2);

  loadConfig.mockReset();
  loadConfig.mockReturnValueOnce(fastConfig);
  loadConfigWithShellEnvFallback.mockReset();
  loadConfigWithShellEnvFallback.mockResolvedValueOnce(fastConfig);
  callGateway.mockReset();
  callGateway.mockRejectedValueOnce(refusal).mockRejectedValueOnce(refusal);

  await expect(runText({ sessionKey: "agent:main:incident-42" })).rejects.toBe(refusal);
  expect(loadConfigWithShellEnvFallback).toHaveBeenCalledTimes(1);
  expect(callGateway).toHaveBeenCalledTimes(2);
});

it.each([
  ["incident-42", "agent:ops:incident-42"],
  ["unknown", "unknown"],
])("normalizes the implicit-owner session key %s to %s", async (sessionKey, expected) => {
  mockConfig(testStore.store, createExplicitSystemAgentConfig("ops", ["ops", "main"]));
  mockGatewaySuccessReply();

  await runText({ sessionKey });

  expect(callGateway).toHaveBeenCalledTimes(1);
  expect(gatewayParams()).toMatchObject({ agentId: undefined, sessionKey: expected });
});

it("exits for successful gateway runs when SIGTERM arrives before return", async () => {
  const signals = captureAgentCliSignals();
  mockGatewaySuccessReply();
  const signalRuntime = { ...createRuntime(), log: vi.fn(() => signals.emit("SIGTERM")) };

  const result = await runText({ to: "+1555" }, signalRuntime);

  expect(result).toBeUndefined();
  expect(callGateway).toHaveBeenCalledTimes(1);
  expect(agentCommand).not.toHaveBeenCalled();
  expect(signalRuntime.log).toHaveBeenCalledWith("hello");
  expect(signalRuntime.exit).toHaveBeenCalledWith(143);
});

it.each([
  ["accepted", "run-signal", "agent:main:explicit:reset-run"],
  ["recipient", "recipient-pre-accepted-run", "agent:ops:main"],
  ["not-started", "", ""],
  ["retry", "pre-accepted-run", "agent:main:main"],
  ["fallback", "pre-accepted-run", "agent:main:main"],
  ["model-fallback", "run-model-fallback", "agent:main:main"],
])("settles SIGTERM for %s gateway routing", async (mode, runId, sessionKey) => {
  const accepted = mode === "accepted",
    recipient = mode === "recipient";
  const retry = ["retry", "fallback", "model-fallback"].includes(mode);
  const fallback = mode.endsWith("fallback");
  const model = mode === "model-fallback" ? "ollama/qwen3.5:9b" : undefined;
  if (recipient) {
    mockConfig(testStore.store, {
      agents: { entries: { main: {}, ops: {} } },
      session: { dmScope: "per-channel-peer" },
    });
  }
  const signals = captureAgentCliSignals(),
    started = createDeferredCore();
  const aborts: GatewayAbortCall[] = [];
  let fallbackAbort: Record<string, unknown> | undefined;
  mockAbortableAgent(
    async (request) => {
      const signal = request.signal as AbortSignal | undefined;
      if (mode === "not-started") {
        return rejectOnGatewayAbort(signal);
      }
      const params = requireRecord(request.params, "gateway agent params");
      if (recipient) {
        expect(params).toMatchObject({
          agentId: "ops",
          channel: "whatsapp",
          to: "+15551234567",
          idempotencyKey: runId,
        });
        expect(params.sessionKey).toBeUndefined();
      } else if (retry) {
        expect(params.idempotencyKey).toBe(model ? "idem-1" : runId);
      }
      if (model) {
        expect(request).toMatchObject(backendAuthority);
      }
      if (accepted || model) {
        const onAccepted = request.onAccepted as ((payload: unknown) => void) | undefined;
        onAccepted?.({
          status: "accepted",
          runId,
          ...(accepted ? { sessionKey, agentId: "main" } : {}),
        });
      }
      const onSignalAbort = request.onSignalAbort as GatewaySignalAbort | undefined;
      started.resolve();
      return rejectOnGatewayAbort(signal, async () => {
        await onSignalAbort?.(async (method, abortParams, opts) => {
          aborts.push({ method, params: abortParams, opts });
          const aborted = !retry || (!fallback && aborts.length >= 3);
          return { ok: true, aborted, runIds: aborted ? [runId] : [] };
        });
      });
    },
    fallback
      ? (request) => {
          fallbackAbort = request;
          return { ok: true, aborted: true, runIds: [runId] };
        }
      : undefined,
  );
  const run = runTo(
    recipient
      ? { agent: "ops", channel: "whatsapp", to: "+15551234567", runId }
      : retry
        ? { runId: model ? undefined : runId, model }
        : {},
  );
  if (retry) {
    await Promise.race([run, started.promise]);
    expect(callGateway).toHaveBeenCalledTimes(1);
    vi.useFakeTimers();
  } else {
    await waitForGatewayCall();
  }
  signals.emit("SIGTERM");
  if (accepted) {
    expectNoSignalListeners(signals);
  }
  if (retry) {
    await vi.runAllTimersAsync();
  }
  await run;
  expect(runtime.exit).toHaveBeenCalledWith(143);
  if (!recipient) {
    expect(callGateway).toHaveBeenCalledTimes(fallback ? 2 : 1);
  }
  if (mode === "not-started") {
    expectNoSignalListeners(signals);
    return;
  }
  const lastAbort = aborts.at(-1);
  if (retry) {
    expect(aborts).toHaveLength(fallback ? 5 : 3);
    expect(lastAbort).toEqual({
      method: "chat.abort",
      opts: { timeoutMs: 2_000 },
      params: { sessionKey, runId },
    });
    expectNoSignalListeners(signals);
  } else {
    expect(lastAbort?.method).toBe("chat.abort");
    expect(lastAbort?.params).toEqual({
      sessionKey,
      runId,
      ...(accepted ? { agentId: "main" } : {}),
    });
    if (accepted) {
      expect(lastAbort?.opts).toEqual({ timeoutMs: 2_000 });
    }
  }
  if (fallback) {
    expect(fallbackAbort).toMatchObject({ method: "chat.abort", timeoutMs: 2_000 });
    expect(fallbackAbort?.params).toEqual({ sessionKey, runId });
    expect(fallbackAbort?.config).toBe(loadConfig.mock.results[0]?.value);
    if (model) {
      expect(fallbackAbort).toMatchObject(backendAuthority);
    }
  }
});

it.each([
  { signal: "SIGTERM", exitCode: 143, outcome: "reject" },
  { signal: "SIGINT", exitCode: 130, outcome: "failed" },
] as const)(
  "releases local state after $signal ($outcome)",
  async ({ signal, exitCode, outcome }) => {
    const signals = captureAgentCliSignals();
    const started = createDeferredCore();
    agentCommand.mockImplementationOnce(async (opts: { abortSignal?: AbortSignal }) => {
      expect(opts.abortSignal).toBeInstanceOf(AbortSignal);
      return await new Promise((resolve, reject) => {
        opts.abortSignal?.addEventListener(
          "abort",
          () => {
            if (outcome === "failed") {
              resolve(
                recordAgentRunTerminalOutcome(
                  { payloads: [], meta: { aborted: true } },
                  "failed",
                ) as unknown as Awaited<ReturnType<typeof AgentCommand>>,
              );
              return;
            }
            const err = new Error("local agent aborted");
            err.name = "AbortError";
            reject(err);
          },
          { once: true },
        );
        started.resolve();
      });
    });

    const run = runTo({ local: true });
    await Promise.race([run, started.promise]);
    expect(agentCommand).toHaveBeenCalledTimes(1);
    signals.emit(signal);

    await expect(run).resolves.toBeUndefined();
    expect(callGateway).not.toHaveBeenCalled();
    expect(runtime.exit).toHaveBeenCalledWith(exitCode);
    expectNoSignalListeners(signals);
  },
);

function createGatewayRefusedError(code = "ECONNREFUSED") {
  return createGatewayUnreachableTransportError({
    cause: Object.assign(new AggregateError([], ""), { code }),
    connectionDetails: {
      url: "ws://localhost:18789",
      urlSource: "local loopback",
      message: "Gateway target: ws://localhost:18789",
    },
  });
}

function createGatewayRestartUpgradeError() {
  return new GatewayClientRequestError({
    code: "UNAVAILABLE",
    message: "gateway rejected websocket upgrade (HTTP 503)",
    retryable: true,
    details: { reason: "websocket-upgrade-rejected", httpStatus: 503 },
  });
}

it("waits out a Gateway restart of about 16 seconds before the turn is sent", async () => {
  vi.useFakeTimers();
  const gatewayStarted = createDeferredCore();
  callGateway
    .mockImplementationOnce(async () => {
      gatewayStarted.resolve();
      throw createGatewayRefusedError();
    })
    .mockRejectedValueOnce(createGatewayRestartUpgradeError())
    .mockRejectedValueOnce(createGatewayRefusedError())
    .mockRejectedValueOnce(createGatewayRefusedError())
    .mockResolvedValueOnce(gatewaySuccessReply("hello"));

  const run = runText({ sessionKey: "agent:main:restart" });
  await gatewayStarted.promise;
  await vi.advanceTimersByTimeAsync(18_000);
  await run;

  expect(callGateway).toHaveBeenCalledTimes(5);
  expect(mockMessages(runtime.error)).toEqual([
    "Gateway refused the connection; retrying in 1000ms before failing.",
    "Gateway is restarting; retrying in 2000ms before failing.",
    "Gateway refused the connection; retrying in 5000ms before failing.",
    "Gateway refused the connection; retrying in 10000ms before failing.",
  ]);
  expect(runtime.log).toHaveBeenCalledWith("hello");
});

it.each([
  { earlier: "unsent", reconnect: createGatewayRefusedError },
  { earlier: "accepted", reconnect: createGatewayRefusedError },
  { earlier: "accepted", reconnect: createGatewayRestartUpgradeError },
] as const)(
  "gives up on a $reconnect.name reconnect after a $earlier turn",
  async ({ earlier, reconnect }) => {
    vi.useFakeTimers();
    const error = reconnect();
    const gatewayStarted = createDeferredCore();
    callGateway.mockImplementation(async (request: { onAccepted?: (payload: unknown) => void }) => {
      gatewayStarted.resolve();
      if (earlier !== "unsent" && callGateway.mock.calls.length === 1) {
        if (earlier === "accepted") {
          request.onAccepted?.({ status: "accepted", runId: "gateway-run" });
        }
        throw Object.assign(createGatewayNormalCloseError(), { requestDispatched: true });
      }
      throw error;
    });

    const rejection = expect(runText({ sessionKey: "agent:main:restart" })).rejects.toBe(error);
    await gatewayStarted.promise;
    await vi.advanceTimersByTimeAsync(earlier === "unsent" ? 18_000 : 600_000);
    await rejection;

    const resends = callGateway.mock.calls.slice(1).map(([request]) => request);
    expect(resends.length).toBeGreaterThanOrEqual(4);
    expect(resends.every((request) => request.requiredCapabilities.length === 1)).toBe(
      earlier !== "unsent",
    );
    expect(mockMessages(runtime.error).join("\n").includes("may still be running")).toBe(
      earlier !== "unsent",
    );
  },
);

it.each([1000, 1005, 1006, 1012])(
  "waits for the Gateway after close %i and resends only where the reply can be looked up",
  async (code) => {
    vi.useFakeTimers();
    const lost = Object.assign(createGatewayNormalCloseError(), { code, requestDispatched: true });
    callGateway.mockImplementationOnce(loseAcceptedTurn(lost));
    for (let refused = 0; refused < 6; refused += 1) {
      callGateway.mockRejectedValueOnce(createGatewayRefusedError());
    }
    callGateway.mockRejectedValueOnce(createGatewayRefusedError("ECONNRESET"));
    callGateway.mockResolvedValueOnce(gatewaySuccessReply("saved reply"));

    const run = runText({ sessionKey: "agent:main:restart" });
    await vi.advanceTimersByTimeAsync(150_000);
    await run;

    const calls = callGateway.mock.calls.map(([request]) => request);
    expect(calls).toHaveLength(9);
    expect(calls[0].requiredCapabilities).toEqual([]);
    expect(calls[8].requiredCapabilities).toEqual([GATEWAY_SERVER_CAPS.AGENT_RESEND_REPLY]);
    expect(new Set(calls.map(({ params }) => params.idempotencyKey)).size).toBe(1);
    expect(runtime.log).toHaveBeenCalledWith("saved reply");
    expect(mockMessages(runtime.error)[0]).toContain("Lost the connection to the Gateway");
  },
);

it("resends an accepted message only to the chat that accepted it", async () => {
  vi.useFakeTimers();
  const lost = Object.assign(createGatewayNormalCloseError(), {
    code: 1012,
    requestDispatched: true,
  });
  callGateway.mockImplementationOnce(loseAcceptedTurn(lost));
  callGateway.mockResolvedValueOnce(gatewaySuccessReply("saved reply"));

  const run = runText({ sessionId: "deferred-session" });
  await vi.advanceTimersByTimeAsync(10_000);
  await run;

  expect(gatewayParams(0)).toMatchObject({ sessionKey: undefined, createSessionIfMissing: true });
  expect(gatewayParams(1)).toMatchObject({
    sessionKey: "agent:main:restart",
    createSessionIfMissing: false,
  });
});

it("keeps the accepted chat and the time left when only an agent was named", async () => {
  vi.useFakeTimers();
  const lost = Object.assign(createGatewayNormalCloseError(), {
    code: 1012,
    requestDispatched: true,
  });
  callGateway.mockImplementationOnce(loseAcceptedTurn(lost));
  callGateway.mockResolvedValueOnce(gatewaySuccessReply("saved reply"));

  const startedAt = Date.now();
  const run = runText({ agent: "main", timeout: "20" });
  await vi.advanceTimersByTimeAsync(10_000);
  await run;

  expect(gatewayParams(0).sessionKey).toBeUndefined();
  expect(gatewayParams(1)).toMatchObject({ agentId: "main", sessionKey: "agent:main:restart" });
  const deadlines = callGateway.mock.calls.map(([request]) => request.startupDeadlineMs);
  expect(deadlines).toEqual([undefined, startedAt + 20_000]);
});

it.each([1000, 1006, 1012])(
  "does not resend after close %i when the Gateway never confirmed the message",
  async (code) => {
    vi.useFakeTimers();
    const lost = Object.assign(createGatewayNormalCloseError(), { code, requestDispatched: true });
    callGateway.mockRejectedValue(lost);

    const rejection = expect(runText({ sessionKey: "agent:main:restart" })).rejects.toBe(lost);
    await vi.advanceTimersByTimeAsync(60_000);
    await rejection;

    expect(callGateway).toHaveBeenCalledTimes(1);
    expect(mockMessages(runtime.error).join("\n")).toContain("may still be running");
  },
);

it("keeps waiting when the Gateway reports a turn stopped by its restart", async () => {
  vi.useFakeTimers();
  const stopped = { runId: "run-1", status: "timeout", summary: "aborted", stopReason: "restart" };
  callGateway.mockResolvedValueOnce(stopped);
  callGateway.mockResolvedValueOnce(stopped);
  callGateway.mockRejectedValueOnce(createGatewayRefusedError());
  callGateway.mockResolvedValueOnce(gatewaySuccessReply("resumed reply"));

  const run = runText({ sessionKey: "agent:main:restart" });
  await vi.advanceTimersByTimeAsync(60_000);
  await run;

  const calls = callGateway.mock.calls.map(([request]) => request);
  expect(calls).toHaveLength(4);
  expect(calls[1].requiredCapabilities).toEqual([GATEWAY_SERVER_CAPS.AGENT_RESEND_REPLY]);
  expect(new Set(calls.map(({ params }) => params.idempotencyKey)).size).toBe(1);
  expect(runtime.log).toHaveBeenCalledWith("resumed reply");
  expect(process.exitCode).toBe(0);
});

it("stops waiting 10 minutes after a turn was stopped by a restart", async () => {
  vi.useFakeTimers();
  const startedAt = Date.now();
  callGateway.mockResolvedValue({
    runId: "run-1",
    status: "timeout",
    summary: "aborted",
    stopReason: "restart",
  });
  let gaveUpAt: number | undefined;
  const run = runText({ sessionKey: "agent:main:restart" }).catch((error: unknown) => {
    gaveUpAt = (Date.now() - startedAt) / 1_000;
    return error;
  });
  await vi.advanceTimersByTimeAsync(700_000);

  expect(String(await run)).toContain("The Gateway restarted before this turn finished.");
  expect(gaveUpAt).toBe(600);
  expect(callGateway.mock.calls.length).toBeGreaterThan(1);
  expect(mockMessages(runtime.error).join("\n")).toContain("may still be running");
});

it.each([1000, 1012])(
  "does not resend to a Gateway that cannot look up the reply after close %i",
  async (code) => {
    vi.useFakeTimers();
    const unsupported = new GatewayFeatureUnsupportedError("unsupported");
    callGateway
      .mockImplementationOnce(
        loseAcceptedTurn(
          Object.assign(createGatewayNormalCloseError(), { code, requestDispatched: true }),
        ),
      )
      .mockRejectedValueOnce(unsupported);

    const rejection = expect(runText({ sessionKey: "agent:main:restart" })).rejects.toBe(
      unsupported,
    );
    await vi.advanceTimersByTimeAsync(60_000);
    await rejection;

    expect(callGateway).toHaveBeenCalledTimes(2);
    expect(callGateway.mock.calls[1]?.[0].requiredCapabilities).toEqual([
      GATEWAY_SERVER_CAPS.AGENT_RESEND_REPLY,
    ]);
    expect(mockMessages(runtime.error).join("\n")).toContain("may still be running");
  },
);

it.each([true, false])(
  "handles an interrupt while waiting for the Gateway to return (reachable: %s)",
  async (reachable) => {
    vi.useFakeTimers();
    const signals = captureAgentCliSignals();
    callGateway.mockImplementation(async (request) => {
      if (request.method === "chat.abort") {
        if (!reachable) {
          throw createGatewayRefusedError();
        }
        return { ok: true, aborted: true, runIds: ["run-1"] };
      }
      if (request.signal?.aborted) {
        throw Object.assign(new Error("gateway request aborted for agent"), { name: "AbortError" });
      }
      request.onAccepted?.({
        status: "accepted",
        runId: "run-1",
        sessionKey: "agent:main:restart",
      });
      throw Object.assign(createGatewayNormalCloseError(), { code: 1012, requestDispatched: true });
    });

    const run = runText({ sessionKey: "agent:main:restart" });
    await vi.waitFor(() =>
      expect(mockMessages(runtime.error).join("\n")).toContain("waiting up to"),
    );
    signals.emit("SIGINT");
    await run;

    const aborts = callGateway.mock.calls.filter(([request]) => request.method === "chat.abort");
    expect(aborts.map(([request]) => request.params)).toEqual([
      { sessionKey: "agent:main:restart", runId: "run-1" },
    ]);
    expect(mockMessages(runtime.error).join("\n").includes("may still be running")).toBe(
      !reachable,
    );
    expect(runtime.exit).toHaveBeenCalledWith(130);
  },
);

it.each([
  { timeout: undefined, secondLossAt: undefined, limit: 600 },
  { timeout: undefined, secondLossAt: 300, limit: 900 },
  { timeout: "30", secondLossAt: undefined, limit: 30 },
  { timeout: "1200", secondLossAt: undefined, limit: 1_200 },
])(
  "gives up on a Gateway that stays away: timeout $timeout, second loss at $secondLossAt",
  async ({ timeout, secondLossAt, limit }) => {
    vi.useFakeTimers();
    const startedAt = Date.now();
    const elapsed = () => (Date.now() - startedAt) / 1_000;
    const refused = createGatewayRefusedError();
    const lost = Object.assign(createGatewayNormalCloseError(), {
      code: 1012,
      requestDispatched: true,
    });
    let losses = [0, secondLossAt ?? Infinity];
    let lastLossAt = 0;
    callGateway.mockImplementation(async (request: AcceptingRequest) => {
      if (elapsed() >= losses[0]!) {
        losses = losses.slice(1);
        lastLossAt = elapsed();
        return await loseAcceptedTurn(lost)(request);
      }
      throw refused;
    });
    let gaveUpAt: number | undefined;
    const run = runText({ sessionKey: "agent:main:restart", timeout }).catch((error: unknown) => {
      gaveUpAt = elapsed();
      return error;
    });
    await vi.advanceTimersByTimeAsync((limit + 60) * 1_000);

    expect(await run).toBe(refused);
    expect(gaveUpAt).toBeCloseTo(secondLossAt ? lastLossAt + 600 : limit, 0);
    const messages = mockMessages(runtime.error);
    expect(messages.at(-1)).toContain("may still be running");
    expect(messages.length).toBeLessThanOrEqual(limit / 60 + 3);
  },
);

it("does not call the Gateway again once the wait is over", async () => {
  vi.useFakeTimers();
  const startedAt = Date.now();
  const calledAt: number[] = [];
  callGateway.mockImplementation(async (request: AcceptingRequest) => {
    calledAt.push(Date.now() - startedAt);
    request.onAccepted?.({ status: "accepted", runId: "idem-1" });
    throw Object.assign(createGatewayNormalCloseError(), {
      code: calledAt.length === 1 ? 1012 : undefined,
      requestDispatched: calledAt.length === 1,
    });
  });

  const rejection = expect(
    runText({ sessionKey: "agent:main:restart", timeout: "3" }),
  ).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(60_000);
  await rejection;

  expect(calledAt).toEqual([0, 1_000]);
  expect(mockMessages(runtime.error).join("\n")).toContain("may still be running");
});

it("says the turn may still run when interrupted before the Gateway named the chat", async () => {
  vi.useFakeTimers();
  const signals = captureAgentCliSignals();
  callGateway.mockImplementation(async (request) => {
    if (request.signal?.aborted) {
      throw Object.assign(new Error("gateway request aborted for agent"), { name: "AbortError" });
    }
    request.onAccepted?.({ status: "accepted", runId: "idem-1" });
    throw Object.assign(createGatewayNormalCloseError(), { code: 1012, requestDispatched: true });
  });

  const startedAt = Date.now();
  const run = runText({ sessionId: "deferred-session" });
  await vi.waitFor(() => expect(mockMessages(runtime.error).join("\n")).toContain("waiting up to"));
  signals.emit("SIGINT");
  await run;

  expect(Date.now() - startedAt).toBeLessThan(1_000);
  expect(mockMessages(runtime.error).join("\n")).toContain("may still be running");
  expect(runtime.exit).toHaveBeenCalledWith(130);
});

it("aborts while waiting for a transient gateway retry", async () => {
  vi.useFakeTimers();
  const signals = captureAgentCliSignals();
  callGateway.mockRejectedValueOnce(createGatewayNormalCloseError());

  const run = runTo();
  for (let attempt = 0; attempt < 10 && mockMessages(runtime.error).length === 0; attempt += 1) {
    await Promise.resolve();
  }
  signals.emit("SIGTERM");

  await expect(run).resolves.toBeUndefined();
  expect(callGateway).toHaveBeenCalledTimes(1);
  expect(agentCommand).not.toHaveBeenCalled();
  expect(runtime.exit).toHaveBeenCalledWith(143);
});

it.each([
  { json: false, ok: true, withdrawn: false },
  { json: true, ok: false, withdrawn: true },
  { json: false, ok: false, withdrawn: true },
])(
  "renders timeout with json=$json, RPC ok=$ok, withdrawn=$withdrawn",
  async ({ json, ok, withdrawn }) => {
    const response = {
      runId: "idem-1",
      status: "timeout",
      summary: withdrawn ? "Input was not delivered. Raise --timeout and retry." : "timeout",
      ...(withdrawn
        ? { reason: "input_withdrawn_before_turn", pendingInputId: "withdrawn-input" }
        : {}),
      result: { payloads: [], meta: { stopReason: "timeout" } },
    };
    callGateway.mockImplementation(() =>
      settleGatewayAgentRequest({
        response: {
          ok,
          payload: response,
          ...(ok ? {} : { error: { code: "UNAVAILABLE", message: "deadline elapsed" } }),
        },
      }),
    );

    await runText({ to: "+1555", json }, jsonRuntime);

    expect(process.exitCode).toBe(1);
    expect(jsonRuntime.exit).not.toHaveBeenCalled();
    expect(jsonRuntime.log).toHaveBeenCalledTimes(!json && !withdrawn ? 1 : 0);
    if (json) {
      expect(jsonRuntime.writeJson).toHaveBeenCalledExactlyOnceWith(
        { ...response, status: ok ? "timeout" : "cancelled" },
        2,
      );
    } else {
      expect(withdrawn ? jsonRuntime.error : jsonRuntime.log).toHaveBeenCalledWith(
        response.summary,
      );
    }
  },
);

it.each([
  {
    status: "error",
    summary: "failed",
    error: "No answer was returned. Ask again if you still need one.",
  },
  {
    status: "timeout",
    summary: "aborted",
    error: "Reply ran out of time, with exec pending for 2 minutes",
  },
])("prints the Gateway $status detail instead of the summary in text mode", async (outcome) => {
  callGateway.mockImplementation(() =>
    settleGatewayAgentRequest({
      response: {
        ok: true,
        payload: { runId: "idem-1", ...outcome, result: { payloads: [] } },
      },
    }),
  );

  await runTo();

  expect(runtime.log).toHaveBeenCalledExactlyOnceWith(outcome.error);
  expect(process.exitCode).toBe(1);
});

it("surfaces duplicate in-flight gateway runs without pretending a reply arrived", async () => {
  callGateway.mockResolvedValue({
    runId: "idem-1",
    status: "in_flight",
    sessionKey: "agent:main:main",
  });

  await runTo({ runId: "idem-1" });

  expect(runtime.error).toHaveBeenCalledWith(
    "Agent run idem-1 is already in flight; not starting a duplicate run.",
  );
  expect(runtime.log).not.toHaveBeenCalledWith("No reply from agent.");
  expect(runtime.exit).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
});

it("keeps waiting for its own running turn on one connection and prints that turn's reply", async () => {
  const waits = [Promise.withResolvers<unknown>(), Promise.withResolvers<unknown>()];
  const running = { runId: "idem-1", status: "in_flight", sessionKey: "agent:main:main" };
  const answers = [running, running, gatewaySuccessReply("hello")];
  const calls: unknown[][] = [];
  const count = (method: string) => calls.filter(([called]) => called === method).length;
  const request = vi.fn(async (...call: unknown[]) => {
    calls.push(call);
    return call[0] === "agent"
      ? answers[count("agent") - 1]
      : waits[count("agent.wait") - 1]?.promise;
  });
  const unresolved = { runId: "idem-1", status: "in_flight" };
  callGateway.mockImplementation(async (input) => {
    await input.onResponse?.(request, new AbortController().signal, unresolved, () => {});
    return unresolved;
  });

  const run = runTo({ runId: "idem-1" });
  await vi.waitUntil(() => count("agent.wait") === 1, { timeout: 30_000 });
  expect(count("agent")).toBe(1);
  vi.useFakeTimers();
  waits[0]?.resolve({ runId: "idem-1", status: "timeout" });
  await vi.advanceTimersByTimeAsync(5_000);
  expect([count("agent"), count("agent.wait")]).toEqual([2, 2]);
  expect(runtime.log).not.toHaveBeenCalled();
  waits[1]?.resolve({ runId: "idem-1", status: "ok" });
  await vi.advanceTimersByTimeAsync(5_000);
  await run;

  const wait = ["agent.wait", { runId: "idem-1" }, { timeoutMs: null }];
  const ask = ["agent", gatewayParams(), { expectFinal: true, timeoutMs: null }];
  expect(calls).toEqual([ask, wait, ask, wait, ask]);
  expect(gatewayParams().idempotencyKey).toBe("idem-1");
  expect(callGateway).toHaveBeenCalledTimes(1);
  expect(runtime.log).toHaveBeenCalledExactlyOnceWith("hello");
  expect(runtime.error).not.toHaveBeenCalled();
});

it("does not send a session reset again while its turn is running", async () => {
  const request = vi.fn();
  const running = { runId: "idem-1", status: "in_flight", sessionKey: "agent:main:main" };
  callGateway.mockImplementation(async (input) => {
    await input.onResponse?.(request, new AbortController().signal, running, () => {});
    return running;
  });

  await runTo({ runId: "idem-1", message: "/reset summarize the report" });

  expect(callGateway).toHaveBeenCalledTimes(1);
  expect(request).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
});

it("aborts the running turn it waits for in that turn's chat", async () => {
  const signals = captureAgentCliSignals();
  const aborts: unknown[] = [];
  mockAbortableAgent(async (input) => {
    const call = input as {
      signal?: AbortSignal;
      onResponse: (...args: unknown[]) => Promise<void>;
      onSignalAbort: (request: unknown) => Promise<void>;
    };
    const aborted = rejectOnGatewayAbort(call.signal, () =>
      call.onSignalAbort(async (method: string, params: unknown) => {
        aborts.push([method, params]);
        return { ok: true, aborted: true, runIds: ["idem-1"] };
      }),
    );
    const wait = async () => {
      signals.emit("SIGTERM");
      return await aborted;
    };
    const running = { runId: "idem-1", status: "in_flight", sessionKey: "agent:main:resolved" };
    await call.onResponse(wait, new AbortController().signal, running, () => {});
  });

  await runTo({ runId: "idem-1" });

  expect(aborts).toEqual([
    ["chat.abort", expect.objectContaining({ sessionKey: "agent:main:resolved", runId: "idem-1" })],
  ]);
  expect(runtime.exit).toHaveBeenCalledWith(143);
});

it.each([
  [
    { status: "failed", errorMessage: "channel rejected\nthe reply" },
    "ok",
    "Reply not delivered to telegram: channel rejected\\nthe reply",
  ],
  [
    { status: "partial_failed", attempted: true, reason: "platform_send" },
    "ok",
    "Reply only partly delivered to telegram: platform_send",
  ],
  [
    { status: "failed", attempted: false, reason: "no_delivery_target" },
    "ok",
    "Reply not delivered to telegram: no valid channel or recipient. Check --reply-channel and --reply-to.",
  ],
  [{ status: "sent" }, "ok", undefined],
  [{ status: "suppressed", reason: "no_visible_payload" }, "ok", undefined],
  [{ status: "failed", errorMessage: "hell" }, "error", "Reply not delivered to telegram: hell"],
  [{ status: "failed", errorMessage: "hello" }, "error", undefined],
] as const)(
  "reports a failed delivery after the reply: %j, %s",
  async (delivery, status, expected) => {
    const response = gatewaySuccessReply("hello");
    callGateway.mockResolvedValueOnce({
      ...response,
      status,
      result: { ...response.result, deliveryStatus: delivery },
    });

    await runText({ to: "+1555", deliver: true, channel: "telegram" });

    expect(runtime.log).toHaveBeenCalledWith("hello");
    const notices = mockMessages(runtime.error).filter((line) => line.startsWith("Reply "));
    expect(notices).toEqual(expected ? [expected] : []);
  },
);

it("promotes gateway deliveryStatus to the top-level JSON response", async () => {
  const deliveryStatus = {
    requested: true,
    attempted: true,
    status: "sent",
    succeeded: true,
    resultCount: 1,
  };
  const response = gatewaySuccessReply("hello");
  const deliveredResponse = { ...response, result: { ...response.result, deliveryStatus } };
  callGateway.mockImplementationOnce(async () => {
    expect(loggingState.forceConsoleToStderr).toBe(true);
    return deliveredResponse;
  });

  await runJson({ to: "+1555", json: true, deliver: true });

  expect(gatewayRequest().caps).toEqual(["chat-only-assistant-text"]);
  expect(jsonRuntime.writeJson).toHaveBeenCalledWith(
    {
      ...deliveredResponse,
      deliveryStatus,
    },
    2,
  );
  expect(jsonRuntime.log).not.toHaveBeenCalled();
});

it.each([
  ["accepted negative final", true, "gateway-final", "gateway-final"],
  ["cached final only", false, "gateway-cached", "gateway-cached"],
  ["accepted final without ID", true, undefined, "gateway-accepted"],
  ["non-string final ID", false, 123, undefined],
] as const)(
  "reports only observed Gateway run provenance for %s",
  async (_label, wasAccepted, finalId, runId) => {
    mockConfig(testStore.store, remoteGatewayConfig);
    const payload =
      finalId === undefined
        ? { status: "error" }
        : {
            runId: finalId,
            ...(typeof finalId === "string" ? { privateResult: "not-for-cli" } : {}),
          };
    const error = new GatewayClientRequestError({
      code: "UNAVAILABLE",
      message: "turn failed",
      details: { runId: "not-provenance", privateResult: "not-for-cli" },
      retryable: true,
      retryAfterMs: 250,
    });
    callGateway.mockImplementation((request: { onAccepted?: (payload: unknown) => void }) =>
      settleGatewayAgentRequest({
        accepted: wasAccepted ? { status: "accepted", runId: "gateway-accepted" } : undefined,
        onAccepted: request.onAccepted,
        requestError: error,
        response: {
          ok: false,
          payload,
          error: { code: error.code, message: error.message },
        },
      }),
    );
    await expectGatewayFailure(error, runId);
    expect(error).toMatchObject({
      name: "GatewayClientRequestError",
      code: "UNAVAILABLE",
      retryable: true,
      retryAfterMs: 250,
      details: { runId: "not-provenance" },
    });
  },
);

it("preserves error identity and uncertainty for an accepted timeout", async () => {
  mockConfig(testStore.store, remoteGatewayConfig);
  const error = createGatewayTimeoutError();
  const runId = "gateway-accepted";
  callGateway.mockImplementation(async (request: { onAccepted?: (payload: unknown) => void }) => {
    request.onAccepted?.({ status: "accepted", runId });
    throw error;
  });
  await expectGatewayFailure(error, runId);
  const hint = mockMessages(jsonRuntime.error).join("\n");
  expect(hint).toContain("Gateway agent call");
  expect(hint).toContain("may still be running");
  expect(hint).toContain("--local");
  expect(hint).toContain("timed out");
  expect(hint).toContain(`accepted run ${runId}`);
  expect(hint).not.toContain("--timeout");
});

it("does not promote arbitrary thrown object fields into Gateway provenance", async () => {
  mockConfig(testStore.store, remoteGatewayConfig);
  const error = Object.assign(new Error("local failure"), {
    runId: "forged",
    origin: "gateway",
    responsePayload: { runId: "forged" },
    details: { runId: "forged" },
  });
  callGateway.mockRejectedValue(error);
  await expect(runJson({ sessionKey: "agent:ops:run-proof", json: true })).rejects.toBe(error);
  expectCliError(error);
});

it.each([false, true])(
  "owns only the local audit writer it creates (existing sink=%s)",
  async (existingSink) => {
    mockConfig(testStore.store, { logging: { audit: { executionIdentity: true } } });
    const clearSink = existingSink
      ? configureExecutionIdentityAdmissionSink(() => true)
      : undefined;
    try {
      agentCommand.mockImplementationOnce(async () => {
        expect(hasExecutionIdentityAdmissionSink()).toBe(true);
        return localResult();
      });

      await runTo({ local: true });

      expect(auditRecorderMocks.create).toHaveBeenCalledTimes(existingSink ? 0 : 1);
      expect(auditRecorderMocks.stop).toHaveBeenCalledTimes(existingSink ? 0 : 1);
      expect(hasExecutionIdentityAdmissionSink()).toBe(existingSink);
    } finally {
      clearSink?.();
    }
  },
);

it("shows the requested model's memory diagnosis in local text and JSON after fallback exhaustion", async () => {
  const { runWithModelFallback } = await import("../agents/model-fallback-runner.js");
  const { FailoverError } = await import("../agents/failover/error.js");
  const { MODEL_MEMORY_FAILURE_NOTICE } =
    await import("../agents/failover/assistant-request-failure-copy.js");
  const failure = await runWithModelFallback({
    cfg: {},
    provider: "ollama",
    model: "large",
    fallbacksOverride: ["ollama/small"],
    skipAuthProfileRuntime: true,
    run: async (provider, model) => {
      if (model === "large") {
        throw new FailoverError("500 REQUESTED_RAW_CANARY", {
          provider,
          model,
          reason: "route_unavailable",
          userMessage: MODEL_MEMORY_FAILURE_NOTICE,
        });
      }
      throw new FailoverError("503 FALLBACK_RAW_CANARY", {
        provider,
        model,
        status: 503,
        reason: "server_error",
      });
    },
  }).catch((err: unknown) => err);
  expect(failure).toMatchObject({
    reason: "server_error",
    requested: { provider: "ollama", model: "large" },
  });
  const run = (json = false) => {
    agentCommand.mockRejectedValueOnce(failure);
    return runText({ to: "+1555", local: true, json }, json ? jsonRuntime : runtime);
  };
  const human = await run().catch((err: unknown) => err);
  const machine = await run(true).catch((err: unknown) => err);
  expect.soft(formatCliOperatorError(human)).toBe(MODEL_MEMORY_FAILURE_NOTICE);
  expect.soft(formatCliJsonFailure(machine).error.message).toBe(MODEL_MEMORY_FAILURE_NOTICE);
  vi.stubEnv("OPENCLAW_DEBUG", "1");
  await expect(run()).rejects.toBe(failure);
});

it.each(["success", "run failure", "exporter failure"])(
  "handles local diagnostics: %s",
  async (outcome) => {
    const stop = vi.fn(async () => {});
    const error = Object.assign(new Error("embedded run failed"), { runId: "local-run" });
    if (outcome === "exporter failure") {
      startOneShotDiagnosticsExporters.mockRejectedValue(new Error("exporter start failed"));
    } else {
      startOneShotDiagnosticsExporters.mockResolvedValue({ stop });
    }
    if (outcome === "run failure") {
      agentCommand.mockRejectedValueOnce(error);
    } else {
      mockLocalAgentReply();
    }
    if (outcome === "run failure") {
      await expect(runTo({ local: true })).rejects.toThrow("embedded run failed");
      expectCliError(error);
      expect(stop).toHaveBeenCalledTimes(1);
      return;
    }
    if (outcome === "exporter failure") {
      await runTo({ local: true });
      expect(agentCommand).toHaveBeenCalledTimes(1);
      expect(runtime.log).toHaveBeenCalledWith("local");
      expect(
        mockMessages(runtime.error).some((message) =>
          message.includes("diagnostics exporter startup failed"),
        ),
      ).toBe(true);
      return;
    }
    await runJson({ to: "+1555", local: true, json: true });
    expect(callGateway).not.toHaveBeenCalled();
    expect(agentCommand).toHaveBeenCalledTimes(1);
    expect(startOneShotDiagnosticsExporters).toHaveBeenCalledWith(
      expect.objectContaining({ suppressStdoutDiagnosticLogs: true }),
    );
    expect(stop).toHaveBeenCalledTimes(1);
    expect(loadRuntimeConfig).toHaveBeenCalledTimes(1);
    expect(auditRecorderMocks.create).not.toHaveBeenCalled();
    expect(agentCommand.mock.calls[0]?.[0]).toMatchObject({
      cleanupBundleMcpOnRunEnd: true,
      cleanupCliLiveSessionOnRunEnd: true,
      oneShotCliRun: true,
    });
    const startOrder = expectDefined(
      startOneShotDiagnosticsExporters.mock.invocationCallOrder[0],
      "exporter start",
    );
    const runOrder = expectDefined(agentCommand.mock.invocationCallOrder[0], "embedded agent");
    const stopOrder = expectDefined(stop.mock.invocationCallOrder[0], "exporter stop");
    expect(startOrder).toBeLessThan(runOrder);
    expect(runOrder).toBeLessThan(stopOrder);
  },
);

it.each([false, true])(
  "retains provenance across transient normal closes (accepted=%s)",
  async (accepted) => {
    vi.useFakeTimers();
    const error = createGatewayNormalCloseError();
    const gatewayStarted = createDeferredCore();
    callGateway.mockImplementation(async (request: { onAccepted?: (payload: unknown) => void }) => {
      gatewayStarted.resolve();
      if (accepted && callGateway.mock.calls.length === 1) {
        request.onAccepted?.({ status: "accepted", runId: "gateway-before-retry" });
        throw Object.assign(createGatewayNormalCloseError(), { requestDispatched: true });
      }
      throw error;
    });

    const command = runText({ sessionKey: "agent:main:retry-provenance" });
    const rejection = expect(command).rejects.toBe(error);
    await gatewayStarted.promise;
    await vi.advanceTimersByTimeAsync(accepted ? 600_000 : 33_000);
    await rejection;

    if (accepted) {
      expect(callGateway.mock.calls.length).toBeGreaterThan(6);
    } else {
      expect(callGateway).toHaveBeenCalledTimes(6);
    }
    const idempotencyKeys = callGateway.mock.calls.map(
      ([call]) => (call as { params?: { idempotencyKey?: unknown } }).params?.idempotencyKey,
    );
    expect(new Set(idempotencyKeys).size).toBe(1);
    expectCliError(error, accepted ? { runId: "gateway-before-retry", origin: "gateway" } : {});
    expect(agentCommand).not.toHaveBeenCalled();
    expect(
      mockMessages(runtime.error).filter((message) =>
        message.includes("Gateway agent connection closed during handshake"),
      ),
    ).toHaveLength(accepted ? 0 : 5);
    expect(
      mockMessages(runtime.error).some(
        (message) =>
          message.includes("Gateway agent call connection closed") && message.includes("--local"),
      ),
    ).toBe(true);
  },
);

it("maps a failed local terminal outcome to exit 1", async () => {
  agentCommand.mockResolvedValueOnce(
    recordAgentRunTerminalOutcome(
      {
        payloads: [{ text: "provider failed", isError: true }],
        meta: { error: new Error("provider failed") },
      },
      "failed",
    ),
  );

  await runTo({ local: true });

  expect(process.exitCode).toBe(1);
});

it("scopes legacy explicit session keys before local embedded runs", async () => {
  mockLocalAgentReply();

  await runText({
    agent: "ops",
    sessionKey: "incident-42",
    local: true,
  });

  expect(callGateway).not.toHaveBeenCalled();
  expect(agentCommand).toHaveBeenCalledTimes(1);
  expect(agentCommand.mock.calls[0]?.[0]).toMatchObject({
    agentId: "ops",
    sessionKey: "agent:ops:incident-42",
  });
  expect(loadRuntimeConfig).toHaveBeenCalledWith();
});

it("rejects an unrepresentable or partially rewritten --agent instead of dispatching", async () => {
  mockConfig(testStore.store, {
    agents: { ownership: "explicit", entries: { main: {}, support: { name: "客服" } } },
  });
  mockGatewaySuccessReply();
  await expect(runText({ agent: "客服" })).rejects.toThrow(/--agent/);
  await expect(runText({ agent: "support 客服" })).rejects.toThrow(/--agent/);
  expectUncalled(callGateway, agentCommand);
  await runText({ agent: "SUPPORT" });
  expect(gatewayParams().agentId).toBe("support");
});

it.each([
  [
    "malformed agent session key",
    { sessionKey: "agent:main" },
    'Invalid --session-key "agent:main". Agent-prefixed session keys must use agent:<agent-id>:<session-key>.',
  ],
  [
    "mismatched session owner",
    { sessionKey: "agent:main:incident-42", agent: "ops" },
    'Agent id "ops" does not match session key agent "main".',
  ],
  ["partial timeout", { to: "+1555", timeout: "10s" }, "Invalid --timeout"],
  ["negative local timeout", { agent: "main", local: true, timeout: "-5" }, "Invalid --timeout"],
  [
    "inline and file messages together",
    { messageFile: "task.md", sessionKey: "agent:main:incident-42" },
    "Use either --message or --message-file, not both",
  ],
] as const)("rejects %s before dispatch", async (_name, options, error) => {
  await expect(runText({ ...options })).rejects.toThrow(error);
  expectUncalled(callGateway, agentCommand);
});

it("does not mistake a /compacting-prefixed message for the /compact control command", async () => {
  mockGatewaySuccessReply();

  await agentCliCommand(
    { message: "/compacting the report, please", to: "+15555550123", timeout: "0" },
    runtime,
  );

  expect(callGateway).toHaveBeenCalledTimes(1);
  expect(runtime.exit).not.toHaveBeenCalledWith(1);
  expect(gatewayRequest().timeoutMs).toBeNull();
});

it("stops dispatch and releases signal listeners when the session module fails to load", async () => {
  const failure = new Error("synthetic session module load failure");
  vi.doMock("./agent/session.runtime.js", () => {
    throw failure;
  });
  const signals = captureAgentCliSignals();
  await expect(runTo()).rejects.toMatchObject({ cause: failure });
  expectUncalled(callGateway, agentCommand);
  expect(signals.listenerCount("SIGINT") + signals.listenerCount("SIGTERM")).toBe(0);
});
