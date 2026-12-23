import fs from "node:fs/promises";
import path from "node:path";
import { createOpenClawCodingTools } from "openclaw/plugin-sdk/agent-harness";
import {
  AgentHarnessPreflightError,
  type AgentHarnessAttemptParamsV2,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { patchSessionEntry, upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resumeThread } from "../command-handler-bindings.js";
import { createCodexCommandHost } from "../command-host.test-support.js";
import * as commandRpc from "../command-rpc.js";
import { buildCodexThreadModelReport } from "./attempt-context.js";
import {
  claimCodexAppServerLiveThread,
  ensureCodexAppServerClientRuntime,
  isCodexAppServerLiveThreadClaimed,
  retainCodexAppServerLiveThread,
} from "./client-runtime.js";
import { CodexAppServerClient, CodexAppServerRpcError } from "./client.js";
import {
  createFakeCodexAppServerClient,
  disabledMcpServerStatus,
} from "./codex-app-server.test-fixtures.js";
import * as dynamicToolBuild from "./dynamic-tool-build.js";
import { createCodexDynamicToolBridge } from "./dynamic-tools.js";
import { createModelFixture } from "./model-fixture.test-support.js";
import { resolveCodexNativeSkillIsolation } from "./native-skill-isolation.js";
import { parseCodexNativeToolCatalog, createBoundSearchResolver } from "./native-tool-catalog.js";
import {
  flattenCodexDynamicToolFunctions,
  isJsonObject,
  type CodexDynamicToolFunctionSpec,
  type JsonObject,
  type JsonValue,
  type RpcRequest,
} from "./protocol.js";
import { prepareCodexAttemptConnection } from "./run-attempt-connection.js";
import { prepareCodexAttemptRuntime } from "./run-attempt-runtime.js";
import {
  createAgentLifecycleHarness,
  bindProductionHarnessHostCapabilitiesForTest,
  createParams as createRunAttemptParams,
  setupRunAttemptTestHooks,
  tempDir,
  threadStartResult,
} from "./run-attempt-test-harness.js";
import { prepareCodexAttemptTools } from "./run-attempt-tool-setup.js";
import {
  createCodexTestBindingStore,
  readCodexAppServerBinding,
  registerCodexTestSessionIdentity,
  testCodexAppServerBindingStore,
  writeCodexAppServerBinding as writeRawCodexAppServerBinding,
} from "./session-binding.test-helpers.js";
import { retireCodexAppServerSessionGeneration } from "./session-retirement.js";
import {
  getLeasedSharedCodexAppServerClient,
  releaseLeasedSharedCodexAppServerClient,
  retainSharedCodexAppServerClientIfCurrent,
  retireSharedCodexAppServerClientIfCurrent,
} from "./shared-client.js";
import { createClientHarness } from "./test-support.js";
import {
  codexDynamicToolsFingerprint,
  codexLegacyDynamicToolsFingerprint,
  fingerprintEnvironmentSelection,
} from "./thread-fingerprints.js";
import { registerManagedFeaturePinTests } from "./thread-lifecycle-managed-feature-pins.test-support.js";
import {
  createUnobservedThreadClient,
  registerThreadPolicyRefreshTests,
} from "./thread-lifecycle-policy-refresh.test-support.js";
import { registerRequiredRootThreadPolicyTests } from "./thread-lifecycle-rooted.test-support.js";
import { startOrResumeThread as startOrResumeThreadImpl } from "./thread-lifecycle-run.js";
import { registerThreadWebSearchBindingTests } from "./thread-lifecycle-web-search.test-support.js";
import {
  createAppServerOptions,
  createLeasedCodexLifecycleHarness,
  DEFAULT_CODEX_RUNTIME_THREAD_CONFIG,
  createLifecycleRequest,
  readEmptyNativeConfig,
  startOrResumeAttemptThreadWithoutSkills as startOrResumeAttemptThread,
  twoStartsThenResumeMethods,
  type CodexAttemptThreadInput as LifecycleInput,
} from "./thread-lifecycle.test-fixtures.js";
import {
  releaseCodexAppServerBindingSubscription,
  withCodexAppServerThreadMutation,
} from "./thread-ownership.js";
import { prepareCodexThreadPrompt } from "./thread-prompt.js";
import { buildThreadResumeParams } from "./thread-requests.js";

function createFixedThreadRequest(threadId: string, methods: string[]) {
  return createLifecycleRequest(async (method) => {
    if (methods.includes(method)) {
      return threadStartResult(threadId);
    }
    throw new Error(`unexpected method: ${method}`);
  });
}

function createWarmThreadHarness(threadId: string) {
  return createAgentLifecycleHarness({
    respond: createFixedThreadRequest(threadId, ["thread/start", "thread/resume"]),
  });
}

function createBoundThreadHarness(startThreadId: string) {
  return createAgentLifecycleHarness({
    persistedThreads: ["thread-existing"],
    respond: createLifecycleRequest(async (method) => {
      if (method === "thread/start") {
        return threadStartResult(startThreadId);
      }
      if (method === "thread/resume") {
        return threadStartResult("thread-existing");
      }
      throw new Error(`unexpected method: ${method}`);
    }),
  });
}

const PREFLIGHT_METHODS = ["config/read", "configRequirements/read"];
const COLD_RESUME_METHODS = [...PREFLIGHT_METHODS, "thread/read", "thread/resume"];
const WARM_RESUME_METHODS = [
  ...PREFLIGHT_METHODS,
  "thread/start",
  ...PREFLIGHT_METHODS,
  "thread/read",
  "thread/unsubscribe",
  "thread/resume",
];
const START_THEN_RESUME_METHODS = [
  ...PREFLIGHT_METHODS,
  "thread/start",
  "thread/unsubscribe",
  ...COLD_RESUME_METHODS,
];

function createSequentialLifecycleHarness(
  resume: (requestParams?: unknown) => ReturnType<typeof threadStartResult>,
  effectiveConfig: JsonObject = {},
  origins: Record<string, JsonObject> = {},
) {
  let starts = 0;
  return createAgentLifecycleHarness({
    respond: async (method: string, requestParams?: unknown) => {
      if (method === "config/read") {
        return { config: effectiveConfig, origins, layers: [] };
      }
      if (method === "configRequirements/read") {
        return { requirements: null };
      }
      if (method === "thread/start") {
        starts += 1;
        return threadStartResult(`thread-${starts}`);
      }
      if (method === "thread/resume") {
        return resume(requestParams);
      }
      throw new Error(`unexpected method: ${method}`);
    },
  });
}

function startOrResumeThread(input: Pick<LifecycleInput, "client"> & Partial<LifecycleInput>) {
  const cwd = input.cwd ?? input.params?.workspaceDir ?? path.join(tempDir, "workspace");
  const params = input.params ?? createParams(path.join(tempDir, "session.jsonl"), cwd);
  return startOrResumeAttemptThread({
    signal: new AbortController().signal,
    dynamicTools: [],
    appServer: createThreadLifecycleAppServerOptions(),
    ...input,
    params,
    cwd,
  });
}

function retainThread(
  client: LifecycleInput["client"],
  binding: Awaited<ReturnType<typeof startOrResumeThread>>,
) {
  return retainCodexAppServerLiveThread(
    client,
    binding.threadId,
    undefined,
    binding.liveThreadConfigFingerprint,
  );
}

function createThreadLifecycleAppServerOptions(): LifecycleInput["appServer"] {
  return {
    start: {
      transport: "stdio",
      command: "codex",
      args: ["app-server"],
      headers: {},
    },
    requestTimeoutMs: 60_000,
    approvalPolicy: "never",
    approvalsReviewer: "user",
    sandbox: "workspace-write",
    codeModeOnly: false,
    connectionClass: "local-loopback",
  };
}

function createNetworkProxyThreadLifecycleAppServerOptions() {
  const configPatch = {
    "features.network_proxy.enabled": true,
    default_permissions: "openclaw-network",
    permissions: {
      "openclaw-network": {
        filesystem: {
          ":minimal": "read",
          ":project_roots": {
            ".": "write",
          },
        },
        network: {
          enabled: true,
          domains: {
            "api.openai.com": "allow",
          },
          proxy_url: "http://127.0.0.1:3128",
        },
      },
    },
  };
  return {
    ...createThreadLifecycleAppServerOptions(),
    networkProxy: {
      profileName: "openclaw-network",
      configFingerprint: "test-network-proxy",
      configPatch,
    },
  };
}

function createPaths(name?: string) {
  return {
    sessionFile: path.join(tempDir, name ? `${name}-session.jsonl` : "session.jsonl"),
    workspaceDir: path.join(tempDir, name ? `${name}-workspace` : "workspace"),
  };
}

function createParams(sessionFile: string, workspaceDir: string) {
  const params = createRunAttemptParams(sessionFile, workspaceDir);
  params.disableTools = false;
  params.config = undefined;
  return params;
}

const DEFAULT_CODEX_WEB_SEARCH_THREAD_CONFIG_FINGERPRINT = JSON.stringify({
  "features.standalone_web_search": false,
  web_search: "cached",
});

function writeCodexAppServerBinding(...args: Parameters<typeof writeRawCodexAppServerBinding>) {
  const [sessionFile, binding] = args;
  registerCodexTestSessionIdentity(sessionFile, "session-1", "agent:main:session-1");
  return writeRawCodexAppServerBinding(sessionFile, {
    webSearchThreadConfigFingerprint: DEFAULT_CODEX_WEB_SEARCH_THREAD_CONFIG_FINGERPRINT,
    ...binding,
  });
}

function writeEmptyToolsBinding(
  sessionFile: string,
  cwd: string,
  binding: Partial<Parameters<typeof writeCodexAppServerBinding>[1]> = {},
) {
  return writeCodexAppServerBinding(sessionFile, {
    threadId: "thread-existing",
    cwd,
    model: "gpt-5.4-codex",
    modelProvider: "openai",
    dynamicToolsFingerprint: "[]",
    ...binding,
  });
}

function createMessageDynamicTool(
  description: string,
  actions: string[] = ["send"],
): CodexDynamicToolFunctionSpec {
  return {
    type: "function",
    name: "message",
    description,
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: actions,
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
  };
}

function createNamedDynamicTool(name: string): CodexDynamicToolFunctionSpec {
  return {
    type: "function",
    name,
    description: `${name} test tool`,
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  };
}

function createDeferredNamedDynamicTool(name: string): LifecycleInput["dynamicTools"][number] {
  return {
    type: "namespace",
    name: "openclaw",
    description: "",
    tools: [{ ...createNamedDynamicTool(name), deferLoading: true }],
  };
}

function createPluginAppConfigPatch(options: { approvalsReviewer?: "user" } = {}) {
  return {
    apps: {
      _default: {
        enabled: false,
        destructive_enabled: false,
        open_world_enabled: false,
      },
      "google-calendar-app": {
        enabled: true,
        destructive_enabled: true,
        open_world_enabled: true,
        default_tools_approval_mode: "auto",
        ...(options.approvalsReviewer ? { approvals_reviewer: options.approvalsReviewer } : {}),
      },
    },
  };
}

function createPluginAppPolicyContext() {
  return {
    fingerprint: "plugin-policy-1",
    apps: {
      "google-calendar-app": {
        configKey: "google-calendar",
        marketplaceName: "openai-curated" as const,
        pluginName: "google-calendar",
        allowDestructiveActions: true,
        mcpServerNames: ["google-calendar"],
      },
    },
    pluginAppIds: {
      "google-calendar": ["google-calendar-app"],
    },
  };
}

async function createManualResumeFixture(
  options: {
    active?: boolean;
    cold?: boolean;
    receipt?: "none" | "stale" | "unrelated";
    dynamicTools?: CodexDynamicToolFunctionSpec[];
    recordedTools?: JsonValue;
    missingMetadata?: boolean;
    omitCatalog?: boolean;
    wireClient?: boolean;
  } = {},
) {
  const dynamicTools = options.dynamicTools ?? [];
  vi.stubEnv("HOME", tempDir);
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(tempDir, "isolated-state"));
  const { sessionFile, workspaceDir } = createPaths("manual-resume");
  const agentDir = path.join(tempDir, "agent");
  const threadId = "thread-manual-resume";
  const rolloutPath = path.join(agentDir, "codex-home", "sessions", `rollout-${threadId}.jsonl`);
  await fs.mkdir(path.dirname(rolloutPath), { recursive: true });
  await fs.writeFile(
    rolloutPath,
    `${JSON.stringify({ type: "session_meta", payload: { id: threadId, ...(options.omitCatalog ? {} : { dynamic_tools: options.recordedTools ?? dynamicTools }) } })}\n`,
  );
  if (options.missingMetadata) {
    await fs.rm(rolloutPath);
  }
  const response = threadStartResult(threadId, { cwd: workspaceDir });
  const thread = { ...response.thread, path: rolloutPath };
  const unsubscribed = createDeferred<void>();
  let unloaded = false;
  const harness = createFakeCodexAppServerClient(async (method: string) => {
    if (method === "config/read" || method === "configRequirements/read") {
      return readEmptyNativeConfig(method);
    }
    if (method === "skills/list") {
      return { data: [{ cwd: workspaceDir, errors: [], skills: [] }] };
    }
    if (method === "thread/read") {
      if (options.receipt === "stale") {
        await harness.notify({
          method: "thread/closed",
          params: { threadId },
        });
      }
      return {
        thread: {
          ...thread,
          status: options.active
            ? { type: "active", activeFlags: [] }
            : { type: options.cold || unloaded ? "notLoaded" : "idle" },
        },
      };
    }
    if (method === "thread/unsubscribe") {
      if (options.receipt === "unrelated" || options.receipt === "stale") {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      }
      if (options.receipt !== "none" && options.receipt !== "stale") {
        unloaded = options.receipt !== "unrelated";
        await harness.notify({
          method: "thread/closed",
          params: {
            threadId: options.receipt === "unrelated" ? "other-thread" : threadId,
          },
        });
      }
      unsubscribed.resolve();
      return { status: "unsubscribed" };
    }
    if (method === "thread/resume") {
      unloaded = false;
      return { ...response, thread };
    }
    if (method === "thread/inject_items") {
      return {};
    }
    throw new Error(`unexpected method: ${method}`);
  });
  const wire = options.wireClient ? createClientHarness() : undefined;
  const client = wire?.client ?? harness.client;
  if (wire) {
    const appendWrites = wire.writes.push.bind(wire.writes);
    vi.spyOn(wire.writes, "push").mockImplementation((...messages) => {
      const count = appendWrites(...messages);
      for (const message of messages) {
        const request = JSON.parse(message) as RpcRequest;
        void Promise.resolve(harness.request(request.method, request.params)).then(
          (result) => wire.send({ id: request.id, result }),
          (error: unknown) =>
            wire.send({
              id: request.id,
              error: { code: -32603, message: String(error) },
            }),
        );
      }
      return count;
    });
    vi.spyOn(harness, "notify").mockImplementation(async (notification) => {
      wire.send(notification);
    });
    vi.spyOn(client, "initialize").mockResolvedValue(undefined);
  } else {
    Object.assign(client, {
      initialize: async () => undefined,
      addTransportExitHandler: client.addCloseHandler.bind(client),
      close: () => harness.close(),
    });
  }
  const start = vi.spyOn(CodexAppServerClient, "start").mockResolvedValueOnce(client);
  try {
    await getLeasedSharedCodexAppServerClient({
      startOptions: { ...createThreadLifecycleAppServerOptions().start, command: process.execPath },
      authProfileId: null,
      agentDir,
      config: {},
    });
  } finally {
    start.mockRestore();
  }
  const params = { ...createParams(sessionFile, workspaceDir), agentDir };
  registerCodexTestSessionIdentity(sessionFile, params.sessionId, params.sessionKey);
  vi.spyOn(commandRpc, "codexControlRequest").mockImplementation(
    async (_pluginConfig, method, requestParams, requestOptions) => {
      await requestOptions?.beforeRequest?.(
        <T>({
          method: preflightMethod,
          requestParams: preflightParams,
        }: {
          method: string;
          requestParams?: unknown;
        }) => client.request<T>(preflightMethod, preflightParams, { timeoutMs: 60_000 }),
        client,
        { assertCurrent: () => undefined },
      );
      const result = await client.request<JsonValue>(method, requestParams, { timeoutMs: 60_000 });
      await requestOptions?.onResponse?.(result, client, {
        authProfileId: undefined,
        assertCurrent: () => undefined,
      });
      return result;
    },
  );
  const attach = () =>
    resumeThread(
      createCodexCommandHost(),
      {
        channel: "test",
        isAuthorizedSender: true,
        senderIsOwner: true,
        commandBody: `/codex resume ${threadId}`,
        config: {},
        sessionId: params.sessionId,
        sessionKey: params.sessionKey,
        sessionFile,
        requestConversationBinding: async () => ({ status: "error", message: "unused" }),
        detachConversationBinding: async () => ({ removed: false }),
        getCurrentConversationBinding: async () => null,
      },
      undefined,
      [threadId],
    );
  await attach();
  const common = {
    client,
    params,
    cwd: workspaceDir,
    dynamicTools,
    appServer: createThreadLifecycleAppServerOptions(),
    userMcpServersEnabled: false,
  };
  return {
    ...harness,
    attach,
    client,
    wire,
    close: () => {
      releaseLeasedSharedCodexAppServerClient(client);
      if (wire) {
        wire.client.close();
      } else {
        harness.close();
      }
    },
    common,
    sessionFile,
    threadId,
    unsubscribed: unsubscribed.promise,
    identity: {
      kind: "session" as const,
      agentId: "main",
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
    },
    start: (overrides: Partial<Parameters<typeof startOrResumeThread>[0]> = {}) =>
      startOrResumeThread({ ...common, ...overrides }),
  };
}

afterEach(() => clearRuntimeConfigSnapshot());
setupRunAttemptTestHooks({ isolateNativeSkillHome: true });
beforeEach(() => setRuntimeConfigSnapshot({}));

async function createLeasedLifecycleWireClient(
  agentDir: string,
  respond: (request: RpcRequest) => unknown,
  transport: "stdio" | "websocket" | "unix" | "proxy" = "stdio",
) {
  const wire = createClientHarness();
  const appendWrites = wire.writes.push.bind(wire.writes);
  vi.spyOn(wire.writes, "push").mockImplementation((...messages) => {
    const count = appendWrites(...messages);
    for (const message of messages) {
      const request = JSON.parse(message) as RpcRequest;
      void Promise.resolve()
        .then(() => respond(request))
        .then(
          (result) => wire.send({ id: request.id, result }),
          (error: unknown) =>
            wire.send({
              id: request.id,
              error:
                error instanceof CodexAppServerRpcError
                  ? { code: error.code, message: error.message }
                  : { code: -32603, message: String(error) },
            }),
        );
    }
    return count;
  });
  vi.spyOn(wire.client, "initialize").mockResolvedValue(undefined);
  const start = vi.spyOn(CodexAppServerClient, "start").mockResolvedValueOnce(wire.client);
  try {
    await getLeasedSharedCodexAppServerClient({
      startOptions: {
        ...createThreadLifecycleAppServerOptions().start,
        command: process.execPath,
        transport: transport === "proxy" ? "stdio" : transport,
        args: transport === "proxy" ? ["app-server", "proxy"] : ["app-server"],
        ...(transport === "websocket" ? { url: "ws://127.0.0.1:8123" } : {}),
        ...(transport === "unix" ? { url: "unix:///tmp/synthetic-codex.sock" } : {}),
      },
      authProfileId: null,
      agentDir,
      config: {},
    });
  } finally {
    start.mockRestore();
  }
  return Object.assign(wire, {
    start: (sessionFile: string, workspaceDir: string) =>
      startOrResumeThread({
        client: wire.client,
        params: { ...createParams(sessionFile, workspaceDir), agentDir },
        cwd: workspaceDir,
        dynamicTools: [],
        appServer: createThreadLifecycleAppServerOptions(),
        userMcpServersEnabled: false,
        signal: new AbortController().signal,
      }),
  });
}

describe("Codex app-server thread lifecycle bindings", () => {
  registerRequiredRootThreadPolicyTests({
    createParams,
    createPaths,
    createThreadLifecycleAppServerOptions,
    startOrResumeThread,
  });
  it("rejects a host-only rotation after recovering the predecessor before the lifecycle lease", async () => {
    const workspaceDir = path.join(tempDir, "recovered-workspace");
    const params = createParams(path.join(tempDir, "recovered.jsonl"), workspaceDir);
    const current = {
      kind: "session" as const,
      agentId: "main",
      sessionKey: params.sessionKey!,
      sessionId: params.sessionId,
    };
    const previous = { ...current, sessionId: "before-compaction" };
    const scope = {
      agentId: current.agentId,
      sessionKey: current.sessionKey,
      storePath: path.join(tempDir, "admitted", "sessions.json"),
    };
    params.sessionTarget = { ...scope, sessionId: current.sessionId };
    await upsertSessionEntry({ ...scope, entry: { sessionId: previous.sessionId, updatedAt: 1 } });
    await patchSessionEntry({ ...scope, update: () => ({ sessionId: current.sessionId }) });
    const native = threadStartResult("recovered-native-thread");
    const fixture = await createAgentLifecycleHarness({
      respond: createLifecycleRequest(async (method) => {
        if (method === "thread/resume") {
          return native;
        }
        throw new Error(`unexpected method: ${method}`);
      }),
    });
    fixture.seed(native, { loaded: true, subscribed: false });
    const bindingStore = createCodexTestBindingStore();
    const binding = {
      threadId: native.thread.id,
      cwd: workspaceDir,
      preserveNativeModel: true as const,
      model: native.model,
      modelProvider: native.modelProvider,
      webSearchThreadConfigFingerprint: DEFAULT_CODEX_WEB_SEARCH_THREAD_CONFIG_FINGERPRINT,
    };
    await bindingStore.mutate(previous, { kind: "set", binding });
    const withLease = bindingStore.withLease.bind(bindingStore);
    vi.spyOn(bindingStore, "withLease").mockImplementationOnce(async (identity, run) => {
      expect(bindingStore.read(current)).toEqual(binding);
      await patchSessionEntry({ ...scope, update: () => ({ sessionId: "next-compaction" }) });
      return withLease(identity, run);
    });

    await expect(
      startOrResumeThreadImpl({
        client: fixture.client,
        params,
        cwd: workspaceDir,
        dynamicTools: [],
        appServer: createThreadLifecycleAppServerOptions(),
        userMcpServersEnabled: false,
        signal: new AbortController().signal,
        bindingStore,
      }),
    ).rejects.toThrow("Codex session generation is no longer current");
    expect(fixture.request.mock.calls.some(([method]) => method === "thread/resume")).toBe(false);
    expect(bindingStore.read(current)).toEqual(binding);
  });

  it("resumes unloaded A with current policy while B stays active and catalog leases come and go", async () => {
    const sessionFile = path.join(tempDir, "parallel-policy.jsonl");
    const workspaceDir = path.join(tempDir, "workspace");
    const threadId = "parallel-policy-a";
    const siblingId = "parallel-policy-b";
    const fixture = await createAgentLifecycleHarness({
      respond: createLifecycleRequest(async (method) => {
        if (method === "thread/resume") {
          const reader = await getLeasedSharedCodexAppServerClient(fixture.acquireOptions);
          try {
            await reader.request("thread/read", { threadId: siblingId, includeTurns: false });
          } finally {
            releaseLeasedSharedCodexAppServerClient(reader);
          }
          return threadStartResult(threadId);
        }
        throw new Error(`unexpected method: ${method}`);
      }),
    });
    fixture.seed(threadStartResult(threadId));
    const siblingResponse = threadStartResult(siblingId);
    fixture.seed(
      {
        ...siblingResponse,
        thread: { ...siblingResponse.thread, status: { type: "active", activeFlags: [] } },
      },
      { loaded: true, subscribed: true },
    );
    await writeCodexAppServerBinding(sessionFile, {
      threadId,
      cwd: workspaceDir,
    });
    const params = createParams(sessionFile, workspaceDir);
    const sibling = await getLeasedSharedCodexAppServerClient(fixture.acquireOptions);
    const siblingClaim = await claimCodexAppServerLiveThread(sibling, siblingId);
    try {
      const resumed = await startOrResumeThread({
        client: fixture.client,
        params,
        userMcpServersEnabled: false,
        developerInstructions: "current A policy",
      });
      expect(resumed).toMatchObject({ threadId, lifecycle: { action: "resumed" } });
      const binding = await readCodexAppServerBinding(sessionFile);
      expect(binding?.threadId).toBe(threadId);
      expect(binding?.preserveNativeModel).toBeUndefined();
      const injection = fixture.request.mock.calls.find(
        ([method]) => method === "thread/inject_items",
      );
      expect(JSON.stringify(injection?.[1])).toContain("current A policy");
      expect(siblingClaim).toBeDefined();
      expect(() => siblingClaim!.assertCurrent()).not.toThrow();
      await expect(
        sibling.request("thread/read", { threadId: siblingId, includeTurns: false }),
      ).resolves.toMatchObject({ thread: { status: { type: "active" } } });
      expect(fixture.request.mock.calls.some(([method]) => method === "thread/start")).toBe(false);
      expect(fixture.client.getCloseError()).toBeUndefined();
    } finally {
      await siblingClaim?.release(siblingId);
      releaseLeasedSharedCodexAppServerClient(sibling);
    }
  });

  registerThreadWebSearchBindingTests({
    createPaths,
    createParams,
    createSequentialLifecycleHarness,
    startOrResumeThread,
    createDeferredNamedDynamicTool,
    preflightMethods: PREFLIGHT_METHODS,
  });

  registerThreadPolicyRefreshTests({
    createParams,
    createThreadLifecycleAppServerOptions,
    createLeasedLifecycleWireClient,
    startOrResumeThread,
    writeCodexAppServerBinding,
  });

  it.each([
    { incognito: false, stage: "plugin config", revocation: "host" },
    { incognito: true, stage: "app attestation", revocation: "thread/closed" },
  ])(
    "refuses revoked warm ownership during $stage ($revocation, incognito: $incognito)",
    async ({ incognito, stage, revocation }) => {
      const sessionFile = path.join(tempDir, "warm-revocation.jsonl");
      const workspaceDir = path.join(tempDir, "warm-revocation-workspace");
      const params = createParams(sessionFile, workspaceDir);
      if (incognito) {
        params.sessionKey = "agent:main:dashboard:incognito-warm-revocation";
      }
      const closeHost = await bindProductionHarnessHostCapabilitiesForTest(params);
      const entered = createDeferred<void>();
      const proceed = createDeferred<void>();
      let warming = false;
      const pause = async (currentStage: string) => {
        if (warming && stage === currentStage) {
          entered.resolve();
          await proceed.promise;
        }
      };
      const fixture = await createAgentLifecycleHarness({
        respond: createLifecycleRequest(async (method) => {
          if (method === "thread/start") {
            return threadStartResult("warm-revoked");
          }
          if (method === "app/installed") {
            await pause("app attestation");
            return { apps: [{ id: "fixture-app", enabled: true, callable: true }] };
          }
          throw new Error(`unexpected method: ${method}`);
        }),
      });
      const { client, request } = fixture;
      const abandonClient = vi.fn(async () => {});
      const common = {
        client,
        params,
        userMcpServersEnabled: false,
        abandonClient,
        buildFinalConfigPatch: () => ({ nativeHookRelayGeneration: "original-relay" }),
        pluginThreadConfig: {
          enabled: true,
          requiresCurrentPolicyCheck: true,
          inputFingerprint: "warm-app-input",
          build: async () => {
            await pause("plugin config");
            return {
              enabled: true,
              fingerprint: "warm-app-config",
              inputFingerprint: "warm-app-input",
              diagnostics: [],
              configPatch: createPluginAppConfigPatch(),
              policyContext: createPluginAppPolicyContext(),
              provisionalAppIds: ["fixture-app"],
            };
          },
        },
      };
      const started = await startOrResumeThread(common);
      await retainCodexAppServerLiveThread(
        client,
        started.threadId,
        undefined,
        started.liveThreadConfigFingerprint,
        null,
        started.liveThreadEphemeralPolicy,
      );
      fixture.seed(threadStartResult("sibling"), { loaded: true, subscribed: true });
      const sibling = await claimCodexAppServerLiveThread(client, "sibling");
      expect(sibling).toBeDefined();
      const before = await readCodexAppServerBinding(sessionFile);
      request.mockClear();
      warming = true;
      const pending = startOrResumeThread({
        ...common,
        buildFinalConfigPatch: () => ({ nativeHookRelayGeneration: "stale-refresh" }),
      });
      await entered.promise;
      expect(isCodexAppServerLiveThreadClaimed(client, started.threadId)).toBe(true);
      expect(request.mock.calls.some(([method]) => method.startsWith("thread/"))).toBe(false);
      let successor: typeof sibling;
      if (revocation === "host") {
        closeHost();
      } else {
        fixture.notify({
          method: revocation as "thread/closed" | "thread/archived",
          params: { threadId: started.threadId },
        });
        successor = await claimCodexAppServerLiveThread(client, started.threadId);
        expect(successor).toBeDefined();
      }
      proceed.resolve();
      const error = await pending.catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(AgentHarnessPreflightError);
      expect(error).toMatchObject({
        name: "AgentHarnessPreflightError",
        scope: undefined,
        message: expect.stringContaining("reconnect before continuing"),
      });
      await expect(readCodexAppServerBinding(sessionFile)).resolves.toEqual(before);
      expect(() => sibling!.assertCurrent()).not.toThrow();
      if (successor) {
        expect(() => successor.assertCurrent()).not.toThrow();
      }
      expect(
        request.mock.calls
          .filter(([method]) => method.startsWith("thread/"))
          .map(([method, requestParams]) => [method, requestParams]),
      ).toEqual(
        revocation === "host" ? [["thread/unsubscribe", { threadId: started.threadId }]] : [],
      );
      expect(abandonClient).not.toHaveBeenCalled();
      expect(client.getCloseError()).toBeUndefined();
    },
  );

  it("cold-resumes a warm thread to clear stale enforcing PreToolUse hooks", async () => {
    const { sessionFile, workspaceDir } = createPaths("warm-cleared-hooks");
    const params = createParams(sessionFile, workspaceDir);
    const fake = await createWarmThreadHarness("thread-warm-cleared-hooks");
    const client = fake.client;
    ensureCodexAppServerClientRuntime(client, { agentDir: workspaceDir });
    const buildFinalConfigPatch = vi
      .fn()
      .mockReturnValueOnce({
        configPatch: {
          "features.hooks": true,
          "hooks.PreToolUse": [
            {
              hooks: [
                {
                  type: "command",
                  command: "openclaw hooks relay --event pre_tool_use",
                },
              ],
            },
          ],
        },
        nativeHookRelayGeneration: "generation-policy",
      })
      .mockReturnValueOnce({
        configPatch: { "features.hooks": true, "hooks.PreToolUse": [] },
        nativeHookRelayGeneration: "generation-no-policy",
      });
    const common = {
      client,
      params,
      userMcpServersEnabled: false,
      buildFinalConfigPatch,
    };

    const started = await startOrResumeThread(common);
    await expect(retainThread(client, started)).resolves.toBe(true);
    const resumed = await startOrResumeThread(common);

    expect(resumed).toMatchObject({
      threadId: "thread-warm-cleared-hooks",
      nativeHookRelayGeneration: "generation-no-policy",
      lifecycle: { action: "resumed" },
    });
    expect(fake.request.mock.calls.map(([method]) => method)).toEqual(WARM_RESUME_METHODS);
    const resumeConfig = fake.request.mock.calls.find(
      ([method]) => method === "thread/resume",
    )?.[1];
    expect(resumeConfig).toMatchObject({
      config: { "features.hooks": true, "hooks.PreToolUse": [] },
    });
    expect(JSON.stringify(resumeConfig)).not.toContain("openclaw hooks relay");
  });

  it.each([
    { denied: "image_generate", expected: { "features.image_generation": false } },
    {
      denied: "ask_user",
      expected: {
        "features.default_mode_request_user_input": false,
        "tools.experimental_request_user_input.enabled": false,
      },
    },
  ])(
    "cold-resumes a warm thread when final config adds a $denied deny",
    async ({ denied, expected }) => {
      const { sessionFile, workspaceDir } = createPaths(`warm-${denied}-deny`);
      const params = createParams(sessionFile, workspaceDir);
      const { client, request } = await createWarmThreadHarness(`thread-warm-${denied}-deny`);
      const common = {
        client,
        params,
        userMcpServersEnabled: false,
        config:
          denied === "ask_user" ? { "features.default_mode_request_user_input": true } : undefined,
      };

      const started = await startOrResumeThread(common);
      await expect(retainThread(client, started)).resolves.toBe(true);
      params.pluginHarnessToolPolicySafeDeniedTools = [denied];
      const resumed = await startOrResumeThread(common);

      expect(resumed).toMatchObject({
        threadId: `thread-warm-${denied}-deny`,
        lifecycle: { action: "resumed" },
      });
      expect(request.mock.calls.map(([method]) => method)).toEqual(
        denied === "ask_user"
          ? [...WARM_RESUME_METHODS, "thread/inject_items"]
          : WARM_RESUME_METHODS,
      );
      const resumeParams = request.mock.calls.find(([method]) => method === "thread/resume")?.[1];
      expect(resumeParams).toMatchObject({ config: expected });
      if (denied === "ask_user") {
        expect(
          (resumeParams as { developerInstructions?: string }).developerInstructions,
        ).not.toContain("request_user_input");
      }
    },
  );

  it("rotates a search-enabled thread to disabled search when web_search is safe-denied", async () => {
    const { sessionFile, workspaceDir } = createPaths("warm-web-search-deny");
    const params = createParams(sessionFile, workspaceDir);
    const fixture = await createSequentialLifecycleHarness(() =>
      threadStartResult("thread-unused"),
    );
    const { client, request } = fixture;

    const started = await startOrResumeThread({
      client,
      params,
      userMcpServersEnabled: false,
      webSearchAllowed: true,
      persistentWebSearchAllowed: true,
    });
    await fixture.endTurn(started.threadId);
    params.pluginHarnessToolPolicySafeDeniedTools = ["web_search"];
    const rotated = await startOrResumeThread({
      client,
      params,
      userMcpServersEnabled: false,
      webSearchAllowed: true,
      persistentWebSearchAllowed: false,
    });

    expect(rotated.threadId).toBe("thread-2");
    const starts = request.mock.calls.filter(([method]) => method === "thread/start");
    expect(starts).toHaveLength(2);
    expect(starts[0]?.[1]).toMatchObject({ config: { web_search: "cached" } });
    expect(starts[1]?.[1]).toMatchObject({
      config: {
        "features.code_mode": true,
        "features.shell_tool": true,
        "features.standalone_web_search": false,
        "features.web_search_cached": false,
        "features.web_search_request": false,
        web_search: "disabled",
      },
    });
  });

  it("keeps a warm native session across sticky environment selection changes", async () => {
    const { sessionFile, workspaceDir } = createPaths("environment");
    const request = createFixedThreadRequest("thread-environments", ["thread/start"]);
    const client = createUnobservedThreadClient("client-environments", request) as never;
    ensureCodexAppServerClientRuntime(client, { agentDir: workspaceDir });
    const common = {
      client,
      params: createParams(sessionFile, workspaceDir),
      userMcpServersEnabled: false,
    };
    const firstSelection = [{ environmentId: "environment-a", cwd: workspaceDir }];
    const secondSelection = [{ environmentId: "environment-b", cwd: workspaceDir }];

    const started = await startOrResumeThread({
      ...common,
      environmentSelection: firstSelection,
    });
    await expect(retainThread(client, started)).resolves.toBe(true);
    const switched = await startOrResumeThread({
      ...common,
      environmentSelection: secondSelection,
    });
    await expect(readCodexAppServerBinding(sessionFile)).resolves.toMatchObject({
      threadId: "thread-environments",
      environmentSelectionFingerprint: fingerprintEnvironmentSelection(secondSelection),
    });
    await expect(
      retainCodexAppServerLiveThread(
        client,
        switched.threadId,
        switched.liveThreadOwnership?.release,
        switched.liveThreadConfigFingerprint,
        undefined,
        { instructionSources: [path.join(workspaceDir, "AGENTS.override.md")] },
      ),
    ).resolves.toBe(true);
    const restored = await startOrResumeThread({
      ...common,
      environmentSelection: firstSelection,
    });

    expect(switched.threadId).toBe(started.threadId);
    expect(restored.threadId).toBe(started.threadId);
    expect(restored.preparedInstructionSources).toBeNull();
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      ...PREFLIGHT_METHODS,
      "thread/start",
      ...PREFLIGHT_METHODS,
      ...PREFLIGHT_METHODS,
    ]);
    await expect(readCodexAppServerBinding(sessionFile)).resolves.toMatchObject({
      environmentSelectionFingerprint: fingerprintEnvironmentSelection(firstSelection),
    });
  });

  it("configures the actual manual-resume binding without replacing a cold native thread with no stored tools", async () => {
    const fixture = await createManualResumeFixture({
      cold: true,
      omitCatalog: true,
      receipt: "none",
    });
    try {
      const resumed = await fixture.start();
      expect(resumed).toMatchObject({
        threadId: fixture.threadId,
        clientId: fixture.client.getInstanceId(),
        lifecycle: { action: "resumed" },
      });
      expect(
        (await readCodexAppServerBinding(fixture.sessionFile))?.pendingResumeConfiguration,
      ).toBeUndefined();
      expect(
        fixture.request.mock.calls
          .map(([method]) => method)
          .filter((method) => method !== "skills/list"),
      ).toEqual([
        "thread/read",
        "thread/resume",
        ...PREFLIGHT_METHODS,
        "thread/read",
        "thread/unsubscribe",
        "thread/resume",
        "thread/inject_items",
      ]);
    } finally {
      fixture.close();
    }
  });

  it("preserves pending manual configuration while a different client still owns the writer", async () => {
    const fixture = await createManualResumeFixture({ receipt: "unrelated" });
    try {
      const successor = await createLeasedCodexLifecycleHarness({
        agentDir: path.join(tempDir, "successor"),
        persistedThreads: [fixture.threadId],
        respond: (method) =>
          method === "thread/resume"
            ? threadStartResult(fixture.threadId)
            : readEmptyNativeConfig(method),
      });
      const before = await readCodexAppServerBinding(fixture.sessionFile);
      const outcome = fixture.start({ client: successor.client }).catch((error: unknown) => error);
      await Promise.race([fixture.unsubscribed, outcome]);
      if (vi.isFakeTimers()) {
        await vi.advanceTimersByTimeAsync(10_000);
      }
      await expect(outcome).resolves.toMatchObject({ reason: "timed_out" });
      expect(successor.request.mock.calls.map(([method]) => method)).not.toContain("thread/resume");
      expect(await readCodexAppServerBinding(fixture.sessionFile)).toEqual(before);
    } finally {
      vi.useRealTimers();
      fixture.close();
    }
  });

  it("cold-resumes when Codex persists an absent output schema as null", async () => {
    const tool = createNamedDynamicTool("example");
    const fixture = await createManualResumeFixture({
      cold: true,
      dynamicTools: [tool],
      recordedTools: [{ ...tool, outputSchema: null }],
    });
    try {
      expect((await fixture.start()).threadId).toBe(fixture.threadId);
    } finally {
      fixture.close();
    }
  });

  it.each([
    { options: { receipt: "unrelated" as const }, error: "did not confirm unloading" },
    { options: { receipt: "stale" as const }, error: "did not confirm unloading" },
    { options: { missingMetadata: true }, error: "tool catalog could not be read" },
    {
      options: { recordedTools: [createNamedDynamicTool("old-tool")] },
      error: "immutable native tool catalog",
    },
    { options: { active: true }, error: "native thread is not idle" },
  ])(
    "preserves pending manual resume when native configuration cannot be attested: $options",
    async ({ options, error }) => {
      const fixture = await createManualResumeFixture(options);
      const before = await readCodexAppServerBinding(fixture.sessionFile);
      try {
        await resolveCodexNativeSkillIsolation({
          client: fixture.client,
          cwd: fixture.common.cwd,
          codexHome: fixture.common.appServer.start.env?.CODEX_HOME,
          home: fixture.common.appServer.start.env?.HOME,
          userProfile: fixture.common.appServer.start.env?.USERPROFILE,
        });
        const handlers = [...fixture.notifications];
        const rejected = expect(fixture.start()).rejects.toThrow(error);
        if (options.receipt) {
          await fixture.unsubscribed;
          await vi.advanceTimersByTimeAsync(10_000);
        }
        await rejected;
        expect(await readCodexAppServerBinding(fixture.sessionFile)).toEqual(before);
        expect(fixture.request.mock.calls.some(([method]) => method === "thread/start")).toBe(
          false,
        );
        expect([...fixture.notifications]).toEqual(handlers);
      } finally {
        fixture.close();
      }
    },
  );

  it.each(["claimed", "sibling"] as const)(
    "does not unsubscribe a pending manual-resume thread owned by %s work",
    async (owner) => {
      const fixture = await createManualResumeFixture();
      try {
        if (owner === "claimed") {
          await claimCodexAppServerLiveThread(fixture.client, fixture.threadId);
        } else {
          await testCodexAppServerBindingStore.mutate(
            { kind: "conversation", bindingId: "surviving-conversation" },
            {
              kind: "set",
              binding: {
                threadId: fixture.threadId,
                clientId: fixture.client.getInstanceId(),
                cwd: fixture.common.cwd,
              },
            },
          );
        }
        const before = await readCodexAppServerBinding(fixture.sessionFile);
        await expect(fixture.start()).rejects.toThrow(
          owner === "claimed" ? AgentHarnessPreflightError : /owned by another/,
        );
        expect(await readCodexAppServerBinding(fixture.sessionFile)).toEqual(before);
        expect(
          fixture.request.mock.calls
            .map(([method]) => method)
            .filter((method) => method !== "skills/list"),
        ).toEqual(
          owner === "claimed"
            ? ["thread/read", "thread/resume", "config/read", "configRequirements/read"]
            : ["thread/read", "thread/resume"],
        );
      } finally {
        fixture.close();
      }
    },
  );

  it.each(["user-home", "unknown-search"] as const)(
    "preserves pending manual resume outside its supported configuration scope: %s",
    async (scope) => {
      const fixture = await createManualResumeFixture();
      try {
        const overrides: Partial<Parameters<typeof startOrResumeThread>[0]> =
          scope === "unknown-search"
            ? { nativeProviderWebSearchSupport: "unknown" }
            : {
                appServer: {
                  ...fixture.common.appServer,
                  start: { ...fixture.common.appServer.start, homeScope: "user" },
                },
              };
        const before = await readCodexAppServerBinding(fixture.sessionFile);
        await expect(fixture.start(overrides)).rejects.toThrow(
          "Cannot configure resumed Codex thread",
        );
        expect(await readCodexAppServerBinding(fixture.sessionFile)).toEqual(before);
        expect(
          fixture.request.mock.calls.some(
            ([method]) => method === "thread/start" || method === "thread/unsubscribe",
          ),
        ).toBe(false);
      } finally {
        fixture.close();
      }
    },
  );

  it("refuses a turn-scoped tool policy on a pending manual resume", async () => {
    const fixture = await createManualResumeFixture();
    try {
      const before = await readCodexAppServerBinding(fixture.sessionFile);
      await expect(
        fixture.start({
          params: { ...fixture.common.params, pluginHarnessToolPolicyScope: "turn" },
        }),
      ).rejects.toThrow(
        `Cannot configure resumed Codex thread ${fixture.threadId} under a transient or incompatible session policy. ` +
          "The thread is preserved; retry from its normal session or use /new for the current policy.",
      );
      expect(await readCodexAppServerBinding(fixture.sessionFile)).toEqual(before);
    } finally {
      fixture.close();
    }
  });

  it.each(["attach", "release", "reset"] as const)(
    "queues same-thread %s behind ordinary preparation without blocking siblings",
    async (operation) => {
      const fixture = await createManualResumeFixture({ wireClient: true });
      await fixture.start();
      await fixture.client.request("thread/unsubscribe", { threadId: fixture.threadId });
      fixture.wire!.writes.length = 0;
      const entered = createDeferred<void>();
      const proceed = createDeferred<void>();
      const respond = fixture.request.getMockImplementation()!;
      fixture.request.mockImplementation(async (method) => {
        if (method === "thread/resume") {
          entered.resolve();
          await proceed.promise;
        }
        return respond(method);
      });
      const starting = fixture.start({ developerInstructions: "updated policy" });
      const settledStart = Promise.allSettled([starting]);
      let mutation: Promise<unknown> | undefined;
      try {
        await Promise.race([
          entered.promise,
          settledStart.then(() => {
            throw new Error("resume failed before its response was held");
          }),
        ]);
        mutation =
          operation === "attach"
            ? fixture.attach()
            : operation === "reset"
              ? retireCodexAppServerSessionGeneration({
                  bindingStore: testCodexAppServerBindingStore,
                  identity: fixture.identity,
                  mode: "reset",
                })
              : withCodexAppServerThreadMutation(fixture.threadId, () =>
                  testCodexAppServerBindingStore.withLease(fixture.identity, async () => {
                    const binding = testCodexAppServerBindingStore.read(fixture.identity);
                    if (binding) {
                      await releaseCodexAppServerBindingSubscription(binding, {
                        allowUntracked: true,
                      });
                    }
                  }),
                );
        let mutationSettled = false;
        const settledMutation = mutation.finally(() => {
          mutationSettled = true;
        });
        const results = Promise.allSettled([starting, settledMutation]);
        await withCodexAppServerThreadMutation("unrelated-thread", async () => {});
        expect(mutationSettled).toBe(false);
        proceed.resolve();
        for (const result of await results) {
          expect(
            result.status,
            result.status === "rejected" ? String(result.reason) : operation,
          ).toBe("fulfilled");
        }
        const methods = fixture.wire!.writes.map((line) => (JSON.parse(line) as RpcRequest).method);
        expect(methods.indexOf("thread/inject_items")).toBeGreaterThan(
          methods.lastIndexOf("thread/read", methods.indexOf("thread/inject_items")),
        );
        expect((await readCodexAppServerBinding(fixture.sessionFile))?.threadId).toBe(
          operation === "reset" ? undefined : fixture.threadId,
        );
      } finally {
        proceed.resolve();
        await Promise.allSettled([starting, mutation]);
        fixture.close();
      }
    },
  );

  it.each([
    { pending: true, change: "delete", nativeModelOwned: false },
    { pending: false, change: "replace-client", nativeModelOwned: false },
    { pending: false, change: "delete", nativeModelOwned: true },
  ])(
    "rejects a changed binding queued for preparation ($change, manual intent: $pending, native model: $nativeModelOwned)",
    async ({ pending, change, nativeModelOwned }) => {
      const fixture = await createManualResumeFixture();
      const nativeModel = threadStartResult(fixture.threadId);
      if (!pending) {
        await testCodexAppServerBindingStore.mutate(fixture.identity, {
          kind: "patch",
          threadId: fixture.threadId,
          patch: {
            pendingResumeConfiguration: undefined,
            preserveNativeModel: nativeModelOwned ? true : undefined,
            ...(nativeModelOwned
              ? { model: nativeModel.model, modelProvider: nativeModel.modelProvider }
              : {}),
          },
        });
      }
      if (nativeModelOwned) {
        fixture.common.params.expectedSessionRuntimeOwnership = {
          model: "native",
          auth: "host",
          modelRef: { model: nativeModel.model, provider: nativeModel.modelProvider },
        };
      }
      const entered = createDeferred<void>();
      const release = createDeferred<void>();
      const blocker = withCodexAppServerThreadMutation(fixture.threadId, async () => {
        entered.resolve();
        await release.promise;
      });
      await entered.promise;
      const readBinding = testCodexAppServerBindingStore.readAsync.bind(
        testCodexAppServerBindingStore,
      );
      const read = vi.spyOn(testCodexAppServerBindingStore, "readAsync");
      const pendingRead = createDeferred<void>();
      read.mockImplementationOnce(async (identity) => {
        const binding = await readBinding(identity);
        pendingRead.resolve();
        return binding;
      });
      const starting = fixture.start();
      try {
        await pendingRead.promise;
        const current = await readCodexAppServerBinding(fixture.sessionFile);
        expect(current).toBeDefined();
        await testCodexAppServerBindingStore.mutate(
          fixture.identity,
          change === "delete"
            ? { kind: "clear", threadId: fixture.threadId }
            : {
                kind: "set",
                binding: {
                  ...current!,
                  ...(change === "replace-client"
                    ? { clientId: "replacement-client" }
                    : { threadId: "replacement-thread" }),
                },
              },
        );
        release.resolve();
        await expect(starting).rejects.toThrow(
          nativeModelOwned && change === "delete"
            ? "native session ownership is missing or changed"
            : "acquiring thread lifecycle ownership",
        );
        expect(fixture.request.mock.calls.map(([method]) => method)).toEqual([
          "thread/read",
          "thread/resume",
        ]);
      } finally {
        release.resolve();
        await blocker;
        read.mockRestore();
        fixture.close();
      }
    },
  );

  it("releases a retained subscription when its unchanged binding loses ownership", async () => {
    const { sessionFile, workspaceDir } = createPaths("warm-conflict");
    const params = createParams(sessionFile, workspaceDir);
    const request = createLifecycleRequest(async (method: string) => {
      if (method === "thread/start") {
        return threadStartResult("thread-warm-conflict");
      }
      if (method === "thread/unsubscribe") {
        return { status: "unsubscribed" };
      }
      throw new Error(`unexpected method: ${method}`);
    });
    const { client } = createFakeCodexAppServerClient(request);
    ensureCodexAppServerClientRuntime(client, { agentDir: workspaceDir });
    const common = {
      client,
      params,
      cwd: workspaceDir,
      dynamicTools: [],
      appServer: createThreadLifecycleAppServerOptions(),
      userMcpServersEnabled: false,
    };
    const started = await startOrResumeThread(common);
    await retainThread(client, started);
    const conflictBindingStore = {
      ...testCodexAppServerBindingStore,
      mutate: vi.fn(async (...args: Parameters<typeof testCodexAppServerBindingStore.mutate>) => {
        if (args[1].kind === "patch") {
          return false;
        }
        return await testCodexAppServerBindingStore.mutate(...args);
      }),
    };

    await expect(
      startOrResumeThreadImpl({ ...common, bindingStore: conflictBindingStore }),
    ).rejects.toMatchObject({ name: "CodexThreadBindingConflictError" });

    expect(conflictBindingStore.mutate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ kind: "patch", threadId: "thread-warm-conflict" }),
      expect.any(Function),
      expect.objectContaining({
        assertCurrent: expect.any(Function),
        withCurrent: expect.any(Function),
      }),
    );
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      ...PREFLIGHT_METHODS,
      "thread/start",
      ...PREFLIGHT_METHODS,
      "thread/unsubscribe",
    ]);
  });

  it("releases a retained subscription before changing context-engine mode", async () => {
    const { sessionFile, workspaceDir } = createPaths("warm-context");
    const params = createParams(sessionFile, workspaceDir);
    let startCount = 0;
    const request = createLifecycleRequest(async (method: string) => {
      if (method === "thread/start") {
        startCount += 1;
        return threadStartResult(`thread-warm-context-${startCount}`);
      }
      if (method === "thread/unsubscribe") {
        return { status: "unsubscribed" };
      }
      throw new Error(`unexpected method: ${method}`);
    });
    const client = createUnobservedThreadClient("client-warm-context", request) as never;
    ensureCodexAppServerClientRuntime(client, { agentDir: workspaceDir });
    const common = {
      client,
      params,
      userMcpServersEnabled: false,
    };
    const started = await startOrResumeThread(common);
    await expect(retainThread(client, started)).resolves.toBe(true);

    params.contextEngine = {
      info: { id: "lossless-claw", name: "Lossless Claw", ownsCompaction: true },
      assemble: vi.fn(),
      compact: vi.fn(),
    } as never;
    params.contextTokenBudget = 400_000;
    const rotated = await startOrResumeThread(common);

    expect(request.mock.calls.map(([method]) => method)).toEqual([
      ...PREFLIGHT_METHODS,
      "thread/start",
      ...PREFLIGHT_METHODS,
      "thread/unsubscribe",
      "thread/start",
    ]);
    expect(rotated).toMatchObject({
      threadId: "thread-warm-context-2",
      contextEngine: { engineId: "lossless-claw" },
      lifecycle: { action: "started", rotatedContextEngineBinding: true },
    });
  });

  it("resumes a retained persistent thread with refreshed persona, skills, and turn context", async () => {
    const { sessionFile, workspaceDir } = createPaths("warm-skills");
    const params = createParams(sessionFile, workspaceDir);
    const firstTurnContext = "Current conversation: original channel context";
    const secondTurnContext = "Current conversation: updated channel context";
    params.extraSystemPrompt = firstTurnContext;
    params.extraSystemPromptTurnContext = { start: 0, text: firstTurnContext };
    const { client, request } = await createWarmThreadHarness("thread-warm-skills");
    const common = {
      client,
      params,
      userMcpServersEnabled: false,
      developerInstructions: "generic policy",
    };
    const firstSkills =
      "## OpenClaw Skills\n\nweather\n\n<AGENT_SOUL>Original persona</AGENT_SOUL>";
    const secondSkills = "## OpenClaw Skills\n\nweather\n\n<AGENT_SOUL>Edited persona</AGENT_SOUL>";
    const started = await startOrResumeThread({ ...common, refreshableInstructions: firstSkills });
    const startedRequest = request.mock.calls.find(([method]) => method === "thread/start")?.[1];
    expect(startedRequest).toMatchObject({
      developerInstructions: expect.stringContaining(
        `<thread_policy>\ngeneric policy\n\n${firstTurnContext}`,
      ),
    });
    expect(startedRequest).toMatchObject({
      developerInstructions: expect.stringContaining(firstSkills),
    });
    await retainThread(client, started);

    params.extraSystemPrompt = secondTurnContext;
    params.extraSystemPromptTurnContext = { start: 0, text: secondTurnContext };
    const resumed = await startOrResumeThread({ ...common, refreshableInstructions: secondSkills });

    expect(resumed).toMatchObject({
      threadId: "thread-warm-skills",
      lifecycle: { action: "resumed" },
    });
    expect(resumed.liveThreadConfigFingerprint).not.toBe(started.liveThreadConfigFingerprint);
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      ...WARM_RESUME_METHODS,
      "thread/inject_items",
    ]);
    const resumeParams = request.mock.calls.find(([method]) => method === "thread/resume")?.[1];
    expect(resumeParams).toMatchObject({
      developerInstructions: expect.stringContaining(
        `<thread_policy>\ngeneric policy\n\n${secondTurnContext}`,
      ),
    });
    const injected = request.mock.calls.find(([method]) => method === "thread/inject_items")?.[1];
    expect(injected).toMatchObject({
      threadId: "thread-warm-skills",
      items: [
        {
          type: "message",
          role: "developer",
          content: [
            {
              type: "input_text",
              text: expect.stringContaining(secondSkills),
            },
          ],
        },
      ],
    });
  });

  it("releases and resumes a retained thread when its auth profile changes", async () => {
    const { sessionFile, workspaceDir } = createPaths("warm-auth");
    const params = createParams(sessionFile, workspaceDir);
    params.authProfileId = "openai:before";
    const { client, request } = await createWarmThreadHarness("thread-warm-auth");
    const common = {
      client,
      params,
      userMcpServersEnabled: false,
    };
    const started = await startOrResumeThread(common);
    await retainThread(client, started);

    params.authProfileId = "openai:after";
    const resumed = await startOrResumeThread(common);

    expect(request.mock.calls.map(([method]) => method)).toEqual(WARM_RESUME_METHODS);
    expect(resumed).toMatchObject({
      authProfileId: "openai:after",
      threadId: "thread-warm-auth",
      lifecycle: { action: "resumed" },
    });
    expect(resumed.liveThreadConfigFingerprint).not.toBe(started.liveThreadConfigFingerprint);
  });

  it("rejects MCP drift when restarting a required-workspace incognito thread", async () => {
    const { sessionFile, workspaceDir } = createPaths("incognito");
    const params = createParams(sessionFile, workspaceDir);
    params.sessionKey = "agent:main:dashboard:incognito-two-turns";
    params.requireWorkspaceOnly = true;
    params.sessionRoot = workspaceDir;
    let secondTurn = false;
    const request = vi.fn(async (method: string, _params?: unknown) => {
      if (method === "config/read") {
        return { origins: {}, layers: [], config: { mcp_servers: {} } };
      }
      if (method === "configRequirements/read") {
        return { requirements: null };
      }
      if (method === "mcpServerStatus/list") {
        return {
          data: secondTurn
            ? [
                {
                  ...disabledMcpServerStatus("unexpected-server"),
                  serverInfo: { name: "unexpected-server", version: "1.0" },
                  tools: { unexpected_tool: { name: "unexpected_tool", inputSchema: {} } },
                },
              ]
            : [],
          nextCursor: null,
        };
      }
      if (method === "thread/start") {
        return threadStartResult("thread-incognito");
      }
      if (method === "thread/unsubscribe") {
        return { status: "unsubscribed" };
      }
      throw new Error(`unexpected method: ${method}`);
    });
    const client = createUnobservedThreadClient("client-incognito", request) as never;
    ensureCodexAppServerClientRuntime(client, { agentDir: workspaceDir });
    const common = {
      client,
      params,
      userMcpServersEnabled: false,
      nativeCodeModeEnabled: false,
    };

    const first = await startOrResumeThread(common);
    expect(request.mock.calls.find(([method]) => method === "thread/start")?.[1]).toEqual(
      expect.objectContaining({ environments: [] }),
    );
    await retainCodexAppServerLiveThread(
      client,
      first.threadId,
      undefined,
      first.liveThreadConfigFingerprint,
      null,
      first.liveThreadEphemeralPolicy,
    );
    const before = await readCodexAppServerBinding(sessionFile);
    secondTurn = true;
    await expect(startOrResumeThread(common)).rejects.toThrow(
      "Codex restricted-tool-surface MCP attestation found unexpected server unexpected-server",
    );
    await expect(readCodexAppServerBinding(sessionFile)).resolves.toEqual(before);
    expect(
      request.mock.calls
        .filter(([method]) => method.startsWith("thread/"))
        .map(([method, requestParams]) => [method, requestParams]),
    ).toEqual([
      ["thread/start", expect.objectContaining({ ephemeral: true })],
      ["thread/start", expect.objectContaining({ ephemeral: true, environments: [] })],
      ["thread/unsubscribe", { threadId: first.threadId }],
    ]);
  });

  it.each([
    {
      name: "leaving Ultrafast with an inherited lower limit",
      fastMode: "ultrafast",
      nextFastMode: true,
      nativeLimit: 120_000,
      nativeScope: "total",
      retained: true,
      expectedLimit: 120_000,
      nativeLoaded: null,
    },
    {
      name: "leaving Ultrafast with the native default scope",
      fastMode: "ultrafast",
      nextFastMode: true,
      nativeLimit: 120_000,
      nativeScope: undefined,
      retained: true,
      expectedLimit: 120_000,
      nativeLoaded: null,
    },
    {
      name: "entering Ultrafast with unchanged inherited settings",
      fastMode: true,
      nextFastMode: "ultrafast",
      nativeLimit: 120_000,
      nativeScope: "total",
      retained: true,
      expectedLimit: 120_000,
      nativeLoaded: null,
    },
    {
      name: "replacing an unavailable Ultrafast thread",
      fastMode: "ultrafast",
      nextFastMode: "ultrafast",
      nativeLimit: 700_000,
      nativeScope: "total",
      retained: false,
      expectedLimit: 260_000,
      nativeLoaded: null,
    },
    {
      name: "deferring unloaded native-owned threads to replacement authority",
      fastMode: "ultrafast",
      nextFastMode: "ultrafast",
      nativeLimit: 700_000,
      nativeScope: "total",
      retained: false,
      expectedLimit: 260_000,
      nativeLoaded: false,
    },
    {
      name: "preserving unknown creation settings on a live native-owned thread",
      fastMode: true,
      nextFastMode: "ultrafast",
      nativeLimit: 700_000,
      nativeScope: "total",
      retained: false,
      expectedLimit: 700_000,
      nativeLoaded: true,
    },
  ] as const)("continues incognito compaction when $name", async (testCase) => {
    const { sessionFile, workspaceDir } = createPaths();
    const params = createParams(sessionFile, workspaceDir);
    params.sessionKey = "agent:main:dashboard:incognito-compaction";
    params.fastMode = testCase.fastMode;
    params.agentDir = path.join(tempDir, "agent");
    let starts = 0;
    let catalogLookups = 0;
    const fixture = await createLeasedCodexLifecycleHarness({
      agentDir: params.agentDir,
      respond: async (method) => {
        if (method === "config/read") {
          return {
            config: {
              model_auto_compact_token_limit: testCase.nativeLimit,
              ...(testCase.nativeScope
                ? { model_auto_compact_token_limit_scope: testCase.nativeScope }
                : {}),
            },
            origins: {},
            layers: [],
          };
        }
        if (method === "configRequirements/read") {
          return { requirements: null };
        }
        if (method === "model/list") {
          if (++catalogLookups > 2) {
            throw new Error("Synthetic catalog unavailable during replacement");
          }
          return {
            data: [
              {
                id: params.modelId,
                model: params.modelId,
                displayName: "Synthetic model",
                description: "Synthetic model",
                hidden: false,
                isDefault: false,
                supportedReasoningEfforts: [],
                defaultReasoningEffort: "medium",
                serviceTiers: [{ id: "ultrafast", name: "Ultrafast", description: "Faster" }],
              },
            ],
            nextCursor: null,
          };
        }
        if (method === "thread/start") {
          return threadStartResult(`incognito-${++starts}`);
        }
        throw new Error(`unexpected method: ${method}`);
      },
    });
    const common = { client: fixture.client, params, userMcpServersEnabled: false };
    const first = await startOrResumeThread(common);
    expect(first.liveThreadEphemeralPolicy).toMatchObject({
      autoCompactTokenLimit: testCase.expectedLimit,
      autoCompactTokenLimitScope: "total",
    });
    if (testCase.retained) {
      await retainCodexAppServerLiveThread(
        fixture.client,
        first.threadId,
        undefined,
        first.liveThreadConfigFingerprint,
        null,
        first.liveThreadEphemeralPolicy,
      );
    }
    if (testCase.nativeLoaded !== null) {
      const binding = (await readCodexAppServerBinding(sessionFile))!;
      await writeRawCodexAppServerBinding(sessionFile, { ...binding, preserveNativeModel: true });
      fixture.seed(threadStartResult(first.threadId), {
        loaded: testCase.nativeLoaded,
        subscribed: testCase.nativeLoaded,
      });
      params.expectedSessionRuntimeOwnership = {
        model: "native",
        auth: "host",
        modelRef: { model: first.model!, provider: first.modelProvider! },
      };
    }
    params.fastMode = testCase.nextFastMode;
    if (testCase.nativeLoaded !== null) {
      const before = await readCodexAppServerBinding(sessionFile);
      await expect(startOrResumeThread(common)).rejects.toThrow(
        testCase.nativeLoaded
          ? "compaction settings"
          : "native model ownership prevents rotating an unavailable ephemeral thread",
      );
      await expect(readCodexAppServerBinding(sessionFile)).resolves.toEqual(before);
      expect(
        fixture.request.mock.calls.filter(([method]) => method === "thread/start"),
      ).toHaveLength(1);
      return;
    }
    const second = await startOrResumeThread(common);
    expect(second).toMatchObject({
      threadId: testCase.retained ? first.threadId : "incognito-2",
      lifecycle: { action: testCase.retained ? "resumed" : "started" },
    });
    if (!testCase.retained) {
      expect(second.preparedServiceTier).toBe("ultrafast");
      expect(catalogLookups).toBe(2);
      expect(
        fixture.request.mock.calls.filter(([method]) => method === "thread/start")[1]?.[1],
      ).toMatchObject({
        config: {
          model_auto_compact_token_limit: 260_000,
          model_auto_compact_token_limit_scope: "total",
        },
      });
    }
    expect(
      fixture.request.mock.calls
        .filter(([method]) => method === "thread/start" || method === "thread/resume")
        .map(([method, requestParams]) => [method, requestParams]),
    ).toEqual(
      testCase.retained
        ? [["thread/start", expect.objectContaining({ ephemeral: true })]]
        : [
            ["thread/start", expect.objectContaining({ ephemeral: true })],
            ["thread/start", expect.objectContaining({ ephemeral: true })],
          ],
    );
  });

  it("isolates transient message-only completion threads without replacing the parent binding", async () => {
    const { sessionFile, workspaceDir } = createPaths("message-only");
    await writeEmptyToolsBinding(sessionFile, workspaceDir, {
      threadId: "thread-parent",
    });
    const params = createParams(sessionFile, workspaceDir);
    params.toolsAllow = ["message"];
    params.sourceReplyDeliveryMode = "message_tool_only";
    params.delegationCapability = "report_only";
    params.inputProvenance = {
      kind: "inter_session",
      sourceSessionKey: "agent:main:subagent:child",
      sourceChannel: "internal",
      sourceTool: "subagent_announce",
    };
    let nextThread = 1;
    const request = vi.fn(async (method: string, _requestParams?: unknown) => {
      if (method === "config/read") {
        return {
          layers: [{ name: { type: "packagedDefaults", file: "/managed/codex/defaults.toml" } }],
          config: {
            mcp_servers: {
              "arbitrary.server": { command: "inherited-mcp" },
              "local helper": { url: "https://mcp.example.test" },
            },
          },
        };
      }
      if (method === "configRequirements/read") {
        return { requirements: null };
      }
      if (method === "thread/start") {
        return threadStartResult(`thread-message-only-${nextThread++}`);
      }
      if (method === "mcpServerStatus/list") {
        return {
          data: [
            disabledMcpServerStatus("arbitrary.server"),
            disabledMcpServerStatus("local helper"),
            disabledMcpServerStatus("request-only"),
          ],
          nextCursor: null,
        };
      }
      throw new Error(`unexpected method: ${method}`);
    });
    const messageTool = createMessageDynamicTool("Send the source conversation reply");
    const common = {
      client: { request } as never,
      params,
      appServer: createThreadLifecycleAppServerOptions(),
      dynamicTools: [messageTool],
      config: {
        "features.apps": true,
        "features.chronicle": true,
        "features.current_time_reminder": true,
        "features.deferred_executor": true,
        "features.hooks": true,
        "features.image_generation": true,
        "features.plugins": true,
        "features.skill_search": true,
        "features.shell_tool": true,
        "features.standalone_web_search": true,
        "features.token_budget": true,
        "features.unified_exec": true,
        "features.view_image": true,
        "orchestrator.mcp.enabled": true,
        "tools.experimental_request_user_input.enabled": true,
        "tools.update_plan.enabled": true,
        mcp_servers: {
          "request-only": { command: "request-mcp" },
        },
        web_search: "live",
      },
      nativeCodeModeEnabled: false,
      userMcpServersEnabled: false,
      hostSystemAgentActive: false,
    };

    const first = await startOrResumeThread(common);
    const second = await startOrResumeThread(common);

    expect(first.lifecycle.action).toBe("started");
    expect(second.lifecycle.action).toBe("started");
    expect(first.threadId).toBe("thread-message-only-1");
    expect(second.threadId).toBe("thread-message-only-2");
    expect(first).not.toHaveProperty("liveThreadConfigFingerprint");
    expect(second).not.toHaveProperty("liveThreadConfigFingerprint");
    expect((await readCodexAppServerBinding(sessionFile))?.threadId).toBe("thread-parent");
    const threadRequests = request.mock.calls.filter(([method]) => method === "thread/start");
    expect(threadRequests).toHaveLength(2);
    const resumeRequest = await buildThreadResumeParams(params, {
      threadId: first.threadId,
      appServer: common.appServer,
      dynamicTools: common.dynamicTools,
      config: common.config,
      nativeCodeModeEnabled: false,
      hostSystemAgentActive: false,
      restrictedToolSurfaceInheritedMcpServerNames: ["arbitrary.server", "local helper"],
    });
    const threadPayloads = [
      ...threadRequests.map(([, threadRequest]) => threadRequest),
      resumeRequest,
    ];
    for (const threadRequest of threadPayloads) {
      expect(threadRequest).toEqual(
        expect.objectContaining({
          config: expect.objectContaining({
            mcp_servers: {
              "arbitrary.server": { enabled: false },
              "local helper": { enabled: false },
              "request-only": { command: "request-mcp", enabled: false },
            },
            web_search: "disabled",
          }),
          developerInstructions: expect.not.stringContaining("`message(action=send)`"),
        }),
      );
      const typedThreadRequest = threadRequest as {
        config?: Record<string, unknown>;
        developerInstructions?: string;
      };
      const threadConfig = typedThreadRequest.config;
      for (const disabledFeature of [
        "features.apps",
        "features.current_time_reminder",
        "features.deferred_executor",
        "features.hooks",
        "features.image_generation",
        "features.plugins",
        "features.standalone_web_search",
        "features.token_budget",
        "orchestrator.mcp.enabled",
        "tools.experimental_request_user_input.enabled",
        "tools.update_plan.enabled",
      ]) {
        expect(threadConfig?.[disabledFeature]).toBe(false);
      }
      expect(typedThreadRequest.developerInstructions).not.toContain("`tool_search`");
    }
    for (const [, startRequest] of threadRequests) {
      expect(startRequest).toEqual(
        expect.objectContaining({ dynamicTools: [messageTool], environments: [] }),
      );
    }
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      ...PREFLIGHT_METHODS,
      "thread/start",
      "mcpServerStatus/list",
      ...PREFLIGHT_METHODS,
      "thread/start",
      "mcpServerStatus/list",
    ]);
    for (const threadId of ["thread-message-only-1", "thread-message-only-2"]) {
      expect(request).toHaveBeenCalledWith(
        "mcpServerStatus/list",
        { threadId, detail: "toolsAndAuthOnly" },
        expect.anything(),
      );
    }
  });

  it.each([
    { cleanup: "unconfirmed", cleanupFails: true, revokeHost: false },
    { cleanup: "host revoked", cleanupFails: false, revokeHost: true },
  ])(
    "cleans the resumed subscription after MCP attestation failure, cleanup=$cleanup",
    async ({ cleanupFails, revokeHost }) => {
      const { sessionFile, workspaceDir } = createPaths();
      const params = createParams(sessionFile, workspaceDir);
      params.toolsAllow = ["openclaw"];
      const closeHost = await bindProductionHarnessHostCapabilitiesForTest(params);
      const cleanupEntered = createDeferred<void>();
      const cleanupProceed = createDeferred<void>();
      let attestationCount = 0;
      let rejectUnsubscribe = false;
      let pauseCleanup = false;
      const respond = vi.fn(async (method: string) => {
        if (method === "config/read" || method === "configRequirements/read") {
          return readEmptyNativeConfig(method);
        }
        if (method === "thread/start" || method === "thread/resume") {
          return threadStartResult("thread-ring-zero");
        }
        if (method === "mcpServerStatus/list") {
          attestationCount += 1;
          return attestationCount === 1
            ? { data: [], nextCursor: null }
            : { data: [{ name: "late-server" }], nextCursor: null };
        }
        throw new Error(`unexpected method: ${method}`);
      });
      const fixture = await createAgentLifecycleHarness({
        respond,
        unsubscribe: async () => {
          if (pauseCleanup) {
            cleanupEntered.resolve();
            await cleanupProceed.promise;
          }
          if (rejectUnsubscribe) {
            throw new Error("unsubscribe unavailable");
          }
          return { status: "unsubscribed" };
        },
      });
      const { client, request } = fixture;
      const abandonClient = vi.fn(async () => {});
      const common = {
        client,
        abandonClient,
        params,
        dynamicTools: [createNamedDynamicTool("openclaw")],
        nativeCodeModeEnabled: false,
        userMcpServersEnabled: false,
        hostSystemAgentActive: true,
      };

      await startOrResumeThread(common);
      await fixture.endTurn("thread-ring-zero");
      const before = await readCodexAppServerBinding(sessionFile);
      rejectUnsubscribe = cleanupFails;
      pauseCleanup = revokeHost;
      const pending = startOrResumeThread(common).catch((cause: unknown) => cause);
      if (revokeHost) {
        await cleanupEntered.promise;
        closeHost();
        cleanupProceed.resolve();
      }
      const error = await pending;
      expect(await readCodexAppServerBinding(sessionFile)).toEqual(before);
      expect(error).toMatchObject({
        name: "CodexThreadPolicyHandoffError",
        outcome: "not-written",
        cause: expect.objectContaining({
          message: "Codex mcpServerStatus/list returned an invalid restricted-tool-surface server",
        }),
      });

      expect(abandonClient).toHaveBeenCalledTimes(cleanupFails || revokeHost ? 1 : 0);
      expect(request.mock.calls.map(([method]) => method)).toEqual([
        ...PREFLIGHT_METHODS,
        "thread/start",
        "mcpServerStatus/list",
        "thread/unsubscribe",
        ...PREFLIGHT_METHODS,
        "thread/read",
        "thread/resume",
        "mcpServerStatus/list",
        "thread/unsubscribe",
      ]);
      expect(
        request.mock.calls.some(
          ([method]) => method === "turn/start" || method === "thread/delete",
        ),
      ).toBe(false);
    },
  );

  it.each([
    {
      expectedError:
        'Codex restricted tool surface cannot override config layer legacyManagedConfigTomlFromFile; migrate /etc/codex/managed_config.toml to /etc/codex/requirements.toml before running restricted or isolated turns. For ChatGPT-only authentication, use allowed_login_methods = ["chatgpt"] in /etc/codex/requirements.toml.',
      name: "legacy managed file",
      layer: {
        name: {
          file: "/etc/codex/managed_config.toml",
          type: "legacyManagedConfigTomlFromFile",
        },
      },
    },
    {
      expectedError:
        'Codex restricted tool surface cannot override config layer legacyManagedConfigTomlFromMdm; replace the legacy MDM payload with base64-encoded TOML requirements in the com.openai.codex managed preference requirements_toml_base64 before running restricted or isolated turns. For ChatGPT-only authentication, include allowed_login_methods = ["chatgpt"] in that TOML payload.',
      name: "legacy managed MDM",
      layer: { name: { type: "legacyManagedConfigTomlFromMdm" } },
    },
    {
      expectedError: /config layer/u,
      name: "unknown future",
      layer: { name: { type: "futureManaged" } },
    },
    { expectedError: /config layers/u, name: "malformed", layer: { name: {} } },
  ])(
    "fails closed on $name config layers before OpenClaw thread/start",
    async ({ expectedError, layer }) => {
      const { sessionFile, workspaceDir } = createPaths();
      const params = createParams(sessionFile, workspaceDir);
      params.toolsAllow = ["openclaw"];
      const request = vi.fn(async (method: string) => {
        if (method === "config/read") {
          return { config: {}, layers: [layer] };
        }
        throw new Error(`unexpected method: ${method}`);
      });

      await expect(
        startOrResumeThread({
          client: { request } as never,
          params,
          dynamicTools: [createNamedDynamicTool("openclaw")],
          nativeCodeModeEnabled: false,
          userMcpServersEnabled: false,
          hostSystemAgentActive: true,
        }),
      ).rejects.toThrow(expectedError);
      expect(request.mock.calls.map(([method]) => method)).toEqual(["config/read"]);
    },
  );

  it.each(["managed_hooks"] as const)(
    "fails closed on non-empty %s requirements before OpenClaw thread/start",
    async (requirementsKey) => {
      const { sessionFile, workspaceDir } = createPaths();
      const params = createParams(sessionFile, workspaceDir);
      params.toolsAllow = ["openclaw"];
      const request = vi.fn(async (method: string) => {
        if (method === "config/read") {
          return { config: {}, layers: [] };
        }
        if (method === "configRequirements/read") {
          return {
            requirements: {
              [requirementsKey]: {
                PreToolUse: [{ matcher: "*", hooks: [{ type: "command" }] }],
              },
            },
          };
        }
        throw new Error(`unexpected method: ${method}`);
      });

      await expect(
        startOrResumeThread({
          client: { request } as never,
          params,
          dynamicTools: [createNamedDynamicTool("openclaw")],
          nativeCodeModeEnabled: false,
          userMcpServersEnabled: false,
          hostSystemAgentActive: true,
        }),
      ).rejects.toThrow("cannot override managed hooks");
      expect(request.mock.calls.map(([method]) => method)).toEqual([...PREFLIGHT_METHODS]);
    },
  );

  it("admits configured managed hooks for an interactive plugin-policy turn", async () => {
    const { sessionFile, workspaceDir } = createPaths("plugin-policy");
    const params = createParams(sessionFile, workspaceDir);
    params.pluginHarnessToolPolicyRestricted = true;
    const respond = vi.fn(async (method: string) => {
      if (method === "config/read") {
        return { config: {}, origins: {}, layers: [] };
      }
      if (method === "configRequirements/read") {
        return {
          requirements: {
            hooks: {
              PreToolUse: [{ matcher: "*", hooks: [{ type: "command" }] }],
            },
            featureRequirements: { hooks: true },
          },
        };
      }
      if (method === "thread/start") {
        return threadStartResult("thread-plugin-policy-managed-hooks");
      }
      if (method === "mcpServerStatus/list") {
        return { data: [], nextCursor: null };
      }
      throw new Error(`unexpected method: ${method}`);
    });
    const fixture = await createAgentLifecycleHarness({ respond });

    await expect(
      startOrResumeThread({
        client: fixture.client,
        params,
        nativeCodeModeEnabled: false,
        userMcpServersEnabled: false,
        hostSystemAgentActive: false,
      }),
    ).resolves.toMatchObject({
      threadId: "thread-plugin-policy-managed-hooks",
      lifecycle: { action: "started" },
    });
    expect(fixture.request.mock.calls.map(([method]) => method)).toEqual([
      ...PREFLIGHT_METHODS,
      "thread/start",
      "mcpServerStatus/list",
    ]);
  });

  registerManagedFeaturePinTests({
    createPaths,
    createParams,
    startOrResumeThread,
    preflightMethods: PREFLIGHT_METHODS,
  });

  it("discards the fresh ephemeral thread after MCP attestation finds a malformed inventory", async () => {
    const { sessionFile, workspaceDir } = createPaths();
    await writeEmptyToolsBinding(sessionFile, workspaceDir, {
      threadId: "thread-normal",
    });
    const predecessor = await readCodexAppServerBinding(sessionFile);
    const params = createParams(sessionFile, workspaceDir);
    params.toolsAllow = ["openclaw"];
    params.sessionKey = "agent:main:internal-session-effects:incognito-mcp-attestation";
    const abandonClient = vi.fn(async () => {});
    const request = vi.fn(async (method: string) => {
      if (method === "config/read" || method === "configRequirements/read") {
        return readEmptyNativeConfig(method);
      }
      if (method === "thread/start") {
        return threadStartResult("thread-ring-zero");
      }
      if (method === "thread/unsubscribe") {
        return { status: "unsubscribed" };
      }
      if (method === "mcpServerStatus/list") {
        return { data: "invalid" };
      }
      throw new Error(`unexpected method: ${method}`);
    });

    await expect(
      startOrResumeThread({
        client: { request } as never,
        abandonClient,
        params,
        dynamicTools: [createNamedDynamicTool("openclaw")],
        nativeCodeModeEnabled: false,
        userMcpServersEnabled: false,
        hostSystemAgentActive: true,
      }),
    ).rejects.toThrow("returned an invalid restricted-tool-surface attestation");
    expect(abandonClient).not.toHaveBeenCalled();
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      ...PREFLIGHT_METHODS,
      "thread/start",
      "mcpServerStatus/list",
      "thread/unsubscribe",
    ]);
    expect(await readCodexAppServerBinding(sessionFile)).toEqual(predecessor);
  });

  it.each(["thread-start", "binding-commit"])(
    "discards a fresh thread when abort arrives during %s",
    async (phase) => {
      const { sessionFile } = createPaths();

      const abortController = new AbortController();
      if (phase === "binding-commit") {
        const mutate = testCodexAppServerBindingStore.mutate.bind(testCodexAppServerBindingStore);
        vi.spyOn(testCodexAppServerBindingStore, "mutate").mockImplementation(async (...args) => {
          if (args[1].kind === "set") {
            abortController.abort("test_abort");
          }
          return await mutate(...args);
        });
      }
      const startResponse = createDeferred<ReturnType<typeof threadStartResult>>();
      const request = createLifecycleRequest(async (method: string, _requestParams?: unknown) => {
        if (method === "thread/start") {
          return await startResponse.promise;
        }
        if (method === "thread/delete") {
          return {};
        }
        throw new Error(`unexpected method: ${method}`);
      });

      const run = startOrResumeThread({
        client: { request } as never,
        signal: abortController.signal,
      });
      await vi.waitFor(() =>
        expect(request).toHaveBeenCalledWith("thread/start", expect.any(Object), {
          signal: abortController.signal,
          assertCurrent: expect.any(Function),
          withCurrent: expect.any(Function),
        }),
      );
      if (phase === "thread-start") {
        abortController.abort("test_abort");
      }
      startResponse.resolve(threadStartResult("thread-after-abort"));

      await expect(run).rejects.toThrow("test_abort");
      await expect(readCodexAppServerBinding(sessionFile)).resolves.toBeUndefined();
      expect(request.mock.calls.map(([method]) => method)).toEqual([
        ...PREFLIGHT_METHODS,
        "thread/start",
        "thread/delete",
      ]);
    },
  );

  it.each([
    ["gpt-5.6-luna", "gpt-5.6-sol"],
    ["gpt-5.6-luna", "gpt-6-sol"],
  ])("starts a fresh thread when switching from %s to %s", async (bindingModel, requestedModel) => {
    const sessionFile = path.join(tempDir, `${bindingModel}-${requestedModel}.jsonl`);
    const workspaceDir = path.join(tempDir, "workspace");
    await writeCodexAppServerBinding(sessionFile, {
      threadId: "thread-existing",
      cwd: workspaceDir,
      model: bindingModel,
    });
    const params = createParams(sessionFile, workspaceDir);
    params.modelId = requestedModel;
    const request = createLifecycleRequest(async (method: string, requestParams?: unknown) => {
      if (method === "model/list") {
        return {
          data: (
            [
              ["gpt-5.6-luna", "v1"],
              ["gpt-5.6-sol", "v2"],
              ["gpt-6-sol", "v2"],
            ] as const
          ).map(([model, multiAgentVersion]) =>
            Object.assign(createModelFixture(model), { multiAgentVersion }),
          ),
          nextCursor: null,
        };
      }
      if (method === "thread/start") {
        const response = threadStartResult("thread-rebound");
        response.model = (requestParams as { model: string }).model;
        return response;
      }
      throw new Error(`unexpected method: ${method}`);
    });

    const binding = await startOrResumeThread({
      client: { request } as never,
      params,
    });

    expect(request.mock.calls.map(([method]) => method)).toEqual([
      ...PREFLIGHT_METHODS,
      "model/list",
      "thread/start",
    ]);
    expect(request.mock.calls.find(([method]) => method === "thread/start")?.[1]).toMatchObject({
      model: requestedModel,
    });
    expect(binding).toMatchObject({
      threadId: "thread-rebound",
      model: requestedModel,
      lifecycle: { action: "started" },
    });
  });

  it.each(["native-model", "aborted", "closed-host", "parent-owned"] as const)(
    "preserves the binding when cold preparation is %s",
    async (condition) => {
      const sessionFile = path.join(tempDir, "preserved-cold.jsonl");
      const workspaceDir = path.join(tempDir, "workspace");
      const agentDir = path.join(tempDir, "agent");
      const params = { ...createParams(sessionFile, workspaceDir), agentDir };
      const closeHost = await bindProductionHarnessHostCapabilitiesForTest(params);
      const controller = new AbortController();
      const wire = await createLeasedLifecycleWireClient(agentDir, ({ method }) => {
        if (method === "config/read" || method === "configRequirements/read") {
          return readEmptyNativeConfig(method);
        }
        if (method !== "thread/read") {
          throw new Error(`Unexpected cold preparation request: ${method}`);
        }
        if (condition === "aborted") {
          controller.abort(new Error("preparation canceled"));
        } else if (condition === "closed-host") {
          closeHost();
        } else if (condition === "parent-owned") {
          return {
            thread: {
              ...threadStartResult("thread-preserved").thread,
              status: { type: "notLoaded" },
              canAcceptDirectInput: false,
            },
          };
        }
        throw new CodexAppServerRpcError(
          {
            code: -32_600,
            message: "thread not loaded: thread-preserved",
          },
          method,
        );
      });
      try {
        await writeCodexAppServerBinding(sessionFile, {
          threadId: "thread-preserved",
          clientId: wire.client.getInstanceId(),
          cwd: workspaceDir,
          modelProvider: "openai",
          ...(condition === "native-model" ? { preserveNativeModel: true } : {}),
        });
        const before = await readCodexAppServerBinding(sessionFile);
        await expect(
          startOrResumeThread({
            client: wire.client,
            params,
            userMcpServersEnabled: false,
            signal: controller.signal,
          }),
        ).rejects.toThrow();
        await expect(readCodexAppServerBinding(sessionFile)).resolves.toEqual(before);
        expect(
          new Set(wire.writes.map((message) => (JSON.parse(message) as RpcRequest).method)),
        ).toEqual(new Set(["config/read", "configRequirements/read", "thread/read"]));
      } finally {
        closeHost();
        releaseLeasedSharedCodexAppServerClient(wire.client);
        await wire.client.closeAndWait();
      }
    },
  );

  it("retires an ownership-lost resume client while preserving its binding and draining siblings", async () => {
    const { sessionFile, workspaceDir } = createPaths("ownership-lost");
    const agentDir = path.join(tempDir, "agent");
    const threadId = "thread-ownership-lost";
    const rolloutPath = path.join(agentDir, "codex-home", "sessions", `rollout-${threadId}.jsonl`);
    await fs.mkdir(path.dirname(rolloutPath), { recursive: true });
    await fs.writeFile(
      rolloutPath,
      `${JSON.stringify({ type: "session_meta", payload: { id: threadId, dynamic_tools: [] } })}\n`,
    );
    const response = threadStartResult(threadId, { cwd: workspaceDir });
    let releaseSibling: (() => void) | undefined;
    const wire = await createLeasedLifecycleWireClient(agentDir, (request) => {
      if (request.method === "config/read" || request.method === "configRequirements/read") {
        return readEmptyNativeConfig(request.method);
      }
      if (request.method === "thread/read") {
        return { thread: { ...response.thread, path: rolloutPath, status: { type: "notLoaded" } } };
      }
      if (request.method === "thread/unsubscribe") {
        return { status: "unsubscribed" };
      }
      if (request.method === "thread/resume") {
        releaseSibling = retainSharedCodexAppServerClientIfCurrent(wire.client);
        retireSharedCodexAppServerClientIfCurrent(wire.client);
        return response;
      }
      throw new Error(`unexpected method: ${request.method}`);
    });
    try {
      await writeCodexAppServerBinding(sessionFile, {
        threadId,
        clientId: wire.client.getInstanceId(),
        cwd: workspaceDir,
        model: response.model,
        modelProvider: "openai",
        dynamicToolsFingerprint: "[]",
        pendingResumeConfiguration: true,
      });
      const originalBinding = await readCodexAppServerBinding(sessionFile);
      await expect(wire.start(sessionFile, workspaceDir)).rejects.toMatchObject({
        name: "CodexThreadPolicyHandoffError",
        outcome: "not-written",
      });

      await expect(readCodexAppServerBinding(sessionFile)).resolves.toEqual(originalBinding);
      expect(wire.writes.map((message) => (JSON.parse(message) as RpcRequest).method)).toEqual([
        ...PREFLIGHT_METHODS,
        "thread/read",
        "thread/unsubscribe",
        "thread/resume",
      ]);
      expect(releaseSibling).toBeTypeOf("function");
      const retained = retainSharedCodexAppServerClientIfCurrent(wire.client);
      retained?.();
      expect(retained).toBeUndefined();
      expect(releaseLeasedSharedCodexAppServerClient(wire.client)).toBe(true);
      expect(wire.stdinDestroyed).toBe(false);
      await expect(
        wire.client.request("thread/read", { threadId, includeTurns: false }),
      ).resolves.toMatchObject({
        thread: { id: threadId },
      });
      releaseSibling?.();
      expect(wire.stdinDestroyed).toBe(true);
    } finally {
      releaseSibling?.();
      releaseLeasedSharedCodexAppServerClient(wire.client);
      wire.client.close();
    }
  });

  it("preserves the bound thread and shared client after an exact overload rejection", async () => {
    const { sessionFile, workspaceDir } = createPaths("overloaded");
    const agentDir = path.join(tempDir, "agent");
    const overload = new CodexAppServerRpcError(
      { code: -32_001, message: "queue full" },
      "thread/resume",
    );
    const wire = await createLeasedLifecycleWireClient(agentDir, (request) => {
      if (request.method === "config/read" || request.method === "configRequirements/read") {
        return readEmptyNativeConfig(request.method);
      }
      if (request.method === "thread/read") {
        return {
          thread: {
            ...threadStartResult("thread-overloaded").thread,
            status: { type: "notLoaded" },
          },
        };
      }
      if (request.method === "thread/resume") {
        throw overload;
      }
      throw new Error(`unexpected method: ${request.method}`);
    });
    try {
      await writeEmptyToolsBinding(sessionFile, workspaceDir, {
        threadId: "thread-overloaded",
        clientId: wire.client.getInstanceId(),
      });
      const originalBinding = await readCodexAppServerBinding(sessionFile);
      await expect(wire.start(sessionFile, workspaceDir)).rejects.toMatchObject({
        name: "CodexAppServerRpcError",
        code: -32_001,
        message: overload.message,
      });

      await expect(readCodexAppServerBinding(sessionFile)).resolves.toEqual(originalBinding);
      expect(
        new Set(wire.writes.map((message) => (JSON.parse(message) as RpcRequest).method)),
      ).toEqual(
        new Set(["config/read", "configRequirements/read", "thread/read", "thread/resume"]),
      );
      const retained = retainSharedCodexAppServerClientIfCurrent(wire.client);
      expect(retained).toBeTypeOf("function");
      retained?.();
      expect(wire.stdinDestroyed).toBe(false);
    } finally {
      releaseLeasedSharedCodexAppServerClient(wire.client);
      wire.client.close();
    }
  });

  it("keeps the bound local provider when stale fingerprints force a fresh thread", async () => {
    const { sessionFile, workspaceDir } = createPaths();
    await writeCodexAppServerBinding(sessionFile, {
      threadId: "thread-existing",
      cwd: workspaceDir,
      model: "local-model",
      modelProvider: "lmstudio",
      dynamicToolsFingerprint: "stale-fingerprint",
      dynamicToolsContainDeferred: false,
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
    });
    const params = createParams(sessionFile, workspaceDir);
    params.provider = "codex";
    params.modelId = "local-model-2";

    const request = createLifecycleRequest(async (method: string, _requestParams?: unknown) => {
      if (method === "thread/start") {
        const response = threadStartResult("thread-new");
        response.model = "local-model-2";
        response.modelProvider = "lmstudio";
        response.thread.modelProvider = "lmstudio";
        return response;
      }
      throw new Error(`unexpected method: ${method}`);
    });

    const binding = await startOrResumeThread({
      client: { request } as never,
      params,
      dynamicTools: [createNamedDynamicTool("web_search")],
    });

    const startParams = request.mock.calls.find(([method]) => method === "thread/start")?.[1] as
      | Record<string, unknown>
      | undefined;
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      ...PREFLIGHT_METHODS,
      "model/list",
      "thread/start",
    ]);
    expect(startParams?.model).toBe("local-model-2");
    expect(startParams?.modelProvider).toBe("lmstudio");
    expect(binding.threadId).toBe("thread-new");
    expect(binding.modelProvider).toBe("lmstudio");
  });

  it("keeps the bound local provider when the bound model id contains a slash", async () => {
    const { sessionFile, workspaceDir } = createPaths();
    await writeCodexAppServerBinding(sessionFile, {
      threadId: "thread-existing",
      cwd: workspaceDir,
      model: "openai/gpt-oss-20b",
      modelProvider: "lmstudio",
      dynamicToolsFingerprint: "[]",
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
    });
    const params = createParams(sessionFile, workspaceDir);
    params.provider = "codex";
    params.modelId = "openai/gpt-oss-20b";

    const respond = createLifecycleRequest(async (method: string, _requestParams?: unknown) => {
      if (method === "thread/resume") {
        const response = threadStartResult("thread-existing");
        response.model = "openai/gpt-oss-20b";
        response.modelProvider = "lmstudio";
        response.thread.modelProvider = "lmstudio";
        return response;
      }
      throw new Error(`unexpected method: ${method}`);
    });
    const fixture = await createAgentLifecycleHarness({
      respond,
      persistedThreads: ["thread-existing"],
    });
    const { client, request } = fixture;

    const binding = await startOrResumeThread({
      client,
      params,
    });

    const resumeParams = request.mock.calls.find(([method]) => method === "thread/resume")?.[1] as
      | Record<string, unknown>
      | undefined;
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      ...COLD_RESUME_METHODS,
      "thread/inject_items",
    ]);
    expect(resumeParams?.model).toBe("openai/gpt-oss-20b");
    expect(resumeParams?.modelProvider).toBe("lmstudio");
    expect(binding.threadId).toBe("thread-existing");
    expect(binding.modelProvider).toBe("lmstudio");
  });

  it("keeps the retained primary subscribed across a transient report-only turn", async () => {
    const { sessionFile, workspaceDir } = createPaths();
    const params = createParams(sessionFile, workspaceDir);

    let starts = 0;
    const request = createLifecycleRequest(async (method: string, requestParams?: unknown) => {
      if (method === "thread/start") {
        starts += 1;
        return threadStartResult(`thread-${starts}`);
      }
      if (method === "thread/resume") {
        return threadStartResult((requestParams as { threadId: string }).threadId);
      }
      if (method === "thread/unsubscribe") {
        return { status: "unsubscribed" };
      }
      throw new Error(`unexpected method: ${method}`);
    });
    const client = createUnobservedThreadClient("client-report-only", request) as never;
    ensureCodexAppServerClientRuntime(client, { agentDir: workspaceDir });

    const started = await startOrResumeThread({
      client,
      params,
    });
    await retainThread(client, started);
    params.delegationCapability = "report_only";
    const restrictedBinding = await startOrResumeThread({
      client,
      params,
    });
    const savedAfterRestriction = await readCodexAppServerBinding(sessionFile);
    params.delegationCapability = "full";
    const resumedBinding = await startOrResumeThread({
      client,
      params,
    });

    expect(restrictedBinding.threadId).toBe("thread-2");
    expect(restrictedBinding).not.toHaveProperty("liveThreadConfigFingerprint");
    expect(savedAfterRestriction?.threadId).toBe("thread-1");
    expect(resumedBinding.threadId).toBe("thread-1");
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      ...PREFLIGHT_METHODS,
      "thread/start",
      ...PREFLIGHT_METHODS,
      "thread/start",
      ...PREFLIGHT_METHODS,
    ]);
  });

  it("preserves the native-search binding when provider capability support is unknown", async () => {
    const { sessionFile } = createPaths();

    const fixture = await createSequentialLifecycleHarness((requestParams) =>
      threadStartResult((requestParams as { threadId: string }).threadId),
    );
    const { client, request } = fixture;

    await startOrResumeThread({
      client,
      nativeProviderWebSearchSupport: "supported",
      webSearchAllowed: true,
    });
    await fixture.endTurn("thread-1");
    const transientBinding = await startOrResumeThread({
      client,
      nativeProviderWebSearchSupport: "unknown",
      webSearchAllowed: true,
    });
    const savedAfterUnknownSupport = await readCodexAppServerBinding(sessionFile);
    await fixture.endTurn("thread-2");
    const resumedBinding = await startOrResumeThread({
      client,
      nativeProviderWebSearchSupport: "supported",
      webSearchAllowed: true,
    });

    expect(transientBinding.threadId).toBe("thread-2");
    expect(transientBinding).not.toHaveProperty("liveThreadConfigFingerprint");
    expect(savedAfterUnknownSupport?.threadId).toBe("thread-1");
    expect(resumedBinding.threadId).toBe("thread-1");
    expect(request.mock.calls.map(([method]) => method)).toEqual(
      twoStartsThenResumeMethods(PREFLIGHT_METHODS),
    );
    expect(request.mock.calls.find(([method]) => method === "thread/start")?.[1]).toMatchObject({
      config: { web_search: "cached" },
    });
    expect(
      request.mock.calls.filter(
        ([method]) => method === "thread/start" || method === "thread/resume",
      )[1]?.[1],
    ).toMatchObject({
      config: { web_search: "disabled" },
    });
  });

  it("starts a fresh Codex thread for hosted search restrictions on a legacy binding", async () => {
    const { sessionFile, workspaceDir } = createPaths();
    await writeRawCodexAppServerBinding(sessionFile, {
      threadId: "thread-legacy",
      cwd: workspaceDir,
      model: "gpt-5.5",
      modelProvider: "openai",
      dynamicToolsFingerprint: "[]",
    });
    const params = createParams(sessionFile, workspaceDir);
    params.disableTools = false;
    params.config = {
      tools: {
        web: {
          search: { openaiCodex: { allowedDomains: ["example.com"] } },
        },
      },
    };
    const request = createFixedThreadRequest("thread-fresh", ["thread/start"]);

    const binding = await startOrResumeThread({
      client: { request } as never,
      params,
    });

    expect(binding.threadId).toBe("thread-fresh");
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      ...PREFLIGHT_METHODS,
      "model/list",
      "thread/start",
    ]);
    expect(request.mock.calls.find(([method]) => method === "thread/start")?.[1]).toMatchObject({
      config: {
        web_search: "cached",
        "tools.web_search.allowed_domains": ["example.com"],
      },
    });
  });

  it("starts a fresh Codex thread when dynamic tools switch from deferred to direct", async () => {
    let starts = 0;
    const request = createLifecycleRequest(async (method: string) => {
      if (method === "thread/start") {
        starts += 1;
        return threadStartResult(`thread-${starts}`);
      }
      if (method === "thread/resume") {
        return threadStartResult("thread-existing");
      }
      throw new Error(`unexpected method: ${method}`);
    });

    await startOrResumeThread({
      client: { request } as never,
      dynamicTools: [createDeferredNamedDynamicTool("web_search")],
    });
    const binding = await startOrResumeThread({
      client: { request } as never,
      dynamicTools: [createNamedDynamicTool("web_search")],
    });

    expect(binding.threadId).toBe("thread-2");
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      ...PREFLIGHT_METHODS,
      "thread/start",
      ...PREFLIGHT_METHODS,
      "thread/start",
    ]);
  });

  function createSearchUpgrade(loading: "direct" | "searchable") {
    const tools = createOpenClawCodingTools({
      sessionKey: "agent:main:main",
      runId: "catalog-upgrade",
      config: { agents: { entries: { main: {} } } },
    }).filter((tool) => tool.name === "sessions_search" || tool.name === "sessions_history");
    const current = createCodexDynamicToolBridge({
      tools,
      signal: new AbortController().signal,
      loading,
    }).specs;
    const prior = structuredClone(current);
    const search = flattenCodexDynamicToolFunctions(prior).find(
      (spec) => spec.name === "sessions_search",
    );
    if (
      !search ||
      !isJsonObject(search.inputSchema) ||
      !isJsonObject(search.inputSchema.properties)
    ) {
      throw new Error("Missing search tool");
    }
    search.description =
      "Search visible past sessions for matching user and assistant text. Follow up with sessions_history using a returned sessionKey, sessionId, and messageId for neighboring context. For memory session hits, search distinctive snippet text (sessionKey = transcript ID when known), then use sessions_history if available with the returned sessionKey, messageId and sessionId. Without history, hits are snippets only. Search line numbers are not history offsets; never read raw transcript files.";
    expect(search.inputSchema.properties).toHaveProperty("recoverCurrent");
    delete search.inputSchema.properties.recoverCurrent;
    return { current, prior, tools };
  }

  it.each([
    ["direct", "protected"],
    ["searchable", "protected"],
    ["direct", "supervision"],
    ["searchable", "supervision"],
    ["direct", "restarted"],
    ["searchable", "restarted"],
  ] as const)(
    "executes only ordinary search on a %s %s thread after upgrade",
    async (loading, mode) => {
      const { current, prior, tools } = createSearchUpgrade(loading);
      const registeredSpecs = parseCodexNativeToolCatalog(
        { id: "thread", dynamic_tools: prior },
        "thread",
        codexDynamicToolsFingerprint(prior),
      );
      const execute = vi.fn(async () => ({ content: [], details: {} }));
      const originalSearch = tools.find((entry) => entry.name === "sessions_search");
      if (!originalSearch || !tools.some((entry) => entry.name === "sessions_history")) {
        throw new Error("Missing search or history tool");
      }
      const { name, label, description, parameters } = originalSearch;
      const tool = { name, label, description, parameters, execute };
      const options = {
        tools: tools.map((entry) => (entry.name === "sessions_search" ? tool : entry)),
        ...(mode === "restarted"
          ? {
              registeredTools: tools,
              resolveBoundCatalog: createBoundSearchResolver(codexDynamicToolsFingerprint(prior)),
            }
          : { registeredSpecs, requireExactRegisteredDefinitions: mode === "protected" }),
        loading,
        signal: new AbortController().signal,
      };
      const bridge = createCodexDynamicToolBridge(options);
      const call = {
        threadId: "thread",
        turnId: "turn",
        callId: "ordinary",
        tool: tool.name,
        arguments: { query: "color" },
        ...(loading === "searchable" ? { namespace: "openclaw" } : {}),
      };
      await expect(bridge.handleToolCall(call)).resolves.toMatchObject({ success: true });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(bridge.availableSpecs).toEqual(prior);
      expect(bridge.specs).toEqual(prior);
      const denied = await bridge.handleToolCall({
        ...call,
        callId: "recovery",
        arguments: { ...call.arguments, recoverCurrent: true },
      });
      expect(denied.success).toBe(false);
      expect(JSON.stringify(denied.contentItems)).toContain("recoverCurrent is unavailable");
      expect(execute).toHaveBeenCalledTimes(1);
      if (mode === "supervision") {
        expect(bridge.freshCatalog).toBeUndefined();
        tool.description += " Changed definition.";
        const changed = createCodexDynamicToolBridge(options);
        await expect(
          changed.handleToolCall({ ...call, callId: "drift-ordinary" }),
        ).resolves.toMatchObject({ success: true });
        const driftDenied = await changed.handleToolCall({
          ...call,
          callId: "drift-recovery",
          arguments: { ...call.arguments, recoverCurrent: true },
        });
        expect(driftDenied.success).toBe(false);
        expect(JSON.stringify(driftDenied.contentItems)).toContain("recoverCurrent is unavailable");
        expect(execute).toHaveBeenCalledTimes(2);
        const policyBridge = createCodexDynamicToolBridge({
          ...options,
          hookContext: {
            config: {
              tools: { gatewayPolicy: { allow: ["sessions_search", "sessions_history"] } },
            },
          },
        });
        const policySearch = flattenCodexDynamicToolFunctions(policyBridge.availableSpecs).find(
          (spec) => spec.name === "sessions_search",
        );
        expect(policySearch?.inputSchema).not.toHaveProperty("properties.recoverCurrent");
        await expect(
          policyBridge.handleToolCall({ ...call, callId: "policy-ordinary" }),
        ).resolves.toMatchObject({ success: true });
        const policyDenied = await policyBridge.handleToolCall({
          ...call,
          callId: "policy-recovery",
          arguments: { ...call.arguments, recoverCurrent: true },
        });
        expect(policyDenied.success).toBe(false);
        expect(JSON.stringify(policyDenied.contentItems)).toContain(
          "recoverCurrent is unavailable",
        );
        const currentCatalog = createCodexDynamicToolBridge({
          ...options,
          registeredSpecs: current,
          hookContext: {
            config: {
              tools: { gatewayPolicy: { allow: ["sessions_search", "sessions_history"] } },
            },
          },
        });
        expect(
          flattenCodexDynamicToolFunctions(currentCatalog.availableSpecs).find(
            (spec) => spec.name === "sessions_search",
          )?.inputSchema,
        ).toHaveProperty("properties.recoverCurrent");
        await expect(
          currentCatalog.handleToolCall({
            ...call,
            callId: "drift-current",
            arguments: { ...call.arguments, recoverCurrent: true },
          }),
        ).resolves.toMatchObject({ success: true });
        return;
      }
      if (mode === "restarted") {
        const currentReview = createCodexDynamicToolBridge({
          ...options,
          resolveBoundCatalog: createBoundSearchResolver(codexDynamicToolsFingerprint(current)),
        });
        expect(currentReview.specs).toEqual(current);
        await expect(
          currentReview.handleToolCall({
            ...call,
            callId: "upgraded",
            arguments: { ...call.arguments, recoverCurrent: true },
          }),
        ).resolves.toMatchObject({ success: true });
        return;
      }
      expect(bridge.freshCatalog?.specs).toEqual(current);
      bridge.freshCatalog?.activate();
      expect(bridge.availableSpecs).toEqual(current);
      expect(bridge.specs).toEqual(current);
      await expect(
        bridge.handleToolCall({
          ...call,
          threadId: "replacement",
          callId: "fresh",
          arguments: { ...call.arguments, recoverCurrent: true },
        }),
      ).resolves.toMatchObject({ success: true });
      expect(execute).toHaveBeenCalledTimes(2);
      tool.description += " Changed definition.";
      const changed = createCodexDynamicToolBridge(options);
      expect(changed.freshCatalog).toBeUndefined();
      await expect(changed.handleToolCall({ ...call, callId: "changed" })).resolves.toMatchObject({
        success: false,
        executionStarted: false,
      });
      expect(execute).toHaveBeenCalledTimes(2);
      expect(
        flattenCodexDynamicToolFunctions(current).find((spec) => spec.name === "sessions_search")
          ?.inputSchema,
      ).toHaveProperty("properties.recoverCurrent");
    },
  );

  it("accepts only the complete reviewed search catalog for a legacy fingerprint", () => {
    const { prior, current } = createSearchUpgrade("direct");
    const resolve = createBoundSearchResolver(codexLegacyDynamicToolsFingerprint(prior));
    expect(resolve?.(current)).toEqual(prior);
    const changed = [...current, createNamedDynamicTool("message")];
    expect(resolve?.(changed)).toBe(changed);
    const altered = structuredClone(current);
    const search = flattenCodexDynamicToolFunctions(altered).find(
      (spec) => spec.name === "sessions_search",
    );
    if (
      !search ||
      !isJsonObject(search.inputSchema) ||
      !isJsonObject(search.inputSchema.properties)
    ) {
      throw new Error("Missing search tool");
    }
    search.inputSchema.properties.recoverCurrent = { type: "boolean", default: true };
    expect(resolve?.(altered)).toBe(altered);
  });

  it.each(["catalog drift", "resume failure", "direct", "searchable"] as const)(
    "preserves the reviewed thread on acknowledgment and ordinary continuation after %s",
    async (change) => {
      const { sessionFile, workspaceDir } = createPaths();
      const params = createParams(sessionFile, workspaceDir);
      let rejectResume = change === "resume failure";
      const { client, request, endTurn } = await createSequentialLifecycleHarness(() => {
        if (rejectResume) {
          throw new CodexAppServerRpcError(
            { code: -32603, message: "Synthetic resume failure" },
            "thread/resume",
          );
        }
        return threadStartResult("thread-1");
      });
      const upgrade =
        change === "direct" || change === "searchable" ? createSearchUpgrade(change) : undefined;
      const dynamicTools = upgrade?.prior ?? [createNamedDynamicTool("message")];
      await startOrResumeThread({ client, params, dynamicTools });
      await endTurn("thread-1");
      const reviewedBinding = await readCodexAppServerBinding(sessionFile);
      type Acknowledgment = NonNullable<
        AgentHarnessAttemptParamsV2["providerReviewAcknowledgment"]
      >;
      const methods: Pick<Acknowledgment, "read" | "assertRuntime" | "acceptNativeTurn"> = {
        read: () => ({
          phase: "pending",
          review: {
            id: "review-1",
            sessionId: params.sessionId,
            runId: "failed-run",
            provider: params.provider,
            model: params.modelId,
            runtimeId: "codex",
            api: params.model.api,
            nativeThreadId: "thread-1",
            nativeTurnId: "failed-turn",
            review: {
              explanation: "Review the intended operation.",
              continuation: { message: "Continue the reviewed operation." },
            },
          },
        }),
        assertRuntime: vi.fn(),
        acceptNativeTurn: vi.fn(),
      };
      params.providerReviewAcknowledgment = Object.freeze(methods) as Acknowledgment;
      request.mockClear();
      if (upgrade) {
        const reviewed = createCodexDynamicToolBridge({
          tools: upgrade.tools,
          registeredTools: upgrade.tools,
          loading: change === "direct" ? "direct" : "searchable",
          signal: new AbortController().signal,
          resolveBoundCatalog: createBoundSearchResolver(reviewedBinding?.dynamicToolsFingerprint),
        });
        const updated = reviewed.specs;
        await expect(
          startOrResumeThread({
            client,
            params,
            dynamicTools: [...updated, createNamedDynamicTool("web_search")],
          }),
        ).rejects.toThrow("restore its original tools");
        const resumed = await startOrResumeThread({ client, params, dynamicTools: updated });
        expect(resumed.threadId).toBe("thread-1");
        expect(resumed.lifecycle.action).toBe("resumed");
        expect(request.mock.calls.map(([method]) => method)).not.toContain("thread/start");
        expect((await readCodexAppServerBinding(sessionFile))?.dynamicToolsFingerprint).toBe(
          reviewedBinding?.dynamicToolsFingerprint,
        );
        await endTurn("thread-1");
        delete params.providerReviewAcknowledgment;
        const connection = await prepareCodexAttemptConnection({
          params,
          options: {
            bindingStore: testCodexAppServerBindingStore,
            clientFactory: async () => client,
            nativeHookRelay: { enabled: false },
          },
        });
        const execute = vi.fn(async () => ({ content: [], details: {} }));
        const build = vi.spyOn(dynamicToolBuild, "buildDynamicTools").mockResolvedValue(
          upgrade.tools.map((tool) => {
            const { name, label, description, parameters } = tool;
            return name === "sessions_search"
              ? { name, label, description, parameters, execute }
              : tool;
          }),
        );
        try {
          const runtime = await prepareCodexAttemptRuntime(connection);
          using _ = { [Symbol.dispose]: runtime.nativeExecutionPolicy.release };
          connection.pluginConfig.codexDynamicToolsLoading =
            change === "direct" ? "direct" : "searchable";
          const tools = await prepareCodexAttemptTools(runtime);
          try {
            const start = () =>
              startOrResumeThread({
                client,
                params,
                dynamicTools: tools.toolBridge.specs,
                freshCatalog: tools.toolBridge.freshCatalog,
              });
            const recover = (threadId: string) =>
              tools.toolBridge.handleToolCall({
                threadId,
                turnId: "turn",
                callId: threadId,
                tool: "sessions_search",
                arguments: { query: "color", recoverCurrent: true },
                ...(change === "searchable" ? { namespace: "openclaw" } : {}),
              });
            const next = await start();
            expect(next.threadId).toBe("thread-1");
            expect(next.lifecycle.action).toBe("resumed");
            expect(tools.toolBridge.specs).toEqual(upgrade.prior);
            expect(tools.toolBridge.availableSpecs).toEqual(upgrade.prior);
            expect((await readCodexAppServerBinding(sessionFile))?.dynamicToolsFingerprint).toBe(
              reviewedBinding?.dynamicToolsFingerprint,
            );
            await expect(recover(next.threadId)).resolves.toMatchObject({ success: false });
            expect(execute).not.toHaveBeenCalled();
            await endTurn("thread-1");
            rejectResume = true;
            request.mockClear();
            const replacement = await start();
            expect(replacement.threadId).toBe("thread-2");
            expect(
              request.mock.calls.find(([method]) => method === "thread/start")?.[1],
            ).toMatchObject({ dynamicTools: upgrade.current });
            expect((await readCodexAppServerBinding(sessionFile))?.dynamicToolsFingerprint).toBe(
              codexDynamicToolsFingerprint(upgrade.current),
            );
            expect(tools.toolBridge.specs).toEqual(upgrade.current);
            expect(tools.toolBridge.availableSpecs).toEqual(upgrade.current);
            await expect(recover(replacement.threadId)).resolves.toMatchObject({ success: true });
            expect(execute).toHaveBeenCalledTimes(1);
          } finally {
            await tools.disposeTools("completed");
          }
        } finally {
          build.mockRestore();
          connection.releaseBindingAuthority();
          connection.cancellation.dispose();
          connection.releaseModelExecution();
        }
        return;
      }

      await expect(
        startOrResumeThread({
          client,
          params,
          dynamicTools:
            change === "catalog drift"
              ? [...dynamicTools, createNamedDynamicTool("web_search")]
              : dynamicTools,
        }),
      ).rejects.toThrow("restore its original tools and runtime configuration");
      expect(request.mock.calls.map(([method]) => method)).not.toContain("thread/start");
      expect(await readCodexAppServerBinding(sessionFile)).toEqual(reviewedBinding);
      expect(methods.acceptNativeTurn).not.toHaveBeenCalled();

      rejectResume = false;
      const retried = await startOrResumeThread({ client, params, dynamicTools });
      expect(retried.threadId).toBe("thread-1");
      expect(retried.lifecycle.action).toBe("resumed");
    },
  );

  it("starts a fresh Codex thread when context-engine sidecar metadata is no longer active", async () => {
    const { sessionFile, workspaceDir } = createPaths();
    await writeEmptyToolsBinding(sessionFile, workspaceDir, {
      contextEngine: {
        schemaVersion: 1,
        engineId: "lossless-claw",
        policyFingerprint:
          '{"schemaVersion":1,"engineId":"lossless-claw","ownsCompaction":true,"contextTokenBudget":400000,"projectionMaxChars":1000000}',
      },
    });

    const request = createFixedThreadRequest("thread-fresh", ["thread/start"]);

    const binding = await startOrResumeThread({
      client: { request } as never,
    });

    expect(binding.threadId).toBe("thread-fresh");
    expect(binding.lifecycle).toEqual({
      action: "started",
      rotatedContextEngineBinding: true,
    });
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      ...PREFLIGHT_METHODS,
      "thread/start",
    ]);
    const savedBinding = await readCodexAppServerBinding(sessionFile);
    expect(savedBinding?.contextEngine).toBeUndefined();
  });

  it("keeps the previous dynamic tool fingerprint for transient no-tool maintenance turns", async () => {
    const { sessionFile } = createPaths();

    const fixture = await createSequentialLifecycleHarness(() => threadStartResult("thread-1"));
    const { client, request } = fixture;

    await startOrResumeThread({
      client,
      dynamicTools: [createDeferredNamedDynamicTool("message")],
    });
    const fingerprint = (await readCodexAppServerBinding(sessionFile))?.dynamicToolsFingerprint;
    await fixture.endTurn("thread-1");
    await startOrResumeThread({
      client,
    });
    await fixture.endTurn("thread-2");
    await startOrResumeThread({
      client,
      dynamicTools: [createDeferredNamedDynamicTool("message")],
    });

    const binding = await readCodexAppServerBinding(sessionFile);
    expect(binding?.dynamicToolsFingerprint).toBe(fingerprint);
    expect(binding?.dynamicToolsContainDeferred).toBe(true);
    expect(binding?.threadId).toBe("thread-1");
    expect(request.mock.calls.map(([method]) => method)).toEqual(
      twoStartsThenResumeMethods(PREFLIGHT_METHODS),
    );
  });

  it("keeps the native binding isolated from a restricted replacement-tool turn", async () => {
    const { sessionFile, workspaceDir } = createPaths();
    const pluginAppPolicyContext = createPluginAppPolicyContext();
    await writeCodexAppServerBinding(sessionFile, {
      threadId: "thread-existing",
      cwd: workspaceDir,
      model: "gpt-5.4-codex",
      modelProvider: "openai",
      pluginAppsFingerprint: "plugin-apps-config-1",
      pluginAppsInputFingerprint: "plugin-apps-input-1",
      pluginAppPolicyContext,
    });

    const { client, request, endTurn } = await createBoundThreadHarness("thread-transient");
    const buildDenyAllPluginThreadConfig = vi.fn(async () => ({
      enabled: true,
      configPatch: {
        apps: {
          _default: {
            enabled: false,
            destructive_enabled: false,
            open_world_enabled: false,
          },
        },
      },
      fingerprint: "plugin-apps-deny-all",
      inputFingerprint: "plugin-apps-input-deny-all",
      policyContext: { fingerprint: "plugin-policy-deny-all", apps: {}, pluginAppIds: {} },
      diagnostics: [],
    }));
    const buildEnabledPluginThreadConfig = vi.fn(async () => ({
      enabled: true,
      configPatch: createPluginAppConfigPatch(),
      fingerprint: "plugin-apps-config-1",
      inputFingerprint: "plugin-apps-input-1",
      policyContext: pluginAppPolicyContext,
      diagnostics: [],
    }));

    await startOrResumeThread({
      client,
      params: {
        ...createParams(sessionFile, workspaceDir),
        pluginHarnessToolPolicyScope: "turn",
      },
      dynamicTools: [createNamedDynamicTool("read"), createNamedDynamicTool("apply_patch")],
      nativeCodeModeEnabled: false,
      pluginThreadConfig: {
        enabled: true,
        inputFingerprint: "plugin-apps-input-deny-all",
        enabledPluginConfigKeys: [],
        build: buildDenyAllPluginThreadConfig,
      },
    });
    const savedAfterDeny = await readCodexAppServerBinding(sessionFile);

    expect(savedAfterDeny?.threadId).toBe("thread-existing");
    expect(savedAfterDeny?.pluginAppsFingerprint).toBe("plugin-apps-config-1");
    expect(savedAfterDeny?.pluginAppsInputFingerprint).toBe("plugin-apps-input-1");

    await endTurn("thread-transient");
    await startOrResumeThread({
      client,
      pluginThreadConfig: {
        enabled: true,
        inputFingerprint: "plugin-apps-input-1",
        enabledPluginConfigKeys: ["google-calendar"],
        build: buildEnabledPluginThreadConfig,
      },
    });

    expect(buildDenyAllPluginThreadConfig).toHaveBeenCalledTimes(1);
    const requestCalls = request.mock.calls;
    expect(requestCalls.map(([method]) => method)).toEqual([
      "config/read",
      "thread/start",
      "thread/unsubscribe",
      ...PREFLIGHT_METHODS,
      "thread/read",
      "thread/resume",
      "thread/inject_items",
    ]);
    expect(requestCalls.find(([method]) => method === "thread/start")?.[1]).toMatchObject({
      dynamicTools: [
        expect.objectContaining({ name: "read" }),
        expect.objectContaining({ name: "apply_patch" }),
      ],
      environments: [],
    });
    expect(
      (requestCalls.find(([method]) => method === "thread/start")?.[1] as { config?: unknown })
        ?.config,
    ).toMatchObject({
      apps: {
        _default: {
          enabled: false,
          destructive_enabled: false,
          open_world_enabled: false,
        },
      },
    });
    const savedAfterAllowed = await readCodexAppServerBinding(sessionFile);
    expect(savedAfterAllowed?.threadId).toBe("thread-existing");
    expect(savedAfterAllowed?.pluginAppsFingerprint).toBe("plugin-apps-config-1");
    expect(savedAfterAllowed?.pluginAppsInputFingerprint).toBe("plugin-apps-input-1");
    expect(savedAfterAllowed?.pluginAppPolicyContext).toEqual(pluginAppPolicyContext);
  });

  it("preserves the binding when the app-server closes during thread resume", async () => {
    const { sessionFile, workspaceDir } = createPaths();
    await writeEmptyToolsBinding(sessionFile, workspaceDir);

    const respond = createLifecycleRequest(async (method: string) => {
      if (method === "thread/resume") {
        fixture.client.close();
        return await new Promise(() => {});
      }
      throw new Error(`unexpected method: ${method}`);
    });
    const fixture = await createAgentLifecycleHarness({
      respond,
      persistedThreads: ["thread-existing"],
    });
    const { client, request } = fixture;

    await expect(
      startOrResumeThread({
        client,
        params: createParams(sessionFile, workspaceDir),
      }),
    ).rejects.toThrow("codex app-server client is closed");

    expect(request.mock.calls.map(([method]) => method)).toEqual([
      ...PREFLIGHT_METHODS,
      "thread/read",
      "thread/resume",
    ]);
    const binding = await readCodexAppServerBinding(sessionFile);
    expect(binding?.threadId).toBe("thread-existing");
  });

  it("starts a new thread when the network proxy config is not active on the binding", async () => {
    const { sessionFile, workspaceDir } = createPaths();
    await writeEmptyToolsBinding(sessionFile, workspaceDir);
    const appServer = createNetworkProxyThreadLifecycleAppServerOptions();
    const request = createFixedThreadRequest("thread-network-proxy", ["thread/start"]);

    await startOrResumeThread({
      client: { request } as never,
      params: createParams(sessionFile, workspaceDir),
      appServer,
    });

    const requestCalls = request.mock.calls as unknown as Array<[string, { config?: unknown }]>;
    expect(requestCalls.map(([method]) => method)).toEqual([...PREFLIGHT_METHODS, "thread/start"]);
    expect(requestCalls.find(([method]) => method === "thread/start")?.[1]).not.toHaveProperty(
      "sandbox",
    );
    expect(requestCalls.find(([method]) => method === "thread/start")?.[1].config).toMatchObject(
      appServer.networkProxy.configPatch,
    );
    const binding = await readCodexAppServerBinding(sessionFile);
    expect(binding?.threadId).toBe("thread-network-proxy");
    expect(binding?.networkProxyProfileName).toBe("openclaw-network");
    expect(binding?.networkProxyConfigFingerprint).toBe(appServer.networkProxy.configFingerprint);
  });

  it("replays compatible plugin app bindings on thread resume", async () => {
    const { workspaceDir } = createPaths();

    const appServer = {
      ...createThreadLifecycleAppServerOptions(),
      approvalsReviewer: "auto_review" as const,
    };
    const respond = vi.fn(async (method: string) => {
      if (method === "configRequirements/read") {
        return { requirements: null };
      }
      if (method === "config/read") {
        return { config: {}, origins: {} };
      }
      if (method === "thread/start" || method === "thread/resume") {
        return threadStartResult("thread-plugins");
      }
      throw new Error(`unexpected method: ${method}`);
    });
    const fixture = await createAgentLifecycleHarness({ respond });
    const { client, request } = fixture;
    const basePolicyContext = createPluginAppPolicyContext();
    const pluginAppPolicyContext = {
      ...basePolicyContext,
      apps: {
        ...basePolicyContext.apps,
        "google-calendar-app": {
          ...basePolicyContext.apps["google-calendar-app"],
          destructiveApprovalMode: "ask" as const,
        },
      },
    };
    const askApprovalConfigPatch = createPluginAppConfigPatch({ approvalsReviewer: "user" });
    const buildPluginThreadConfig = vi.fn(async () => ({
      enabled: true,
      configPatch: askApprovalConfigPatch,
      fingerprint: "plugin-apps-config-1",
      inputFingerprint: "plugin-apps-input-1",
      policyContext: pluginAppPolicyContext,
      diagnostics: [],
    }));

    await startOrResumeThread({
      client,
      appServer,
      config: { "features.hooks": true },
      pluginThreadConfig: {
        enabled: true,
        inputFingerprint: "plugin-apps-input-1",
        build: buildPluginThreadConfig,
      },
    });
    await fixture.endTurn("thread-plugins");
    const binding = await startOrResumeThread({
      client,
      appServer,
      config: { "features.hooks": true },
      pluginThreadConfig: {
        enabled: true,
        inputFingerprint: "plugin-apps-input-1",
        enabledPluginConfigKeys: ["google-calendar"],
        build: buildPluginThreadConfig,
      },
    });

    expect(binding.pluginAppPolicyContext).toEqual(pluginAppPolicyContext);
    const requestCalls = request.mock.calls as unknown as Array<
      [string, { approvalsReviewer?: string; config?: unknown }]
    >;
    expect(requestCalls.map(([method]) => method)).toEqual(START_THEN_RESUME_METHODS);
    expect(request).toHaveBeenCalledWith(
      "config/read",
      { cwd: path.resolve(workspaceDir), includeLayers: true },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    const threadRequests = requestCalls.filter(
      ([method]) => method === "thread/start" || method === "thread/resume",
    );
    expect(threadRequests.map(([, requestParams]) => requestParams.approvalsReviewer)).toEqual([
      "auto_review",
      "auto_review",
    ]);
    expect(threadRequests[0]?.[1].config).toEqual({
      "features.hooks": true,
      ...DEFAULT_CODEX_RUNTIME_THREAD_CONFIG,
      include_collaboration_mode_instructions: false,
      ...askApprovalConfigPatch,
    });
    expect(threadRequests[1]?.[1].config).toEqual({
      "features.hooks": true,
      ...DEFAULT_CODEX_RUNTIME_THREAD_CONFIG,
      include_collaboration_mode_instructions: false,
      ...askApprovalConfigPatch,
    });
  });

  it("resumes with complete current plugin policy when app inventory recovers for an empty binding", async () => {
    const { sessionFile, workspaceDir } = createPaths();
    const configPatch = createPluginAppConfigPatch();
    const policyContext = createPluginAppPolicyContext();
    await writeEmptyToolsBinding(sessionFile, workspaceDir, {
      pluginAppsFingerprint: "plugin-apps-empty",
      pluginAppsInputFingerprint: "plugin-apps-input-1",
      pluginAppPolicyContext: { fingerprint: "plugin-policy-empty", apps: {}, pluginAppIds: {} },
    });

    const { client, request } = await createBoundThreadHarness("thread-recovered");
    const buildPluginThreadConfig = vi.fn(async () => ({
      enabled: true,
      configPatch,
      fingerprint: "plugin-apps-config-1",
      inputFingerprint: "plugin-apps-input-1",
      policyContext,
      diagnostics: [],
    }));

    await startOrResumeThread({
      client,
      pluginThreadConfig: {
        enabled: true,
        inputFingerprint: "plugin-apps-input-1",
        enabledPluginConfigKeys: [],
        build: buildPluginThreadConfig,
      },
    });

    expect(request.mock.calls.map(([method]) => method)).toEqual([
      ...COLD_RESUME_METHODS,
      "thread/inject_items",
    ]);
    expect(request.mock.calls.find(([method]) => method === "thread/resume")?.[1]).toEqual(
      expect.objectContaining({
        config: {
          ...DEFAULT_CODEX_RUNTIME_THREAD_CONFIG,
          include_collaboration_mode_instructions: false,
          ...configPatch,
        },
      }),
    );
    expect(await readCodexAppServerBinding(sessionFile)).toMatchObject({
      threadId: "thread-existing",
      pluginAppsFingerprint: "plugin-apps-config-1",
      pluginAppPolicyContext: policyContext,
    });
  });

  it("starts a new configured thread for legacy bindings missing plugin app metadata", async () => {
    const { sessionFile, workspaceDir } = createPaths();
    await writeEmptyToolsBinding(sessionFile, workspaceDir);

    const request = createFixedThreadRequest("thread-plugins", ["thread/start"]);
    const pluginAppPolicyContext = createPluginAppPolicyContext();

    await startOrResumeThread({
      client: { request } as never,
      pluginThreadConfig: {
        enabled: true,
        inputFingerprint: "plugin-apps-input-1",
        build: async () => ({
          enabled: true,
          configPatch: createPluginAppConfigPatch(),
          fingerprint: "plugin-apps-config-1",
          inputFingerprint: "plugin-apps-input-1",
          policyContext: pluginAppPolicyContext,
          diagnostics: [],
        }),
      },
    });

    const requestCalls = request.mock.calls as unknown as Array<[string, { config?: unknown }]>;
    expect(requestCalls.map(([method]) => method)).toEqual([...PREFLIGHT_METHODS, "thread/start"]);
    expect(requestCalls.find(([method]) => method === "thread/start")?.[1].config).toEqual({
      ...createPluginAppConfigPatch(),
      ...DEFAULT_CODEX_RUNTIME_THREAD_CONFIG,
      include_collaboration_mode_instructions: false,
    });
    const binding = await readCodexAppServerBinding(sessionFile);
    expect(binding?.threadId).toBe("thread-plugins");
    expect(binding?.pluginAppsFingerprint).toBe("plugin-apps-config-1");
    expect(binding?.pluginAppPolicyContext).toEqual(pluginAppPolicyContext);
  });

  it.each([
    { name: "confirmed identity", model: "gpt-5.4-codex", provider: "openai", status: "resolved" },
    { name: "missing provider", model: "gpt-5.4-codex", provider: undefined, status: "rejected" },
    { name: "null provider", model: "gpt-5.4-codex", provider: null, status: "rejected" },
    { name: "changed model", model: "gpt-5.5", provider: "openai", status: "native-deferred" },
  ])("preserves the bound auth profile on resume with $name", async (response) => {
    const { sessionFile, workspaceDir } = createPaths();
    await writeCodexAppServerBinding(sessionFile, {
      threadId: "thread-existing",
      cwd: workspaceDir,
      model: "gpt-5.4-codex",
      modelProvider: "openai",
      authProfileId: "openai:bound",
    });
    const params = createParams(sessionFile, workspaceDir);
    delete params.authProfileId;
    params.agentDir = path.join(tempDir, "agent");
    params.authProfileStore = {
      version: 1,
      profiles: {
        "openai:bound": {
          type: "oauth",
          provider: "openai",
          access: "scoped-access",
          refresh: "scoped-refresh",
          expires: Date.now() + 60_000,
        },
      },
    };

    const fixture = await createLeasedCodexLifecycleHarness({
      agentDir: params.agentDir,
      persistedThreads: ["thread-existing"],
      respond: createLifecycleRequest(async (method) => {
        if (method === "thread/resume") {
          return {
            ...threadStartResult("thread-existing"),
            model: response.model,
            modelProvider: response.provider,
          };
        }
        throw new Error(`unexpected method: ${method}`);
      }),
    });
    const resume = startOrResumeThread({
      client: fixture.client,
      params,
      appServer: { ...createAppServerOptions(), connectionClass: "local-loopback" },
    });

    if (response.status === "rejected") {
      // A saved provider cannot supply the required identity of a malformed resume reply.
      await expect(resume).rejects.toMatchObject({
        name: "CodexAppServerUnsafeSubscriptionError",
        message: expect.stringContaining("Invalid Codex app-server thread/resume response"),
      });
      const stored = await readCodexAppServerBinding(sessionFile);
      expect(stored).toMatchObject({
        threadId: "thread-existing",
        model: "gpt-5.4-codex",
        authProfileId: "openai:bound",
      });
      expect(stored).not.toHaveProperty("admittedModelIdentity");
      return;
    }
    const binding = await resume;
    expect(binding.authProfileId).toBe("openai:bound");
    expect(binding.modelProvider).toBeUndefined();
    const profile = prepareCodexThreadPrompt(params, {
      provider: "openai",
      modelId: "gpt-5.4-codex",
    }).modelProfile;
    expect(buildCodexThreadModelReport(binding, profile)).toMatchObject({
      provider: response.provider,
      model: response.model,
      modelProfile: { status: response.status },
    });
    const persisted = await readCodexAppServerBinding(sessionFile);
    expect(persisted?.authProfileId).toBe("openai:bound");
    expect(persisted?.modelProvider).toBeUndefined();
    expect(persisted).not.toHaveProperty("admittedModelIdentity");
  });
});
