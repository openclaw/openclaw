import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { createInfoWarnErrorDebugLogger as createTestLog } from "../../test/helpers/mock-logger.js";
import { createAgentRunRestartAbortError } from "../agents/run-termination.js";
import type { AgentWaitResult } from "../agents/run-wait.types.js";
import { createTerminalTool } from "../agents/tools/terminal-tool.js";
import { withReplyDispatcher } from "../auto-reply/dispatch-dispatcher.js";
import { createReplyDispatcher } from "../auto-reply/reply/reply-dispatcher.js";
import { buildTestCtx } from "../auto-reply/reply/test-ctx.js";
import {
  getOwnedSessionTranscriptWriterFence,
  withOwnedSessionTranscriptWrites,
} from "../config/sessions/transcript-write-context.js";
import {
  getGatewaySuspendStatus,
  prepareGatewaySuspend,
  resumeGatewaySuspend,
} from "../infra/gateway-suspend-coordinator.js";
import {
  getGlobalPluginRegistry,
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import {
  LegacyPluginSdkResourceHost,
  bindLegacyPluginSdkResourceHost,
  getLegacyPluginSdkResourceHost,
} from "../plugins/legacy-sdk-resource-host.js";
import { createPluginRecord } from "../plugins/loader-records.js";
import type { PluginDiagnostic } from "../plugins/manifest-types.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { PluginRegistryInspectionResources } from "../plugins/registry-inspection-resources.js";
import type { PluginRegistry } from "../plugins/registry.js";
import { setActiveDegradedPlugins } from "../plugins/runtime-degraded-state.js";
import type { PluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.test-fixtures.js";
import { getPluginRuntimeLoadContext } from "../plugins/runtime/load-context.js";
import type { PluginRuntime } from "../plugins/runtime/types.js";
import {
  GatewayDrainingError,
  getActiveGatewayRootWorkCount,
  getActiveGatewayRootWorkHolders,
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
  runWithGatewayIndependentRootWorkAdmission,
} from "../process/gateway-work-admission.js";
import { trackAsyncWork } from "../shared/async-work-scope.js";
import { withEnvAsync } from "../test-utils/env.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import { createInternalAgentTurnFacade } from "./agent-turn/internal-facade.js";
import type { GatewayRequestContext, GatewayRequestOptions } from "./server-methods/types.js";
import { createSyntheticPluginRuntimeClient } from "./server-plugin-runtime-client.js";
import { createParentTranscriptWriteContext } from "./server-plugin-transcript.test-support.js";

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-plugin-restart-owner-");

const loadOpenClawPlugins = vi.hoisted(() => vi.fn());
const loadPluginLookUpTable = vi.hoisted(() =>
  vi.fn(() => ({
    startup: {
      pluginIds: ["discord", "telegram"],
    },
  })),
);
const applyPluginAutoEnable = vi.hoisted(() =>
  vi.fn(({ config }) => ({ config, changes: [], autoEnabledReasons: {} })),
);
const normalizeProviderModelIdWithRuntime = vi.hoisted(() => vi.fn(() => undefined));
const pluginRuntimeLoaderLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
type HandleGatewayRequestOptions = GatewayRequestOptions & {
  extraHandlers?: Record<string, unknown>;
};
const handleGatewayRequest = vi.hoisted(() =>
  vi.fn(async (_opts: HandleGatewayRequestOptions) => {}),
);
const dispatchReplyFromConfig = vi.hoisted(() =>
  vi.fn(async () => ({ counts: {}, queuedFinal: false })),
);

vi.mock("../plugins/loader.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/loader.js")>()),
  loadOpenClawPluginsAsync: loadOpenClawPlugins,
}));

vi.mock("../plugins/runtime/load-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/runtime/load-context.js")>()),
  pluginRuntimeLoaderLogger,
}));

vi.mock("../plugins/plugin-lookup-table.js", () => ({
  loadPluginLookUpTable,
}));

vi.mock("../config/plugin-auto-enable.js", () => ({
  applyPluginAutoEnable,
}));

vi.mock("../agents/provider-model-normalization.runtime.js", () => ({
  normalizeProviderModelIdWithRuntime,
}));

vi.mock("./server-methods.js", () => ({
  handleGatewayRequest,
}));

vi.mock("../auto-reply/reply/dispatch-from-config.js", () => ({
  dispatchReplyFromConfig,
  dispatchLowLevelChannelReplyFromConfig: dispatchReplyFromConfig,
}));

vi.mock("./agent-turn/internal-facade.js", () => ({
  createInternalAgentTurnFacade: (options: {
    client: GatewayRequestOptions["client"];
    getContext: () => GatewayRequestContext;
    isWebchatConnect?: GatewayRequestOptions["isWebchatConnect"];
  }) => ({
    dispatch: async (
      request: Record<string, unknown>,
      dispatchOptions?: {
        expectFinal?: boolean;
        onAccepted?: (payload: unknown) => void;
        onSignalAbort?: () => Promise<void> | void;
        signal?: AbortSignal;
        timeoutMs?: number;
      },
    ) => {
      const { dispatchGatewayRequestInProcess } = await import("./server-in-process-dispatch.js");
      return await dispatchGatewayRequestInProcess("agent", request, {
        client: options.client,
        context: options.getContext(),
        isWebchatConnect: options.isWebchatConnect,
        ...dispatchOptions,
      });
    },
    wait: async (params: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal) => {
      const { dispatchGatewayRequestInProcess } = await import("./server-in-process-dispatch.js");
      return await dispatchGatewayRequestInProcess("agent.wait", params, {
        client: options.client,
        context: options.getContext(),
        isWebchatConnect: options.isWebchatConnect,
        signal,
        timeoutMs,
      });
    },
  }),
}));

vi.mock("../channels/registry.js", () => ({
  CHAT_CHANNEL_ORDER: [],
  CHANNEL_IDS: [],
  listChatChannels: () => [],
  getChatChannelMeta: () => null,
  normalizeChatChannelId: () => null,
  normalizeChannelId: () => null,
  normalizeAnyChannelId: () => null,
  formatChannelPrimerLine: () => "",
  formatChannelSelectionLine: () => "",
}));

const createRegistry = (diagnostics: PluginDiagnostic[]): PluginRegistry => ({
  ...createEmptyPluginRegistry(),
  diagnostics,
});

function addLoadedPlugin(
  registry: PluginRegistry,
  params: {
    id: string;
    origin?: PluginRegistry["plugins"][number]["origin"];
    trustedOfficialInstall?: boolean;
  },
): PluginRegistry {
  registry.plugins.push(
    createPluginRecord({
      id: params.id,
      name: params.id,
      source: `/tmp/${params.id}/index.js`,
      origin: params.origin ?? "bundled",
      enabled: true,
      configSchema: false,
      ...(params.trustedOfficialInstall !== undefined
        ? { trustedOfficialInstall: params.trustedOfficialInstall }
        : {}),
    }),
  );
  return registry;
}

function createDuplexPluginRegistry(command = "image.bridge"): PluginRegistry {
  const registry = addLoadedPlugin(createRegistry([]), { id: "duplex-plugin" });
  registry.nodeHostCommands.push({
    pluginId: "duplex-plugin",
    pluginName: "Duplex plugin",
    command: { command, duplex: true, handle: async () => "{}" },
    source: "test",
  });
  return registry;
}

type ServerPluginsModule = typeof import("./server-plugins.js") & {
  clearFallbackGatewayContext: () => void;
  setFallbackGatewayContext: (context: GatewayRequestContext) => () => void;
};
type ServerPluginBootstrapModule = typeof import("./server-plugin-bootstrap.js");
type PluginRuntimeModule = typeof import("../plugins/runtime/index.js");
type PluginRuntimeRegistryModule = typeof import("../plugins/runtime.js");
type GatewayRequestScopeModule = typeof import("../plugins/runtime/gateway-request-scope.js");
type MethodScopesModule = typeof import("./method-scopes.js");

let serverPluginsModule: ServerPluginsModule;
let serverPluginBootstrapModule: ServerPluginBootstrapModule;
let runtimeModule: PluginRuntimeModule;
let runtimeRegistryModule: PluginRuntimeRegistryModule;
let gatewayRequestScopeModule: GatewayRequestScopeModule;
let methodScopesModule: MethodScopesModule;
let resolveTestGatewayContext: () => GatewayRequestContext | undefined = () => undefined;

function createTestContext(label: string): GatewayRequestContext {
  const config = {};
  return bindTestAgentTurns({
    label,
    getRuntimeConfig: () => config,
  } as unknown as GatewayRequestContext);
}

function bindTestAgentTurns(context: GatewayRequestContext): GatewayRequestContext {
  context.trackExecution = trackAsyncWork;
  context.createAgentTurnFacade ??= (principal) =>
    createInternalAgentTurnFacade({ ...principal, getContext: () => context });
  return context;
}

const requireRecord = createRequireRecord("record", "expected-label-object-capitalized");

function getLastMockFirstArg(
  mock: { mock: { calls: ReadonlyArray<ReadonlyArray<unknown>> } },
  label: string,
): unknown {
  const calls = mock.mock.calls;
  const call = calls[calls.length - 1];
  if (!call) {
    throw new Error(`Expected ${label} mock to have at least one call`);
  }
  return call[0];
}

function getLastPluginLoadOptions(): Record<string, unknown> {
  return requireRecord(
    getLastMockFirstArg(loadOpenClawPlugins, "plugin load"),
    "plugin load options",
  );
}

function getLastPluginLoadOption(key: string) {
  return getLastPluginLoadOptions()[key];
}

function getLastDispatchedParams(): Record<string, unknown> | undefined {
  const call = getLastMockFirstArg(handleGatewayRequest, "gateway request") as
    | HandleGatewayRequestOptions
    | undefined;
  return call?.req?.params as Record<string, unknown> | undefined;
}

function getRequiredLastDispatchedParams(): Record<string, unknown> {
  return requireRecord(getLastDispatchedParams(), "dispatched params");
}

function getLastDispatchedClientScopes(): string[] {
  const call = getLastMockFirstArg(handleGatewayRequest, "gateway request") as
    | HandleGatewayRequestOptions
    | undefined;
  const scopes = call?.client?.connect?.scopes;
  return Array.isArray(scopes) ? scopes : [];
}

function getLastDispatchedClientInternal(): Record<string, unknown> {
  const call = getLastMockFirstArg(handleGatewayRequest, "gateway request") as
    | HandleGatewayRequestOptions
    | undefined;
  return (call?.client?.internal ?? {}) as Record<string, unknown>;
}

async function loadTestModules() {
  const actualServerPlugins = await import("./server-plugins.js");
  serverPluginsModule = {
    ...actualServerPlugins,
    clearFallbackGatewayContext: () => {
      resolveTestGatewayContext = () => undefined;
    },
    setFallbackGatewayContext: (context) => {
      bindTestAgentTurns(context);
      resolveTestGatewayContext = () => context;
      return () => {
        if (resolveTestGatewayContext() === context) {
          resolveTestGatewayContext = () => undefined;
        }
      };
    },
    dispatchGatewayMethodInProcess: (method, params, options) =>
      actualServerPlugins.dispatchGatewayMethodInProcess(method, params, {
        ...options,
        resolveGatewayContext: resolveTestGatewayContext,
      }),
  } as ServerPluginsModule;
  serverPluginBootstrapModule = await import("./server-plugin-bootstrap.js");
  runtimeModule = await import("../plugins/runtime/index.js");
  runtimeRegistryModule = await import("../plugins/runtime.js");
  gatewayRequestScopeModule = await import("../plugins/runtime/gateway-request-scope.js");
  methodScopesModule = await import("./method-scopes.js");
}

function voiceCallOverrideConfig(allowedModels = ["anthropic/claude-haiku-4-5"]) {
  return {
    plugins: {
      entries: {
        "voice-call": { subagent: { allowModelOverride: true, allowedModels } },
      },
    },
  };
}

async function createSubagentRuntime(
  cfg: Record<string, unknown> = {},
  requestScoped = false,
): Promise<PluginRuntime["subagent"]> {
  loadOpenClawPlugins.mockReturnValue(createRegistry([]));
  await loadStartupPluginFixture({
    cfg,
    ...(requestScoped ? { resolveGatewayContext: undefined } : {}),
  });
  return createRuntimeFromLastGatewayLoad().subagent;
}

function createRuntimeFromLastGatewayLoad(): PluginRuntime {
  const runtimeOptions = getLastPluginLoadOption("runtimeOptions") as
    | Parameters<PluginRuntimeModule["createPluginRuntime"]>[0]
    | undefined;
  if (!runtimeOptions?.nodes || !runtimeOptions.subagent) {
    throw new Error("Expected gateway plugin load to receive concrete node and subagent runtimes");
  }
  return runtimeModule.createPluginRuntime(runtimeOptions);
}

function registerActivePluginToolOwnership(
  pluginId: string,
  names: string[],
  declaredNames: string[] = names,
): void {
  const registry = runtimeRegistryModule.getActivePluginRegistry();
  if (!registry) {
    throw new Error("Expected an active plugin registry");
  }
  registry.tools.push({
    pluginId,
    factory: () => null,
    names,
    declaredNames: new Set(declaredNames),
    optional: true,
    source: `/tmp/${pluginId}/index.js`,
  });
}

async function loadGatewayPluginsForTest(
  overrides: Partial<Parameters<ServerPluginsModule["loadGatewayPlugins"]>[0]> = {},
) {
  const loaded = await serverPluginsModule.loadGatewayPlugins({
    loadIntent: "startup",
    cfg: {},
    autoEnabledReasons: {},
    workspaceDir: "/tmp",
    coreGatewayHandlers: {},
    baseMethods: [],
    resolveGatewayContext: () => resolveTestGatewayContext(),
    ...overrides,
  });
  runtimeRegistryModule.setActivePluginRegistry(loaded.pluginRegistry);
}

async function loadStartupPluginFixture(
  overrides: Partial<Parameters<ServerPluginBootstrapModule["prepareGatewayPluginLoad"]>[0]> = {},
) {
  const log = createTestLog();
  const loaded = await serverPluginBootstrapModule.prepareGatewayPluginLoad({
    loadIntent: "startup",
    cfg: {},
    workspaceDir: "/tmp",
    log,
    coreGatewayHandlers: {},
    baseMethods: [],
    resolveGatewayContext: () => resolveTestGatewayContext(),
    ...overrides,
  });
  runtimeRegistryModule.setActivePluginRegistry(loaded.pluginRegistry);
  return log;
}

async function loadPluginRuntimeForTest(
  registry = createRegistry([]),
  context = createTestContext("plugin-runtime"),
  requestScoped = false,
): Promise<PluginRuntime> {
  loadOpenClawPlugins.mockReturnValue(registry);
  await loadStartupPluginFixture(requestScoped ? { resolveGatewayContext: undefined } : {});
  serverPluginsModule.setFallbackGatewayContext(context);
  return createRuntimeFromLastGatewayLoad();
}

beforeAll(async () => {
  await loadTestModules();
});

beforeEach(() => {
  loadOpenClawPlugins.mockReset();
  loadPluginLookUpTable.mockReset().mockReturnValue({
    startup: {
      pluginIds: ["discord", "telegram"],
    },
  });
  applyPluginAutoEnable
    .mockReset()
    .mockImplementation(({ config }) => ({ config, changes: [], autoEnabledReasons: {} }));
  normalizeProviderModelIdWithRuntime.mockReset().mockReturnValue(undefined);
  dispatchReplyFromConfig.mockClear();
  pluginRuntimeLoaderLogger.info.mockClear();
  pluginRuntimeLoaderLogger.warn.mockClear();
  pluginRuntimeLoaderLogger.error.mockClear();
  pluginRuntimeLoaderLogger.debug.mockClear();
  handleGatewayRequest.mockReset();
  handleGatewayRequest.mockImplementation(async (opts: HandleGatewayRequestOptions) => {
    switch (opts.req.method) {
      case "agent":
        opts.respond(true, { runId: "run-1" });
        return;
      case "agent.wait":
        opts.respond(true, { status: "ok" });
        return;
      case "sessions.get":
        opts.respond(true, { messages: [] });
        return;
      case "sessions.delete":
        opts.respond(true, {});
        return;
      default:
        opts.respond(true, {});
    }
  });
});

afterEach(() => {
  setActiveDegradedPlugins([]);
  serverPluginsModule.clearFallbackGatewayContext();
  runtimeRegistryModule.resetPluginRuntimeStateForTest();
  resetGlobalHookRunner();
});

describe("loadGatewayPlugins", () => {
  test("binds channel reply dispatch to the owning Gateway context", async () => {
    const terminalSessions = { listAgent: vi.fn(() => []) };
    const context = {
      label: "channel-reply-owner",
      workerSessionPlacementService: { getMany: vi.fn(() => new Map()) },
      terminalSessions,
    } as unknown as GatewayRequestContext;
    serverPluginsModule.setFallbackGatewayContext(context);
    loadOpenClawPlugins.mockReturnValue(createRegistry([]));
    dispatchReplyFromConfig.mockImplementationOnce(async () => {
      const result = await createTerminalTool({
        agentId: "main",
        agentSessionKey: "agent:main:telegram:direct:123",
        sessionId: "session-123",
      }).execute("terminal-list", { action: "list" });
      expect(result.details).toEqual({ sessions: [] });
      expect(terminalSessions.listAgent).toHaveBeenCalledWith({
        kind: "agent",
        agentId: "main",
        agentSessionKey: "agent:main:telegram:direct:123",
        agentSessionId: "session-123",
      });
      return { counts: {}, queuedFinal: false };
    });

    await loadGatewayPluginsForTest();
    const runtimeOptions = getLastPluginLoadOption("runtimeOptions") as
      | Parameters<PluginRuntimeModule["createPluginRuntime"]>[0]
      | undefined;
    const boundDispatch = runtimeOptions?.dispatchReplyFromConfig;
    if (!boundDispatch) {
      throw new Error("Expected gateway plugin load to bind channel reply dispatch");
    }
    const params = {} as Parameters<typeof boundDispatch>[0];

    await boundDispatch(params);

    expect(dispatchReplyFromConfig).toHaveBeenCalledWith({
      ...params,
      sessionWorkerPlacementContext: context,
    });
  });

  test("admits plugin reply dispatch and retains enclosing root admission across scope turnover", async () => {
    loadOpenClawPlugins.mockReturnValue(createRegistry([]));
    await loadGatewayPluginsForTest();
    const runtimeOptions = getLastPluginLoadOption("runtimeOptions") as
      | Parameters<PluginRuntimeModule["createPluginRuntime"]>[0]
      | undefined;
    const boundDispatch = runtimeOptions?.dispatchReplyFromConfig;
    if (!boundDispatch) {
      throw new Error("Expected gateway plugin load to bind channel reply dispatch");
    }
    const params = {} as Parameters<typeof boundDispatch>[0];

    let observedHolders: string[] = [];
    dispatchReplyFromConfig.mockImplementationOnce(async () => {
      observedHolders = getActiveGatewayRootWorkHolders();
      return { counts: {}, queuedFinal: false };
    });
    await boundDispatch(params);
    expect(observedHolders).toContain("channel:plugin-reply");
    expect(getActiveGatewayRootWorkCount()).toBe(0);

    let releaseReply!: () => void;
    const replyStarted = new Promise<void>((resolve) => {
      dispatchReplyFromConfig.mockImplementationOnce(async () => {
        resolve();
        await new Promise<void>((done) => {
          releaseReply = done;
        });
        return { counts: {}, queuedFinal: false };
      });
    });

    let pendingReply!: Promise<unknown>;
    await runWithGatewayIndependentRootWorkAdmission(async () => {
      pendingReply = boundDispatch(params);
      await replyStarted;
    }, "outer:test-root");

    expect(getActiveGatewayRootWorkCount()).toBe(1);
    expect(getActiveGatewayRootWorkHolders()).toContain("outer:test-root");
    releaseReply();
    await pendingReply;
    expect(getActiveGatewayRootWorkCount()).toBe(0);
  });

  test("rejects plugin reply dispatch after runtime bindings are retired", async () => {
    loadOpenClawPlugins.mockReturnValue(createRegistry([]));
    const loaded = await serverPluginsModule.loadGatewayPlugins({
      loadIntent: "startup",
      cfg: {},
      autoEnabledReasons: {},
      workspaceDir: "/tmp",
      coreGatewayHandlers: {},
      baseMethods: [],
      resolveGatewayContext: () => resolveTestGatewayContext(),
    });
    const runtimeOptions = getLastPluginLoadOption("runtimeOptions") as
      | Parameters<PluginRuntimeModule["createPluginRuntime"]>[0]
      | undefined;
    const boundDispatch = runtimeOptions?.dispatchReplyFromConfig;
    if (!boundDispatch) {
      throw new Error("Expected gateway plugin load to bind channel reply dispatch");
    }
    loaded.retireGatewayRuntimeBindings();

    await expect(boundDispatch({} as Parameters<typeof boundDispatch>[0])).rejects.toThrow(
      "Plugin Gateway runtime retired",
    );
    expect(dispatchReplyFromConfig).not.toHaveBeenCalled();
  });

  function getLastBoundReplyDispatch() {
    const runtimeOptions = getLastPluginLoadOption("runtimeOptions") as
      | Parameters<PluginRuntimeModule["createPluginRuntime"]>[0]
      | undefined;
    const boundDispatch = runtimeOptions?.dispatchReplyFromConfig;
    if (!boundDispatch) {
      throw new Error("Expected gateway plugin load to bind channel reply dispatch");
    }
    return boundDispatch;
  }

  test("fails fast on suspended independent plugin reply admission without abort signal and keeps suspension ready", async () => {
    loadOpenClawPlugins.mockReturnValue(createRegistry([]));
    await loadGatewayPluginsForTest();
    const boundDispatch = getLastBoundReplyDispatch();
    const prepared = prepareGatewaySuspend({
      requestId: "plugin-reply-suspend-no-signal",
      pauseScheduling: () => {},
      resumeScheduling: () => {},
    });
    expect(prepared.status).toBe("ready");
    if (prepared.status !== "ready") {
      throw new Error(`Expected ready suspension, got ${prepared.status}`);
    }
    try {
      const dispatcher = createReplyDispatcher({ deliver: async () => undefined });
      const call = withReplyDispatcher({
        dispatcher,
        run: () =>
          boundDispatch({
            ctx: buildTestCtx(),
            cfg: {},
            dispatcher,
          }),
      });
      await expect(call).rejects.toThrow(GatewayDrainingError);
      await expect(call).rejects.toThrow("Gateway is temporarily paused");
      expect(getGatewaySuspendStatus(prepared.suspensionId)).toMatchObject({
        status: "ready",
      });
      expect(
        prepareGatewaySuspend({
          requestId: "plugin-reply-suspend-no-signal",
          pauseScheduling: () => {},
          resumeScheduling: () => {},
        }),
      ).toMatchObject({
        status: "ready",
        suspensionId: prepared.suspensionId,
        activeCount: 0,
        blockers: [],
      });
    } finally {
      resumeGatewaySuspend(prepared.suspensionId);
    }
    expect(dispatchReplyFromConfig).not.toHaveBeenCalled();
    expect(getActiveGatewayRootWorkCount()).toBe(0);
  });

  test("fails fast on suspended independent plugin reply admission with caller and lifecycle abort signals", async () => {
    loadOpenClawPlugins.mockReturnValue(createRegistry([]));
    await loadGatewayPluginsForTest();
    const boundDispatch = getLastBoundReplyDispatch();
    const prepared = prepareGatewaySuspend({
      requestId: "plugin-reply-suspend-signals",
      pauseScheduling: () => {},
      resumeScheduling: () => {},
    });
    expect(prepared.status).toBe("ready");
    if (prepared.status !== "ready") {
      throw new Error(`Expected ready suspension, got ${prepared.status}`);
    }
    try {
      const replyAbort = new AbortController();
      const lifecycleAbort = new AbortController();
      for (const replyOptions of [
        { abortSignal: replyAbort.signal },
        {
          turnAdoptionLifecycle: {
            onAdopted: () => {},
            abortSignal: lifecycleAbort.signal,
          },
        },
      ]) {
        const dispatcher = createReplyDispatcher({ deliver: async () => undefined });
        const call = withReplyDispatcher({
          dispatcher,
          run: () =>
            boundDispatch({
              ctx: buildTestCtx(),
              cfg: {},
              dispatcher,
              replyOptions,
            }),
        });
        await expect(call).rejects.toThrow(GatewayDrainingError);
        await expect(call).rejects.toThrow("Gateway is temporarily paused");
        expect(getGatewaySuspendStatus(prepared.suspensionId)).toMatchObject({
          status: "ready",
        });
        expect(
          prepareGatewaySuspend({
            requestId: "plugin-reply-suspend-signals",
            pauseScheduling: () => {},
            resumeScheduling: () => {},
          }),
        ).toMatchObject({
          status: "ready",
          suspensionId: prepared.suspensionId,
          activeCount: 0,
          blockers: [],
        });
      }
      expect(replyAbort.signal.aborted).toBe(false);
      expect(lifecycleAbort.signal.aborted).toBe(false);
    } finally {
      resumeGatewaySuspend(prepared.suspensionId);
    }
    expect(dispatchReplyFromConfig).not.toHaveBeenCalled();
    expect(getActiveGatewayRootWorkCount()).toBe(0);
  });

  test("preserves handled cancellation when Gateway admission is closed during suspension", async () => {
    loadOpenClawPlugins.mockReturnValue(createRegistry([]));
    await loadGatewayPluginsForTest();
    const boundDispatch = getLastBoundReplyDispatch();
    const prepared = prepareGatewaySuspend({
      requestId: "plugin-reply-suspend-preaborted",
      pauseScheduling: () => {},
      resumeScheduling: () => {},
    });
    expect(prepared.status).toBe("ready");
    if (prepared.status !== "ready") {
      throw new Error(`Expected ready suspension, got ${prepared.status}`);
    }
    try {
      const directAbort = new AbortController();
      directAbort.abort();
      const directDispatcher = createReplyDispatcher({ deliver: async () => undefined });
      const getDirectQueuedCounts = vi
        .spyOn(directDispatcher, "getQueuedCounts")
        .mockReturnValue({ tool: 1, block: 2, final: 0 });
      await expect(
        withReplyDispatcher({
          dispatcher: directDispatcher,
          run: () =>
            boundDispatch({
              ctx: buildTestCtx(),
              cfg: {},
              dispatcher: directDispatcher,
              replyOptions: { abortSignal: directAbort.signal },
            }),
        }),
      ).resolves.toEqual({
        queuedFinal: false,
        counts: { tool: 1, block: 2, final: 0 },
      });
      expect(getDirectQueuedCounts).toHaveBeenCalled();

      const lifecycleAbort = new AbortController();
      lifecycleAbort.abort();
      const onAdopted = vi.fn();
      const lifecycleDispatcher = createReplyDispatcher({ deliver: async () => undefined });
      await expect(
        withReplyDispatcher({
          dispatcher: lifecycleDispatcher,
          run: () =>
            boundDispatch({
              ctx: buildTestCtx(),
              cfg: {},
              dispatcher: lifecycleDispatcher,
              replyOptions: {
                turnAdoptionLifecycle: {
                  onAdopted,
                  abortSignal: lifecycleAbort.signal,
                },
              },
            }),
        }),
      ).resolves.toEqual({
        queuedFinal: false,
        counts: { tool: 0, block: 0, final: 0 },
      });
      expect(onAdopted).not.toHaveBeenCalled();

      expect(getGatewaySuspendStatus(prepared.suspensionId)).toMatchObject({
        status: "ready",
      });
      expect(
        prepareGatewaySuspend({
          requestId: "plugin-reply-suspend-preaborted",
          pauseScheduling: () => {},
          resumeScheduling: () => {},
        }),
      ).toMatchObject({
        status: "ready",
        suspensionId: prepared.suspensionId,
        activeCount: 0,
        blockers: [],
      });
      expect(getActiveGatewayRootWorkCount()).toBe(0);
    } finally {
      resumeGatewaySuspend(prepared.suspensionId);
    }
    expect(dispatchReplyFromConfig).not.toHaveBeenCalled();
    expect(getActiveGatewayRootWorkCount()).toBe(0);
  });

  test("preserves handled cancellation and matches dispatch interruption handling when Gateway is draining", async () => {
    loadOpenClawPlugins.mockReturnValue(createRegistry([]));
    await loadGatewayPluginsForTest();
    const boundDispatch = getLastBoundReplyDispatch();
    const abortModule: { throwIfDispatchInterrupted?: (reason: unknown) => void } =
      await import("../auto-reply/reply/dispatch-from-config.abort.js");
    markGatewayRestartDraining("restart");
    try {
      const normalAbort = new AbortController();
      normalAbort.abort();
      const restartAbort = new AbortController();
      const restartError = createAgentRunRestartAbortError();
      restartAbort.abort(restartError);

      const normalDispatcher = createReplyDispatcher({ deliver: async () => undefined });
      await expect(
        withReplyDispatcher({
          dispatcher: normalDispatcher,
          run: () =>
            boundDispatch({
              ctx: buildTestCtx(),
              cfg: {},
              dispatcher: normalDispatcher,
              replyOptions: {
                abortSignal: normalAbort.signal,
                turnAdoptionLifecycle: {
                  onAdopted: () => {},
                  abortSignal: restartAbort.signal,
                },
              },
            }),
        }),
      ).resolves.toEqual({
        queuedFinal: false,
        counts: { tool: 0, block: 0, final: 0 },
      });

      const restartDispatcher = createReplyDispatcher({ deliver: async () => undefined });
      const restartDirect = withReplyDispatcher({
        dispatcher: restartDispatcher,
        run: () =>
          boundDispatch({
            ctx: buildTestCtx(),
            cfg: {},
            dispatcher: restartDispatcher,
            replyOptions: {
              abortSignal: restartAbort.signal,
            },
          }),
      });
      if (abortModule.throwIfDispatchInterrupted) {
        await expect(restartDirect).rejects.toBe(restartError);
      } else {
        await expect(restartDirect).resolves.toEqual({
          queuedFinal: false,
          counts: { tool: 0, block: 0, final: 0 },
        });
      }

      const lifecycleRestartDispatcher = createReplyDispatcher({ deliver: async () => undefined });
      const restartLifecycle = withReplyDispatcher({
        dispatcher: lifecycleRestartDispatcher,
        run: () =>
          boundDispatch({
            ctx: buildTestCtx(),
            cfg: {},
            dispatcher: lifecycleRestartDispatcher,
            replyOptions: {
              turnAdoptionLifecycle: {
                onAdopted: () => {},
                abortSignal: restartAbort.signal,
              },
            },
          }),
      });
      if (abortModule.throwIfDispatchInterrupted) {
        await expect(restartLifecycle).rejects.toBe(restartError);
      } else {
        await expect(restartLifecycle).resolves.toEqual({
          queuedFinal: false,
          counts: { tool: 0, block: 0, final: 0 },
        });
      }
    } finally {
      resetGatewayWorkAdmission();
    }
    expect(dispatchReplyFromConfig).not.toHaveBeenCalled();
    expect(getActiveGatewayRootWorkCount()).toBe(0);
  });

  test("rejects plugin reply dispatch retired while dynamic import resolves under open admission", async () => {
    loadOpenClawPlugins.mockReturnValue(createRegistry([]));
    const loaded = await serverPluginsModule.loadGatewayPlugins({
      loadIntent: "startup",
      cfg: {},
      autoEnabledReasons: {},
      workspaceDir: "/tmp",
      coreGatewayHandlers: {},
      baseMethods: [],
      resolveGatewayContext: () => resolveTestGatewayContext(),
    });
    const boundDispatch = getLastBoundReplyDispatch();
    const dispatcher = createReplyDispatcher({ deliver: async () => undefined });
    const pending = withReplyDispatcher({
      dispatcher,
      run: () =>
        boundDispatch({
          ctx: buildTestCtx(),
          cfg: {},
          dispatcher,
        }),
    });
    loaded.retireGatewayRuntimeBindings();
    await expect(pending).rejects.toThrow("Plugin Gateway runtime retired");
    expect(dispatchReplyFromConfig).not.toHaveBeenCalled();
    expect(getActiveGatewayRootWorkCount()).toBe(0);
  });

  test("rejects retired plugin runtime even when suspended and caller signal is already aborted", async () => {
    loadOpenClawPlugins.mockReturnValue(createRegistry([]));
    const loaded = await serverPluginsModule.loadGatewayPlugins({
      loadIntent: "startup",
      cfg: {},
      autoEnabledReasons: {},
      workspaceDir: "/tmp",
      coreGatewayHandlers: {},
      baseMethods: [],
      resolveGatewayContext: () => resolveTestGatewayContext(),
    });
    const boundDispatch = getLastBoundReplyDispatch();
    const prepared = prepareGatewaySuspend({
      requestId: "plugin-reply-suspend-retired",
      pauseScheduling: () => {},
      resumeScheduling: () => {},
    });
    expect(prepared.status).toBe("ready");
    if (prepared.status !== "ready") {
      throw new Error(`Expected ready suspension, got ${prepared.status}`);
    }
    try {
      loaded.retireGatewayRuntimeBindings();
      const abort = new AbortController();
      abort.abort();
      const dispatcher = createReplyDispatcher({ deliver: async () => undefined });
      await expect(
        withReplyDispatcher({
          dispatcher,
          run: () =>
            boundDispatch({
              ctx: buildTestCtx(),
              cfg: {},
              dispatcher,
              replyOptions: { abortSignal: abort.signal },
            }),
        }),
      ).rejects.toThrow("Plugin Gateway runtime retired");
    } finally {
      resumeGatewaySuspend(prepared.suspensionId);
    }
    expect(dispatchReplyFromConfig).not.toHaveBeenCalled();
    expect(getActiveGatewayRootWorkCount()).toBe(0);
  });

  test("preserves handled cancellation when Gateway admission is open and replyOptions.abortSignal is already aborted", async () => {
    loadOpenClawPlugins.mockReturnValue(createRegistry([]));
    await loadGatewayPluginsForTest();
    const boundDispatch = getLastBoundReplyDispatch();
    const controller = new AbortController();
    controller.abort();
    const expectedResult = {
      queuedFinal: false,
      counts: { tool: 0, block: 0, final: 0 },
    };
    let observedHolders: string[] = [];
    dispatchReplyFromConfig.mockImplementationOnce(async () => {
      observedHolders = getActiveGatewayRootWorkHolders();
      return expectedResult;
    });
    const dispatcher = createReplyDispatcher({ deliver: async () => undefined });

    await expect(
      withReplyDispatcher({
        dispatcher,
        run: () =>
          boundDispatch({
            ctx: buildTestCtx(),
            cfg: {},
            dispatcher,
            replyOptions: { abortSignal: controller.signal },
          }),
      }),
    ).resolves.toEqual(expectedResult);

    expect(dispatchReplyFromConfig).toHaveBeenCalledTimes(1);
    expect(dispatchReplyFromConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        replyOptions: { abortSignal: controller.signal },
      }),
    );
    expect(observedHolders).toContain("channel:plugin-reply");
    expect(getActiveGatewayRootWorkCount()).toBe(0);
  });

  test("preserves handled cancellation when Gateway admission is open and turnAdoptionLifecycle.abortSignal is already aborted", async () => {
    loadOpenClawPlugins.mockReturnValue(createRegistry([]));
    await loadGatewayPluginsForTest();
    const boundDispatch = getLastBoundReplyDispatch();
    const controller = new AbortController();
    controller.abort();
    const turnAdoptionLifecycle = {
      onAdopted: () => {},
      abortSignal: controller.signal,
    };
    const expectedResult = {
      queuedFinal: false,
      counts: { tool: 0, block: 0, final: 0 },
    };
    let observedHolders: string[] = [];
    dispatchReplyFromConfig.mockImplementationOnce(async () => {
      observedHolders = getActiveGatewayRootWorkHolders();
      return expectedResult;
    });
    const dispatcher = createReplyDispatcher({ deliver: async () => undefined });

    await expect(
      withReplyDispatcher({
        dispatcher,
        run: () =>
          boundDispatch({
            ctx: buildTestCtx(),
            cfg: {},
            dispatcher,
            replyOptions: { turnAdoptionLifecycle },
          }),
      }),
    ).resolves.toEqual(expectedResult);

    expect(dispatchReplyFromConfig).toHaveBeenCalledTimes(1);
    expect(dispatchReplyFromConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        replyOptions: { turnAdoptionLifecycle },
      }),
    );
    expect(observedHolders).toContain("channel:plugin-reply");
    expect(getActiveGatewayRootWorkCount()).toBe(0);
  });

  test("captures retired plugin reply owners through their canonical Gateway binding", async () => {
    const { admitReplyTurn } = await import("../auto-reply/reply/reply-turn-admission.js");
    const { captureSessionControllerStop, stopSession } =
      await import("../sessions/session-controller.stop.js");
    const { captureGatewaySessionControllerWork } =
      await import("../sessions/session-controller.lifecycle.js");
    const { replaceSessionEntry } = await import("../config/sessions/session-accessor.js");
    const { closeOpenClawAgentDatabasesForTest } = await import("../state/openclaw-agent-db.js");
    const stateDir = sessionDirs.make();
    const storePath = path.join(stateDir, "sessions.json");
    const context = createTestContext("same-context-distinct-owners");
    const closingResolver = vi.fn(() => context);
    const otherResolver = vi.fn(() => context);
    const closingSdkHost = new LegacyPluginSdkResourceHost();
    const otherSdkHost = new LegacyPluginSdkResourceHost();
    const foreignSdkHost = new LegacyPluginSdkResourceHost();
    bindLegacyPluginSdkResourceHost(closingResolver, closingSdkHost);
    bindLegacyPluginSdkResourceHost(otherResolver, otherSdkHost);
    const databases = [new DatabaseSync(":memory:"), new DatabaseSync(":memory:")];
    const inspections = databases.map((database) => {
      const inspection = new PluginRegistryInspectionResources(async () => {});
      inspection.attach(createEmptyPluginRegistry());
      inspection.register("sdk-wrapper", { id: "native", dispose: () => database.close() });
      return inspection;
    });
    const operations: import("../sessions/session-controller.js").ReplyOperation[] = [];
    const runtimes: Awaited<ReturnType<ServerPluginsModule["loadGatewayPlugins"]>>[] = [];
    try {
      for (const [name, resolver, sdkHost, inspection] of [
        ["closing", closingResolver, closingSdkHost, inspections[0]!],
        ["other", otherResolver, otherSdkHost, inspections[1]!],
      ] as const) {
        const sessionKey = `agent:main:plugin-${name}`;
        await replaceSessionEntry(
          { storePath, sessionKey },
          { sessionId: name, updatedAt: Date.now() },
        );
        loadOpenClawPlugins.mockReturnValue(createRegistry([]));
        runtimes.push(
          await serverPluginsModule.loadGatewayPlugins({
            loadIntent: "startup",
            cfg: {},
            autoEnabledReasons: {},
            workspaceDir: stateDir,
            baseMethods: [],
            pluginIds: ["test-channel"],
            resolveGatewayContext: resolver,
          }),
        );
        const runtimeOptions = getLastPluginLoadOption("runtimeOptions") as Parameters<
          PluginRuntimeModule["createPluginRuntime"]
        >[0];
        const dispatch = runtimeOptions?.dispatchReplyFromConfig;
        if (!dispatch) {
          throw new Error("Expected bound channel dispatch");
        }
        dispatchReplyFromConfig.mockImplementationOnce(async () => {
          const selectedHost = getLegacyPluginSdkResourceHost();
          expect(selectedHost).toBe(sdkHost);
          selectedHost.adopt(inspection, inspection.retain());
          const admission = await admitReplyTurn({
            sessionKey,
            sessionId: name,
            storePath,
            kind: "visible",
            resetTriggered: false,
          });
          if (admission.status !== "owned") {
            throw new Error("Expected an owned reply");
          }
          operations.push(admission.operation);
          return { counts: {}, queuedFinal: false };
        });
        await foreignSdkHost.run(() => dispatch({} as Parameters<typeof dispatch>[0]));
        await inspection.release();
      }
      const capturedResolver = gatewayRequestScopeModule.getGatewayContextResolver(operations[0]!);
      expect(capturedResolver?.()).toBe(context);
      runtimes[0]!.retireGatewayRuntimeBindings();
      expect(capturedResolver?.()).toBeUndefined();
      closingResolver.mockImplementation(() => {
        throw new Error("Retired resolver must not be invoked");
      });
      closingResolver.mockClear();
      otherResolver.mockClear();
      await closingSdkHost.close();
      expect(databases[0]!.isOpen).toBe(false);
      expect(databases[1]!.isOpen).toBe(true);
      foreignSdkHost.run(() =>
        gatewayRequestScopeModule.withPluginRuntimeGatewayContextResolver(capturedResolver, () => {
          const selectedHost = getLegacyPluginSdkResourceHost();
          expect(selectedHost).toBe(closingSdkHost);
          expect(() => selectedHost.assertOpen()).toThrow("SDK resource host is closed");
        }),
      );
      expect(closingResolver).not.toHaveBeenCalled();
      const admissions = captureGatewaySessionControllerWork(closingResolver);
      const capture = captureSessionControllerStop({
        operations: operations.filter((operation) =>
          gatewayRequestScopeModule.hasGatewayContextOwner(operation, closingResolver),
        ),
      });
      const aborted = stopSession({ capture, source: "restart" }).activeCancelled;
      expect({
        closing: admissions.isActive({
          scope: storePath,
          sessionKey: "agent:main:plugin-closing",
          sessionId: "closing",
        }),
        other: admissions.isActive({
          scope: storePath,
          sessionKey: "agent:main:plugin-other",
          sessionId: "other",
        }),
        aborted,
        signals: operations.map((operation) => operation.abortSignal.aborted),
      }).toEqual({ closing: true, other: false, aborted: 1, signals: [true, false] });
      expect(otherResolver).not.toHaveBeenCalled();
    } finally {
      operations.forEach((operation) => operation.complete());
      runtimes.forEach((runtime) => runtime.retireGatewayRuntimeBindings());
      await Promise.allSettled([
        closingSdkHost.close(),
        otherSdkHost.close(),
        foreignSdkHost.close(),
        ...inspections.map((inspection) => inspection.release()),
      ]);
      for (const database of databases) {
        if (database.isOpen) {
          database.close();
        }
      }
      await Promise.resolve();
      closeOpenClawAgentDatabasesForTest();
    }
  });

  test("injects the process HOME-isolation fact into registry construction", async () => {
    loadOpenClawPlugins.mockReturnValue(createRegistry([]));
    const home = os.userInfo().homedir;
    const defaultStateDir = path.join(home, ".openclaw");
    await withEnvAsync(
      {
        HOME: home,
        USERPROFILE: home,
        OPENCLAW_HOME: undefined,
        OPENCLAW_PROFILE: undefined,
        OPENCLAW_STATE_DIR: defaultStateDir,
        OPENCLAW_CONFIG_PATH: path.join(defaultStateDir, "openclaw.json"),
      },
      async () => await loadGatewayPluginsForTest(),
    );
    expect(getLastPluginLoadOption("allowProcessHomeSessionCatalogs")).toBe(true);

    await withEnvAsync(
      {
        HOME: home,
        USERPROFILE: home,
        OPENCLAW_HOME: undefined,
        OPENCLAW_PROFILE: "dev",
        OPENCLAW_STATE_DIR: path.join(home, ".openclaw-dev"),
        OPENCLAW_CONFIG_PATH: path.join(home, ".openclaw-dev", "openclaw.json"),
      },
      async () => await loadGatewayPluginsForTest(),
    );

    expect(getLastPluginLoadOption("allowProcessHomeSessionCatalogs")).toBe(false);
  });

  test.each(["startup"] as const)(
    "prepares an empty %s candidate without loading plugins or replacing the active runtime",
    async (loadIntent) => {
      const previous = addLoadedPlugin(createRegistry([]), { id: "previous-plugin" });
      runtimeRegistryModule.setActivePluginRegistry(previous);
      initializeGlobalHookRunner(previous);
      loadPluginLookUpTable.mockReturnValue({ startup: { pluginIds: [] } });
      const cfg = {};

      const result = await serverPluginBootstrapModule.prepareGatewayPluginLoad({
        loadIntent,
        cfg,
        workspaceDir: "/tmp/gateway-workspace",
        log: createTestLog(),
        coreGatewayHandlers: {},
        baseMethods: ["sessions.get"],
      });

      expect(loadOpenClawPlugins).not.toHaveBeenCalled();
      expect(result.pluginRegistry.plugins).toStrictEqual([]);
      expect(result.gatewayMethods).toEqual(["sessions.get"]);
      expect(result.resolvedConfig).toEqual(cfg);
      expect(getPluginRuntimeLoadContext(result.pluginRegistry)).toMatchObject({
        config: cfg,
        workspaceDir: "/tmp/gateway-workspace",
      });
      expect(runtimeRegistryModule.getActivePluginRegistry()).toBe(previous);
      expect(getGlobalPluginRegistry()).toBe(previous);
    },
  );

  test("provides subagent runtime session messages through sessions.get", async () => {
    const runtime = await createSubagentRuntime();
    serverPluginsModule.setFallbackGatewayContext(createTestContext("sessions-get-aliases"));
    handleGatewayRequest.mockImplementationOnce(async (opts: HandleGatewayRequestOptions) => {
      expect(opts.req.method).toBe("sessions.get");
      expect(opts.req.params).toEqual({ key: "s-read" });
      opts.respond(true, { messages: [{ id: "m-1" }] });
    });

    await expect(runtime.getSessionMessages({ sessionKey: "s-read" })).resolves.toEqual({
      messages: [{ id: "m-1" }],
    });
    expect(getLastDispatchedClientScopes()).toEqual(["operator.write"]);
    expect(getLastDispatchedClientScopes()).not.toContain("operator.admin");
  });

  test("runs in-process abort cleanup once without replacing the abort error", async () => {
    serverPluginsModule.setFallbackGatewayContext(createTestContext("aborted-request-cleanup"));
    const controller = new AbortController();
    const onSignalAbort = vi.fn(async () => {
      throw new Error("cleanup failed");
    });
    handleGatewayRequest.mockImplementationOnce(async () => {
      await new Promise(() => {});
    });

    const result = serverPluginsModule.dispatchGatewayMethodInProcess(
      "conversations.turn",
      { turnId: "turn-aborted" },
      { signal: controller.signal, onSignalAbort },
    );
    await vi.waitFor(() => expect(handleGatewayRequest).toHaveBeenCalledTimes(1));
    controller.abort(new Error("primary aborted"));

    await expect(result).rejects.toThrow("primary aborted");
    expect(onSignalAbort).toHaveBeenCalledTimes(1);
  });

  test("isolates an autonomous agent from its caller transcript writer", async () => {
    serverPluginsModule.setFallbackGatewayContext(createTestContext("separate-transcript-writer"));
    handleGatewayRequest.mockImplementationOnce(async (opts: HandleGatewayRequestOptions) => {
      expect(getOwnedSessionTranscriptWriterFence()).toBeUndefined();
      opts.respond(true, { status: "accepted", runId: "child-run" });
    });

    await withOwnedSessionTranscriptWrites(createParentTranscriptWriteContext(), async () => {
      await expect(
        serverPluginsModule.dispatchGatewayMethodInProcess("agent", {
          sessionKey: "agent:main:child",
        }),
      ).resolves.toEqual({ status: "accepted", runId: "child-run" });
      expect(getOwnedSessionTranscriptWriterFence()).toMatchObject({
        expectedWriterRunId: "parent-run",
      });
    });
  });

  test("carries delegated tool-policy handoffs only in synthetic client context", async () => {
    serverPluginsModule.setFallbackGatewayContext(createTestContext("delegated-tool-policy"));
    handleGatewayRequest.mockImplementationOnce(async (opts: HandleGatewayRequestOptions) => {
      expect(opts.req.params).not.toHaveProperty("delegatedToolPolicyHandoff");
      expect(opts.client?.internal?.delegatedToolPolicyHandoffId).toEqual(expect.any(String));
      opts.respond(true, { status: "ok" });
    });

    await expect(
      serverPluginsModule.dispatchGatewayMethodInProcess(
        "agent",
        { sessionKey: "agent:main:main" },
        {
          delegatedToolPolicyHandoff: {
            sourceSessionKey: "agent:main:subagent:child",
            targetSessionKey: "agent:main:main",
            targetSessionId: "requester-session",
            idempotencyKey: "announce-1",
          },
          forceSyntheticClient: true,
        },
      ),
    ).resolves.toEqual({ status: "ok" });
  });

  test("projects effective node-command policy into the plugin node runtime", async () => {
    const command = "agent.cli.claude.run.v1";
    loadOpenClawPlugins.mockReturnValue(createRegistry([]));
    await loadStartupPluginFixture();
    serverPluginsModule.setFallbackGatewayContext({
      getRuntimeConfig: () => ({ gateway: { nodes: { commands: { deny: [command] } } } }),
      nodeRegistry: {
        get: () => ({
          nodeId: "node-policy",
          connId: "conn-policy",
          platform: "linux",
          commands: [command],
        }),
      },
    } as unknown as GatewayRequestContext);
    handleGatewayRequest.mockImplementationOnce(async (opts: HandleGatewayRequestOptions) => {
      opts.respond(true, {
        nodes: [
          { nodeId: "node-policy", connected: true, commands: [command] },
          { nodeId: "offline", connected: false },
        ],
      });
    });

    const runtime = createRuntimeFromLastGatewayLoad();
    const result = await runtime.nodes.list({ connected: true });

    expect(getLastDispatchedParams()).toStrictEqual({});
    expect(result.nodes).toHaveLength(1);
    expect(result.nodes[0]?.commands).toEqual([command]);
    expect(result.nodes[0]?.invocableCommands).toEqual([]);
  });

  test.each([
    {
      pluginId: "google-meet",
      origin: "bundled",
      requestScoped: false,
      requestedScope: "operator.admin",
      command: "browser.proxy",
    },
    {
      pluginId: "opencode",
      origin: "bundled",
      requestScoped: true,
      requestedScope: "operator.write",
      command: "opencode.sessions.list.v1",
    },
    {
      pluginId: "third-party",
      origin: "global",
      requestScoped: false,
      requestedScope: "operator.admin",
      command: "browser.proxy",
    },
  ] as const)(
    "dispatches node requests with the authority of $pluginId",
    async ({ pluginId, origin, requestScoped, requestedScope, command }) => {
      const context = createTestContext("nodes-invoke");
      const runtime = await loadPluginRuntimeForTest(
        addLoadedPlugin(createRegistry([]), { id: pluginId, origin }),
        context,
        requestScoped,
      );
      const scope = {
        context,
        client: { connect: { scopes: ["operator.read"] } } as GatewayRequestOptions["client"],
        isWebchatConnect: () => false,
      } satisfies PluginRuntimeGatewayRequestScope;
      const invoke = () =>
        gatewayRequestScopeModule.withPluginRuntimePluginScope(
          { pluginId, pluginOrigin: origin },
          () =>
            runtime.nodes.invoke({
              nodeId: "node-1",
              command,
              scopes: [requestedScope],
              ...(requestScoped
                ? {}
                : {
                    params: { method: "GET", path: "/profiles" },
                    sessionKey:
                      origin === "bundled" ? "agent:main:trusted" : "agent:main:untrusted",
                  }),
            }),
        );
      await (requestScoped
        ? gatewayRequestScopeModule.withPluginRuntimeGatewayRequestScope(scope, invoke)
        : invoke());
      if (!requestScoped) {
        expect(getLastDispatchedParams()).toMatchObject({
          nodeId: "node-1",
          command,
          params: { method: "GET", path: "/profiles" },
        });
      }
      expect(getLastDispatchedClientScopes()).toEqual([
        origin === "bundled" ? requestedScope : "operator.write",
      ]);
      expect(getLastDispatchedClientInternal().pluginRuntimeOwnerId).toBe(pluginId);
      if (origin === "global") {
        expect(getLastDispatchedClientScopes()).not.toContain("operator.admin");
        expect(getLastDispatchedClientInternal()).not.toHaveProperty(
          "nodeInvokeApprovalSessionKey",
        );
      } else if (!requestScoped) {
        expect(getLastDispatchedClientInternal().nodeInvokeApprovalSessionKey).toBe(
          "agent:main:trusted",
        );
      }
    },
  );

  test.each(["default", "explicit admin", "admin caller"] as const)(
    "dispatches trusted Gateway requests with %s scopes",
    async (mode) => {
      const context = createTestContext("plugin-gateway-request");
      const runtime = await loadPluginRuntimeForTest(
        addLoadedPlugin(createRegistry([]), { id: "google-meet" }),
        context,
        mode === "admin caller",
      );
      const scope = {
        context,
        client: { connect: { scopes: ["operator.admin"] } } as GatewayRequestOptions["client"],
        isWebchatConnect: () => false,
      } satisfies PluginRuntimeGatewayRequestScope;
      const params =
        mode === "explicit admin" ? { method: "GET", path: "/tabs" } : { to: "+15550001234" };
      const request = () =>
        gatewayRequestScopeModule.withPluginRuntimePluginScope(
          { pluginId: "google-meet", pluginOrigin: "bundled" },
          () =>
            runtime.gateway.request(
              mode === "explicit admin" ? "browser.request" : "voicecall.start",
              params,
              mode === "explicit admin" ? { scopes: ["operator.admin"] } : undefined,
            ),
        );
      await (mode === "admin caller"
        ? gatewayRequestScopeModule.withPluginRuntimeGatewayRequestScope(scope, request)
        : request());
      expect(getLastDispatchedParams()).toEqual(params);
      expect(getLastDispatchedClientScopes()).toEqual([
        mode === "explicit admin" ? "operator.admin" : "operator.write",
      ]);
      expect(getLastDispatchedClientInternal().pluginRuntimeOwnerId).toBe("google-meet");
      if (mode === "admin caller") {
        expect(getLastDispatchedClientScopes()).not.toContain("operator.admin");
      }
    },
  );

  test.each([
    { method: "sessions.list", params: {}, completionOwner: "caller" },
    { method: "tools.invoke", params: { name: "session_status" }, completionOwner: "caller" },
    { method: "tools.invoke", params: { name: "sessions_send" }, completionOwner: "invalid" },
  ])(
    "rejects completion ownership misuse before dispatch: $method $params $completionOwner",
    async ({ method, params, completionOwner }) => {
      const runtime = await loadPluginRuntimeForTest(
        addLoadedPlugin(createRegistry([]), { id: "google-meet" }),
        createTestContext("plugin-completion-invalid"),
      );
      await expect(
        gatewayRequestScopeModule.withPluginRuntimePluginScope(
          { pluginId: "google-meet", pluginOrigin: "bundled" },
          () =>
            runtime.gateway.request(method, params, {
              // @ts-expect-error JavaScript plugins can bypass the public literal type.
              completionOwner,
            }),
        ),
      ).rejects.toThrow('completionOwner must be "caller" on a tools.invoke sessions_send request');
      expect(handleGatewayRequest).not.toHaveBeenCalled();
    },
  );

  test.each([
    { pluginId: "community-plugin", reason: /Plugin "community-plugin" is neither\./ },
    { pluginId: undefined, reason: /This call carries no plugin identity\./ },
  ])("explains the Gateway refusal for plugin identity $pluginId", async ({ pluginId, reason }) => {
    loadOpenClawPlugins.mockReturnValue(
      addLoadedPlugin(createRegistry([]), { id: "community-plugin", origin: "global" }),
    );
    await loadStartupPluginFixture();
    serverPluginsModule.setFallbackGatewayContext(createTestContext("plugin-gateway-refused"));
    const runtime = createRuntimeFromLastGatewayLoad();

    const request = pluginId
      ? gatewayRequestScopeModule.withPluginRuntimePluginScope(
          { pluginId, pluginOrigin: "global" },
          () => runtime.gateway.request("sessions.list", {}, { scopes: ["operator.admin"] }),
        )
      : runtime.gateway.request("sessions.list", {}, { scopes: ["operator.admin"] });

    await expect(request).rejects.toThrow(reason);
    await expect(request).rejects.toThrow("bundled or trusted official plugins");
    await expect(request).rejects.toThrow(
      "https://docs.openclaw.ai/plugins/sdk-runtime#api-runtime-gateway",
    );
    expect(handleGatewayRequest).not.toHaveBeenCalled();
  });

  test("preserves structured errors from trusted plugin gateway requests", async () => {
    loadOpenClawPlugins.mockReturnValue(addLoadedPlugin(createRegistry([]), { id: "google-meet" }));
    await loadStartupPluginFixture();
    serverPluginsModule.setFallbackGatewayContext(createTestContext("plugin-gateway-error"));
    handleGatewayRequest.mockImplementationOnce(async (opts: HandleGatewayRequestOptions) => {
      opts.respond(false, undefined, {
        code: "INVALID_REQUEST",
        message: "browser login required",
        details: { manualActionRequired: true, reason: "not-authenticated" },
      });
    });
    const runtime = createRuntimeFromLastGatewayLoad();

    const request = gatewayRequestScopeModule.withPluginRuntimePluginScope(
      { pluginId: "google-meet", pluginOrigin: "bundled" },
      () => runtime.gateway.request("googlemeet.join", { url: "https://meet.google.com/abc" }),
    );

    await expect(request).rejects.toMatchObject({
      name: "GatewayClientRequestError",
      gatewayCode: "INVALID_REQUEST",
      details: { manualActionRequired: true, reason: "not-authenticated" },
    });
  });

  test("rejects an owned non-duplex node command before invoking its handler", async () => {
    const handle = vi.fn(async () => '{"ok":true}');
    const registry = addLoadedPlugin(createRegistry([]), { id: "duplex-plugin" });
    registry.nodeHostCommands.push({
      pluginId: "duplex-plugin",
      pluginName: "Duplex plugin",
      command: { command: "image.bridge", handle },
      source: "test",
    });
    loadOpenClawPlugins.mockReturnValue(registry);
    await loadStartupPluginFixture();
    serverPluginsModule.setFallbackGatewayContext({
      nodeRegistry: { sendInvokeInput: vi.fn() },
    } as unknown as GatewayRequestContext);
    handleGatewayRequest.mockImplementationOnce(async (opts: HandleGatewayRequestOptions) => {
      await handle();
      opts.respond(true, { ok: true });
    });
    const runtime = createRuntimeFromLastGatewayLoad();

    const error = await gatewayRequestScopeModule.withPluginRuntimeRegistryScope(registry, () =>
      gatewayRequestScopeModule
        .withPluginRuntimePluginScope({ pluginId: "duplex-plugin", pluginOrigin: "bundled" }, () =>
          runtime.nodes.openDuplex({ nodeId: "node-1", command: "image.bridge" }),
        )
        .catch((reason: unknown) => reason),
    );

    expect(handle).not.toHaveBeenCalled();
    expect(handleGatewayRequest).not.toHaveBeenCalled();
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/declare.*duplex: true/i);
  });

  test.each([
    { label: "another plugin's duplex command", owners: ["another-plugin"] },
    { label: "ambiguous plugin ownership", owners: ["duplex-plugin", "another-plugin"] },
    { label: "missing scoped registry", owners: ["duplex-plugin"], scopedRegistry: false },
  ])("rejects a $label before node dispatch", async ({ owners, scopedRegistry }) => {
    const registry = addLoadedPlugin(createRegistry([]), { id: "duplex-plugin" });
    registry.nodeHostCommands.push(
      ...owners.map((pluginId) => ({
        pluginId,
        pluginName: pluginId,
        command: { command: "image.bridge", duplex: true, handle: vi.fn(async () => "{}") },
        source: "test",
      })),
    );
    loadOpenClawPlugins.mockReturnValue(registry);
    await loadStartupPluginFixture();
    serverPluginsModule.setFallbackGatewayContext({
      nodeRegistry: { sendInvokeInput: vi.fn() },
    } as unknown as GatewayRequestContext);
    const runtime = createRuntimeFromLastGatewayLoad();
    const openDuplex = () =>
      gatewayRequestScopeModule.withPluginRuntimePluginScope(
        { pluginId: "duplex-plugin", pluginOrigin: "bundled" },
        () => runtime.nodes.openDuplex({ nodeId: "node-1", command: "image.bridge" }),
      );

    await expect(
      scopedRegistry === false
        ? openDuplex()
        : gatewayRequestScopeModule.withPluginRuntimeRegistryScope(registry, openDuplex),
    ).rejects.toThrow(/registered exactly once.*duplex: true/i);
    expect(handleGatewayRequest).not.toHaveBeenCalled();
  });

  test.each(["operator.read", "no scopes"])(
    "does not elevate a scoped %s caller when forcing a synthetic duplex client",
    async (scopeLabel) => {
      const scopes = scopeLabel === "no scopes" ? [] : ["operator.read"];
      const registry = createDuplexPluginRegistry();
      loadOpenClawPlugins.mockReturnValue(registry);
      await loadStartupPluginFixture();
      const context = {
        nodeRegistry: { sendInvokeInput: vi.fn() },
      } as unknown as GatewayRequestContext;
      serverPluginsModule.setFallbackGatewayContext(context);
      handleGatewayRequest.mockImplementationOnce(async (opts: HandleGatewayRequestOptions) => {
        opts.respond(false, undefined, {
          code: "INVALID_REQUEST",
          message: "missing operator.write scope",
        });
      });
      const requestScope = {
        context,
        client: { connect: { scopes } } as GatewayRequestOptions["client"],
        isWebchatConnect: () => false,
        pluginRegistry: registry,
      } satisfies PluginRuntimeGatewayRequestScope;
      const runtime = createRuntimeFromLastGatewayLoad();

      await expect(
        gatewayRequestScopeModule.withPluginRuntimeGatewayRequestScope(requestScope, () =>
          gatewayRequestScopeModule.withPluginRuntimePluginScope(
            { pluginId: "duplex-plugin", pluginOrigin: "bundled" },
            () => runtime.nodes.openDuplex({ nodeId: "node-1", command: "image.bridge" }),
          ),
        ),
      ).rejects.toThrow("missing operator.write scope");
      expect(getLastDispatchedClientScopes()).toEqual(scopes);
      expect(getLastDispatchedClientInternal().pluginRuntimeOwnerId).toBe("duplex-plugin");
      expect(getLastDispatchedParams()).not.toHaveProperty("nodeInvokeStream");
    },
  );

  test.each([
    { callerScope: "operator.read", requestedScope: "operator.write" },
    { callerScope: "operator.write", requestedScope: "operator.admin" },
  ] as const)(
    "rejects explicit $requestedScope duplex escalation from an authenticated $callerScope caller",
    async ({ callerScope, requestedScope }) => {
      const scopes = [callerScope];
      const callerAbort = new AbortController();
      const registry = createDuplexPluginRegistry();
      loadOpenClawPlugins.mockReturnValue(registry);
      await loadStartupPluginFixture();
      const context = {
        nodeRegistry: { sendInvokeInput: vi.fn() },
      } as unknown as GatewayRequestContext;
      serverPluginsModule.setFallbackGatewayContext(context);
      const requestScope = {
        context,
        client: { connect: { scopes } } as GatewayRequestOptions["client"],
        isWebchatConnect: () => false,
        pluginRegistry: registry,
      } satisfies PluginRuntimeGatewayRequestScope;
      const runtime = createRuntimeFromLastGatewayLoad();

      await expect(
        gatewayRequestScopeModule.withPluginRuntimeGatewayRequestScope(requestScope, () =>
          gatewayRequestScopeModule.withPluginRuntimePluginScope(
            { pluginId: "duplex-plugin", pluginOrigin: "bundled" },
            () =>
              runtime.nodes.openDuplex({
                nodeId: "node-1",
                command: "image.bridge",
                scopes: [requestedScope],
                signal: callerAbort.signal,
              }),
          ),
        ),
      ).rejects.toThrow("exceed the authenticated Gateway caller's authority");
      expect(handleGatewayRequest).not.toHaveBeenCalled();
      callerAbort.abort(new Error("denied invocation caller retired"));
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    },
  );

  test("waits for framed readiness and carries binary messages through canonical invoke transport", async () => {
    const registry = createDuplexPluginRegistry();
    loadOpenClawPlugins.mockReturnValue(registry);
    await loadStartupPluginFixture();
    const sendInvokeInput = vi.fn();
    const context = {
      nodeRegistry: { sendInvokeInput },
    } as unknown as GatewayRequestContext;
    serverPluginsModule.setFallbackGatewayContext(context);
    let invokeOptions: HandleGatewayRequestOptions | undefined;
    let finishInvoke: (() => void) | undefined;
    handleGatewayRequest.mockImplementationOnce(async (opts: HandleGatewayRequestOptions) => {
      invokeOptions = opts;
      opts.client?.internal?.nodeInvokeStream?.onDispatchReady("duplex-ready-invoke");
      await new Promise<void>((resolve) => {
        finishInvoke = () => {
          opts.respond(true, { ok: true, payload: { complete: true } });
          resolve();
        };
      });
    });
    const runtime = createRuntimeFromLastGatewayLoad();
    const requestScope = {
      context,
      client: {
        connect: { scopes: ["operator.read", "operator.write"] },
      } as GatewayRequestOptions["client"],
      isWebchatConnect: () => false,
      pluginRegistry: registry,
    } satisfies PluginRuntimeGatewayRequestScope;
    let settled = false;
    const opening = gatewayRequestScopeModule.withPluginRuntimeGatewayRequestScope(
      requestScope,
      () =>
        gatewayRequestScopeModule.withPluginRuntimePluginScope(
          { pluginId: "duplex-plugin", pluginOrigin: "bundled" },
          () =>
            runtime.nodes.openDuplex({
              nodeId: "node-1",
              command: "image.bridge",
              scopes: ["operator.write"],
            }),
        ),
    );
    void opening.then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(invokeOptions).toBeDefined());
    expect(settled).toBe(false);
    expect(getLastDispatchedClientScopes()).toEqual(["operator.write"]);

    const stream = invokeOptions?.client?.internal?.nodeInvokeStream;
    stream?.onProgress(JSON.stringify({ v: 1, kind: "ready" }));
    const channel = await opening;
    const onMessage = vi.fn();
    channel.onMessage(onMessage);
    stream?.onProgress(
      JSON.stringify({ v: 1, kind: "data", message: 0, index: 0, last: true, data: "BAU=" }),
    );
    await channel.send(Uint8Array.of(1, 2, 3));

    expect(onMessage).toHaveBeenCalledWith(Uint8Array.of(4, 5));
    expect(sendInvokeInput).toHaveBeenCalledWith(
      "duplex-ready-invoke",
      expect.objectContaining({ kind: "data", message: 0, index: 0, data: "AQID" }),
    );
    expect(stream?.idleTimeoutMs).toBe(30_000);
    finishInvoke?.();
    await expect(channel.closed).resolves.toEqual({ ok: true, payload: { complete: true } });
    await expect(channel.send(Uint8Array.of(1))).rejects.toThrow(/closed/i);
  });

  test.each(["listener rejection", "caller cancellation"])(
    "waits for terminal asynchronous message delivery and handles %s",
    async (terminalAction) => {
      const registry = createDuplexPluginRegistry();
      loadOpenClawPlugins.mockReturnValue(registry);
      await loadStartupPluginFixture();
      serverPluginsModule.setFallbackGatewayContext({
        nodeRegistry: { sendInvokeInput: vi.fn() },
      } as unknown as GatewayRequestContext);
      let invokeOptions: HandleGatewayRequestOptions | undefined;
      let finishInvoke: (() => void) | undefined;
      handleGatewayRequest.mockImplementationOnce(async (opts: HandleGatewayRequestOptions) => {
        invokeOptions = opts;
        opts.client?.internal?.nodeInvokeStream?.onDispatchReady("duplex-terminal-delivery");
        await new Promise<void>((resolve) => {
          finishInvoke = () => {
            opts.respond(true, { ok: true });
            resolve();
          };
        });
      });
      const runtime = createRuntimeFromLastGatewayLoad();
      const opening = gatewayRequestScopeModule.withPluginRuntimeRegistryScope(registry, () =>
        gatewayRequestScopeModule.withPluginRuntimePluginScope(
          { pluginId: "duplex-plugin", pluginOrigin: "bundled" },
          () => runtime.nodes.openDuplex({ nodeId: "node-1", command: "image.bridge" }),
        ),
      );
      await vi.waitFor(() => expect(invokeOptions).toBeDefined());
      const stream = invokeOptions?.client?.internal?.nodeInvokeStream;
      stream?.onProgress(JSON.stringify({ v: 1, kind: "ready" }));
      const channel = await opening;
      let rejectDelivery: ((error: Error) => void) | undefined;
      channel.onMessage(
        async () =>
          await new Promise<void>((_resolve, reject) => {
            rejectDelivery = reject;
          }),
      );

      stream?.onProgress(
        JSON.stringify({ v: 1, kind: "data", message: 0, index: 0, last: true, data: "AQ==" }),
      );
      finishInvoke?.();
      let closedSettled = false;
      void channel.closed.then(
        () => {
          closedSettled = true;
        },
        () => {
          closedSettled = true;
        },
      );
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(closedSettled).toBe(false);

      if (terminalAction === "listener rejection") {
        rejectDelivery?.(new Error("terminal message listener rejected"));
        await expect(channel.closed).rejects.toThrow("terminal message listener rejected");
      } else {
        channel.close();
        await expect(channel.closed).rejects.toThrow(/closed|cancel/i);
      }
    },
  );

  test("cancels a retained duplex invocation when its delegated caller authority closes", async () => {
    const registry = createDuplexPluginRegistry();
    loadOpenClawPlugins.mockReturnValue(registry);
    await loadStartupPluginFixture();
    const sendInvokeInput = vi.fn();
    const validateAgentRuntimeApprovalAuthority = vi.fn(() => true);
    const context = {
      nodeRegistry: { sendInvokeInput },
      validateAgentRuntimeApprovalAuthority,
    } as unknown as GatewayRequestContext;
    serverPluginsModule.setFallbackGatewayContext(context);
    let invokeSignal: AbortSignal | undefined;
    handleGatewayRequest.mockImplementationOnce(async (opts: HandleGatewayRequestOptions) => {
      invokeSignal = opts.signal;
      opts.client?.internal?.nodeInvokeStream?.onDispatchReady("delegated-duplex");
      opts.client?.internal?.nodeInvokeStream?.onProgress(JSON.stringify({ v: 1, kind: "ready" }));
      await new Promise<void>((resolve) => {
        opts.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
    });
    const operationalRunInstance = {
      instanceId: "delegated-instance",
      runId: "delegated-run",
    };
    const client = createSyntheticPluginRuntimeClient({ scopes: ["operator.write"] });
    client.internal = {
      ...client.internal,
      agentRuntimeIdentity: {
        kind: "agentRuntime",
        agentId: "main",
        sessionKey: "agent:main:delegated",
        operationalRunInstance,
        delegatedAuthority: {
          kind: "local",
          lifecycleGeneration: "delegated-generation",
          claimId: "delegated-claim",
          operationalRunInstance,
        },
      },
    };
    const requestScope = {
      context,
      client,
      isWebchatConnect: () => false,
      pluginRegistry: registry,
    } satisfies PluginRuntimeGatewayRequestScope;
    const runtime = createRuntimeFromLastGatewayLoad();
    const channel = await gatewayRequestScopeModule.withPluginRuntimeGatewayRequestScope(
      requestScope,
      () =>
        gatewayRequestScopeModule.withPluginRuntimePluginScope(
          { pluginId: "duplex-plugin", pluginOrigin: "bundled" },
          () => runtime.nodes.openDuplex({ nodeId: "node-1", command: "image.bridge" }),
        ),
    );

    validateAgentRuntimeApprovalAuthority.mockReturnValue(false);

    await expect(channel.send(Uint8Array.of(1))).rejects.toThrow("delegated run ended");
    expect(invokeSignal?.aborted).toBe(true);
    expect(sendInvokeInput).not.toHaveBeenCalled();
    await expect(channel.closed).rejects.toThrow("delegated run ended");
    expect(() => channel.onMessage(vi.fn())).toThrow("delegated run ended");
  });

  test("cancels an open node duplex invocation before retiring its plugin runtime", async () => {
    const registry = createDuplexPluginRegistry("plugin.duplex.v1");
    loadOpenClawPlugins.mockReturnValue(registry);
    const context = {
      nodeRegistry: { sendInvokeInput: vi.fn() },
    } as unknown as GatewayRequestContext;
    serverPluginsModule.setFallbackGatewayContext(context);
    const loaded = await serverPluginsModule.loadGatewayPlugins({
      loadIntent: "startup",
      cfg: {},
      autoEnabledReasons: {},
      workspaceDir: "/tmp",
      coreGatewayHandlers: {},
      baseMethods: [],
      pluginIds: ["duplex-plugin"],
      resolveGatewayContext: () => resolveTestGatewayContext(),
    });
    runtimeRegistryModule.setActivePluginRegistry(loaded.pluginRegistry);

    let invokeSignal: AbortSignal | undefined;
    handleGatewayRequest.mockImplementationOnce(async (opts: HandleGatewayRequestOptions) => {
      invokeSignal = opts.signal;
      const stream = opts.client?.internal?.nodeInvokeStream;
      stream?.onDispatchReady("duplex-retire-invoke");
      stream?.onProgress(JSON.stringify({ v: 1, kind: "ready" }));
      await new Promise<void>((resolve) => {
        opts.signal?.addEventListener(
          "abort",
          () => {
            opts.respond(false, undefined, { code: "ABORTED", message: "node invoke cancelled" });
            resolve();
          },
          { once: true },
        );
      });
    });

    const runtime = createRuntimeFromLastGatewayLoad();
    const channel = await gatewayRequestScopeModule.withPluginRuntimeRegistryScope(registry, () =>
      gatewayRequestScopeModule.withPluginRuntimePluginScope(
        { pluginId: "duplex-plugin", pluginOrigin: "bundled" },
        () => runtime.nodes.openDuplex({ nodeId: "node-1", command: "plugin.duplex.v1" }),
      ),
    );

    loaded.retireGatewayRuntimeBindings();

    expect(invokeSignal?.aborted).toBe(true);
    await expect(channel.closed).rejects.toThrow(/retired|cancel/i);
    await expect(channel.send(Uint8Array.of(1))).rejects.toThrow(/retired|closed/i);
  });

  test.each([
    {
      name: "admin request",
      requestScoped: true,
      provider: "anthropic",
      model: "claude-haiku-4-5",
      sessionKey: "s-override",
      message: "use the override",
    },
    {
      name: "trusted provider/model",
      requestScoped: false,
      provider: "anthropic",
      model: "claude-haiku-4-5",
      sessionKey: "s-trusted-override",
      message: "use trusted override",
    },
    {
      name: "canonical model-only",
      requestScoped: false,
      provider: undefined,
      model: "anthropic/claude-haiku-4-5",
      sessionKey: "s-model-only-override",
      message: "use trusted model-only override",
    },
  ])(
    "forwards an authorized $name override",
    async ({ requestScoped, provider, model, sessionKey, message }) => {
      const runtime = requestScoped
        ? await createSubagentRuntime({}, true)
        : await createSubagentRuntime(voiceCallOverrideConfig());
      if (!requestScoped && provider) {
        expect(normalizeProviderModelIdWithRuntime).not.toHaveBeenCalled();
      }
      const context = createTestContext("authorized-overrides");
      serverPluginsModule.setFallbackGatewayContext(context);
      const scope = {
        context,
        client: { connect: { scopes: ["operator.admin"] } } as GatewayRequestOptions["client"],
        isWebchatConnect: () => false,
      } satisfies PluginRuntimeGatewayRequestScope;
      const run = () =>
        runtime.run({
          sessionKey,
          message,
          ...(provider ? { provider } : {}),
          model,
          deliver: false,
        });
      await (requestScoped
        ? gatewayRequestScopeModule.withPluginRuntimeGatewayRequestScope(scope, run)
        : gatewayRequestScopeModule.withPluginRuntimePluginScope({ pluginId: "voice-call" }, run));
      expect(getRequiredLastDispatchedParams()).toMatchObject({
        sessionKey,
        message,
        model,
        deliver: false,
        ...(provider ? { provider } : {}),
      });
      if (!provider) {
        expect(getLastDispatchedParams()).not.toHaveProperty("provider");
      } else if (!requestScoped) {
        expect(normalizeProviderModelIdWithRuntime).toHaveBeenCalledOnce();
      }
    },
  );

  test("returns resolved runtime metadata for an owner-tagged least-privilege subagent run", async () => {
    const runtime = await createSubagentRuntime();
    serverPluginsModule.setFallbackGatewayContext(createTestContext("resolved-subagent-runtime"));
    const result = {
      runId: "run-claude",
      sessionKey: "agent:worker:s-runtime",
      runtime: { harness: "claude-cli", provider: "anthropic", model: "claude-sonnet-4-6" },
    };
    handleGatewayRequest.mockImplementationOnce(async (opts: HandleGatewayRequestOptions) => {
      expect(opts.req.method).toBe("agent");
      opts.respond(true, result);
    });
    await expect(
      gatewayRequestScopeModule.withPluginRuntimePluginScope({ pluginId: "memory-core" }, () =>
        runtime.run({
          sessionKey: "s-runtime",
          message: "use configured runtime",
          deliver: false,
          idempotencyKey: "caller-provided-key",
        }),
      ),
    ).resolves.toEqual(result);
    expect(getLastDispatchedClientInternal().agentRunTracking).toBe("plugin_subagent");
    expect(getLastDispatchedClientInternal().pluginRuntimeOwnerId).toBe("memory-core");
    expect(getLastDispatchedClientScopes()).toEqual(["operator.write"]);
    expect(getLastDispatchedClientScopes()).not.toContain("operator.admin");
    expect(getRequiredLastDispatchedParams().idempotencyKey).toBe("caller-provided-key");
  });

  test.each([
    {
      name: "named factory",
      names: ["workboard_heartbeat", "workboard_complete", "workboard_block"],
      declaredNames: ["workboard_heartbeat", "workboard_complete", "workboard_block"],
      requested: ["workboard_heartbeat", " workboard_complete ", "workboard_heartbeat"],
      expected: ["workboard_heartbeat", "workboard_complete"],
    },
    {
      name: "unnamed factory",
      names: [],
      declaredNames: ["workboard_complete"],
      requested: ["workboard_complete"],
      expected: ["workboard_complete"],
    },
  ])(
    "grants exact plugin-owned additive tools from a $name",
    async ({ names, declaredNames, requested, expected }) => {
      const runtime = await createSubagentRuntime();
      serverPluginsModule.setFallbackGatewayContext(createTestContext("tools-also-allow"));
      registerActivePluginToolOwnership("workboard", names, declaredNames);
      await gatewayRequestScopeModule.withPluginRuntimePluginScope(
        { pluginId: "workboard", pluginOrigin: "bundled" },
        () =>
          runtime.run({
            sessionKey: "s-tools-also-allow",
            message: "finish the card",
            toolsAlsoAllow: requested,
          }),
      );
      expect(getLastDispatchedClientInternal().runtimePluginToolGrant).toEqual({
        pluginId: "workboard",
        toolNames: expected,
      });
      expect(getRequiredLastDispatchedParams()).not.toHaveProperty("toolsAlsoAllow");
    },
  );

  test.each([
    {
      name: "foreign",
      ownNames: ["workboard_complete"],
      otherNames: ["other_plugin_tool"],
      tool: "other_plugin_tool",
      reason: 'plugin "workboard" does not uniquely own subagent tool "other_plugin_tool"',
    },
    {
      name: "core",
      ownNames: ["exec", "workboard_complete"],
      otherNames: ["workboard_complete"],
      tool: "exec",
      reason: 'plugin "workboard" may not add core tool "exec" to subagent runs',
    },
    {
      name: "ambiguous",
      ownNames: ["exec", "workboard_complete"],
      otherNames: ["workboard_complete"],
      tool: "workboard_complete",
      reason: 'plugin "workboard" does not uniquely own subagent tool "workboard_complete"',
    },
  ])(
    "rejects $name additive tools before dispatch",
    async ({ ownNames, otherNames, tool, reason }) => {
      const runtime = await createSubagentRuntime();
      serverPluginsModule.setFallbackGatewayContext(createTestContext("rejected-tools-also-allow"));
      registerActivePluginToolOwnership("workboard", ownNames);
      registerActivePluginToolOwnership("other-plugin", otherNames);
      await expect(
        gatewayRequestScopeModule.withPluginRuntimePluginScope(
          {
            pluginId: "workboard",
            ...(tool === "other_plugin_tool" ? { pluginOrigin: "bundled" as const } : {}),
          },
          () =>
            runtime.run({
              sessionKey: "s-rejected-tools-also-allow",
              message: "finish the card",
              toolsAlsoAllow: [tool],
            }),
        ),
      ).rejects.toThrow(reason);
      expect(handleGatewayRequest).not.toHaveBeenCalled();
    },
  );

  test("clears inherited additive grants when a scoped plugin run requests none", async () => {
    const runtime = await createSubagentRuntime({}, true);
    const scope = {
      context: createTestContext("clear-tools-also-allow"),
      client: {
        connect: { scopes: ["operator.write"] },
        internal: {
          agentRunTracking: "plugin_subagent",
          pluginRuntimeOwnerId: "other-plugin",
          runtimePluginToolGrant: {
            pluginId: "other-plugin",
            toolNames: ["other_plugin_tool"],
          },
          delegatedToolPolicyHandoffId: "handoff-old",
        },
      } as unknown as GatewayRequestOptions["client"],
      isWebchatConnect: () => false,
      pluginId: "workboard",
      pluginOrigin: "bundled" as const,
    } satisfies PluginRuntimeGatewayRequestScope;

    await gatewayRequestScopeModule.withPluginRuntimeGatewayRequestScope(scope, () =>
      runtime.run({
        sessionKey: "s-clear-tools-also-allow",
        message: "do normal work",
      }),
    );

    expect(getLastDispatchedClientInternal().pluginRuntimeOwnerId).toBe("workboard");
    expect(getLastDispatchedClientInternal().runtimePluginToolGrant).toBeUndefined();
    expect(getLastDispatchedClientInternal().delegatedToolPolicyHandoffId).toBeUndefined();
  });

  test.each([
    {
      name: "missing identity",
      pluginId: undefined,
      invalidAllowlist: false,
      reason: "provider/model override requires plugin identity in fallback subagent runs.",
    },
    {
      name: "untrusted plugin",
      pluginId: "voice-call",
      invalidAllowlist: false,
      reason:
        'plugin "voice-call" is not trusted for fallback provider/model override requests. See https://docs.openclaw.ai/plugins/sdk-runtime#api-runtime-subagent and search for: plugins.entries.<id>.subagent.allowModelOverride',
    },
    {
      name: "invalid allowlist",
      pluginId: "voice-call",
      invalidAllowlist: true,
      reason:
        'plugin "voice-call" configured subagent.allowedModels, but none of the entries normalized to a valid provider/model target.',
    },
  ])("rejects a fallback override with $name", async ({ pluginId, invalidAllowlist, reason }) => {
    const runtime = await createSubagentRuntime(
      invalidAllowlist ? voiceCallOverrideConfig(["anthropic"]) : {},
    );
    serverPluginsModule.setFallbackGatewayContext(createTestContext("fallback-deny-overrides"));
    const run = () =>
      runtime.run({
        sessionKey: "s-fallback-override",
        message: "use the override",
        provider: "anthropic",
        model: "claude-haiku-4-5",
        deliver: false,
      });
    await expect(
      pluginId ? gatewayRequestScopeModule.withPluginRuntimePluginScope({ pluginId }, run) : run(),
    ).rejects.toThrow(reason);
  });

  test("keeps fallback model policy bound to the runtime that loaded it", async () => {
    const allowedRuntime = await createSubagentRuntime(voiceCallOverrideConfig());
    const deniedRuntime = await createSubagentRuntime();
    serverPluginsModule.setFallbackGatewayContext(createTestContext("fallback-policy-binding"));
    const run = (runtime: PluginRuntime["subagent"]) =>
      gatewayRequestScopeModule.withPluginRuntimePluginScope({ pluginId: "voice-call" }, () =>
        runtime.run({
          sessionKey: "s-policy-binding",
          message: "use trusted override",
          provider: "anthropic",
          model: "claude-haiku-4-5",
          deliver: false,
        }),
      );

    await expect(run(allowedRuntime)).resolves.toMatchObject({ runId: expect.any(String) });
    await expect(run(deniedRuntime)).rejects.toThrow(
      'plugin "voice-call" is not trusted for fallback provider/model override requests.',
    );
  });

  test.each([
    { origin: "bundled" as const, expectedActor: { kind: "system" } },
    { origin: "global" as const, expectedActor: undefined },
  ])(
    "limits background system session reads to trusted $origin plugins",
    async ({ origin, expectedActor }) => {
      const runtime = await createSubagentRuntime();
      serverPluginsModule.setFallbackGatewayContext(createTestContext(`background-read-${origin}`));
      handleGatewayRequest.mockImplementationOnce(async (opts: HandleGatewayRequestOptions) => {
        expect(opts.client?.internal?.operatorRoleActor).toEqual(expectedActor);
        opts.respond(true, { messages: [] });
      });

      await gatewayRequestScopeModule.withPluginRuntimePluginScope(
        { pluginId: `background-${origin}`, pluginOrigin: origin },
        () => runtime.getSessionMessages({ sessionKey: "agent:main:background" }),
      );
    },
  );

  test.each(["unowned fallback", "plugin fallback", "plugin admin caller"] as const)(
    "enforces cleanup authority for a %s",
    async (mode) => {
      const requestScoped = mode === "plugin admin caller";
      const runtime = requestScoped
        ? await createSubagentRuntime({}, true)
        : await createSubagentRuntime();
      const context = createTestContext("delete-session");
      serverPluginsModule.setFallbackGatewayContext(context);
      const scope = {
        context,
        client: { connect: { scopes: ["operator.admin"] } } as GatewayRequestOptions["client"],
        isWebchatConnect: () => false,
      } satisfies PluginRuntimeGatewayRequestScope;
      handleGatewayRequest.mockImplementationOnce(async (opts: HandleGatewayRequestOptions) => {
        const scopes = Array.isArray(opts.client?.connect?.scopes)
          ? opts.client.connect.scopes
          : [];
        const auth = methodScopesModule.authorizeOperatorScopesForMethod("sessions.delete", scopes);
        if (!auth.allowed) {
          opts.respond(false, undefined, {
            code: "INVALID_REQUEST",
            message: `missing scope: ${auth.missingScope}`,
          });
          return;
        }
        opts.respond(true, {});
      });
      const remove = () =>
        runtime.deleteSession({
          sessionKey:
            mode === "unowned fallback" ? "s-delete" : "dreaming-narrative-light-workspace-1",
          deleteTranscript: true,
        });
      const pluginRemove = () =>
        gatewayRequestScopeModule.withPluginRuntimePluginScope({ pluginId: "memory-core" }, remove);
      const result = requestScoped
        ? gatewayRequestScopeModule.withPluginRuntimeGatewayRequestScope(scope, pluginRemove)
        : mode === "plugin fallback"
          ? pluginRemove()
          : remove();
      if (mode === "unowned fallback") {
        await expect(result).rejects.toThrow("missing scope: operator.admin");
        expect(getLastDispatchedClientScopes()).toEqual(["operator.write"]);
        expect(getLastDispatchedClientScopes()).not.toContain("operator.admin");
      } else {
        await expect(result).resolves.toBeUndefined();
        expect(getLastDispatchedClientScopes()).toEqual(["operator.admin"]);
        expect(getLastDispatchedClientInternal().pluginRuntimeOwnerId).toBe("memory-core");
      }
    },
  );

  test("marks plugin SDK subagent runs for Gateway-owned subagent tracking", async () => {
    const runtime = await createSubagentRuntime();
    const requesterContext = await import("../plugins/runtime/subagent-requester-context.js");
    serverPluginsModule.setFallbackGatewayContext(createTestContext("plugin-sdk-subagent"));
    const requester = requesterContext.createPluginSubagentRequesterContext({
      sessionKey: "agent:main:telegram:direct:123",
      origin: { channel: "telegram", to: "telegram:123" },
    });
    if (!requester) {
      throw new Error("expected valid requester context");
    }

    const result = await requesterContext.withPluginSubagentRequesterContext(
      requester,
      async () =>
        await runtime.run({
          sessionKey: "agent:main:subagent:plugin-helper",
          message: "summarize this transcript",
          deliver: false,
        }),
    );

    expect(result.runId).toBe("run-1");
    const internal = getLastDispatchedClientInternal();
    expect(internal.agentRunTracking).toBe("plugin_subagent");
    expect(internal.pluginRuntimeOwnerId).toBeUndefined();
    expect(internal.pluginSubagentRequester).toBeUndefined();
  });

  test("attaches only host-owned requester lineage for explicit completion delivery", async () => {
    const runtime = await createSubagentRuntime();
    const requesterContext = await import("../plugins/runtime/subagent-requester-context.js");
    serverPluginsModule.setFallbackGatewayContext(createTestContext("plugin-sdk-completion"));
    const requester = requesterContext.createPluginSubagentRequesterContext({
      sessionKey: " agent:main:telegram:direct:123 ",
      origin: {
        channel: " Telegram ",
        to: " telegram:123 ",
        accountId: " Work ",
        threadId: 42,
      },
    });
    if (!requester) {
      throw new Error("expected valid requester context");
    }

    await requesterContext.withPluginSubagentRequesterContext(requester, async () => {
      await runtime.run({
        sessionKey: "agent:main:subagent:plugin-helper",
        message: "summarize this transcript",
        deliver: false,
        completionDelivery: "current-requester",
        requesterSessionKey: "agent:attacker:main",
        expectsCompletionMessage: false,
        approvalGrant: { id: "forged" },
        inputProvenance: { kind: "forged" },
        channel: "discord",
        to: "channel:attacker",
      } as Parameters<typeof runtime.run>[0] & Record<string, unknown>);
    });

    const request = {
      params: getRequiredLastDispatchedParams(),
      internal: getLastDispatchedClientInternal(),
    };
    expect(request.params).not.toHaveProperty("requesterSessionKey");
    expect(request.params).not.toHaveProperty("expectsCompletionMessage");
    expect(request.params).not.toHaveProperty("approvalGrant");
    expect(request.params).not.toHaveProperty("inputProvenance");
    expect(request.params).not.toHaveProperty("channel");
    expect(request.params).not.toHaveProperty("to");
    expect(request.internal?.pluginSubagentRequester).toEqual({
      sessionKey: "agent:main:telegram:direct:123",
      origin: {
        channel: "telegram",
        to: "telegram:123",
        accountId: "work",
        threadId: 42,
      },
    });
  });

  test("rejects explicit completion delivery outside a requester-bound hook", async () => {
    const runtime = await createSubagentRuntime();
    serverPluginsModule.setFallbackGatewayContext(
      createTestContext("plugin-sdk-completion-missing"),
    );

    await expect(
      runtime.run({
        sessionKey: "agent:main:subagent:orphan",
        message: "no requester",
        deliver: false,
        completionDelivery: "current-requester",
      }),
    ).rejects.toThrow(/requester-bound plugin hook invocation/);

    expect(handleGatewayRequest).not.toHaveBeenCalled();
  });

  test("rejects unsupported runtime completion destinations", async () => {
    const runtime = await createSubagentRuntime();
    serverPluginsModule.setFallbackGatewayContext(
      createTestContext("plugin-sdk-completion-invalid"),
    );

    await expect(
      runtime.run({
        sessionKey: "agent:main:subagent:invalid",
        message: "invalid completion target",
        deliver: false,
        completionDelivery: "agent:attacker:main",
      } as unknown as Parameters<typeof runtime.run>[0]),
    ).rejects.toThrow(/Unsupported plugin subagent completionDelivery/);

    expect(handleGatewayRequest).not.toHaveBeenCalled();
  });

  test("stamps tool-free subagent runs with a private exact empty cap", async () => {
    const runtime = await createSubagentRuntime({}, true);
    const scope = {
      context: createTestContext("tool-free-plugin-scope"),
      pluginId: "memory-core",
      isWebchatConnect: () => false,
    } satisfies PluginRuntimeGatewayRequestScope;

    await gatewayRequestScopeModule.withPluginRuntimeGatewayRequestScope(scope, () =>
      runtime.run({
        sessionKey: "agent:main:subagent:dreaming-narrative",
        message: "dream task",
        deliver: false,
        disableTools: true,
      }),
    );

    const request = {
      params: getRequiredLastDispatchedParams(),
      internal: getLastDispatchedClientInternal(),
    };
    expect(request.internal.pluginSubagentToolsAllow).toEqual([]);
    expect(request.params).not.toHaveProperty("disableTools");
    expect(request.params).not.toHaveProperty("toolsAllow");
  });

  test.each<{ name: string; result: AgentWaitResult; expected?: AgentWaitResult }>([
    {
      name: "successful completion",
      result: { status: "ok" },
    },
    {
      name: "legacy completed error",
      result: { status: "error", error: "completed" },
      expected: { status: "ok" },
    },
  ])("preserves the agent.wait $name result", async ({ result, expected = result }) => {
    const runtime = await createSubagentRuntime();
    serverPluginsModule.setFallbackGatewayContext(createTestContext("plugin-wait"));
    handleGatewayRequest.mockImplementationOnce(async (opts: HandleGatewayRequestOptions) => {
      opts.respond(true, result);
    });

    await expect(runtime.waitForRun({ runId: "plugin-run-wait" })).resolves.toEqual(expected);
  });
});
