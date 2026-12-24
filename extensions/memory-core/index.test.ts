import assert from "node:assert/strict";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { OpenClawPluginApi, OpenClawPluginService } from "openclaw/plugin-sdk/core";
import type { AnyAgentTool } from "openclaw/plugin-sdk/memory-core-host-runtime-core";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { Value } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { buildMemoryFlushPlan } from "./src/flush-plan.js";
import { buildMemoryPromptSection } from "./src/memory-tool-contract.js";
import { getMemoryManagerLifecycle, markMemoryIndexingLive } from "./src/memory/lifecycle.js";
import type { MemoryCoreRuntimeHost } from "./src/memory/runtime-host.js";
import * as intents from "./src/standing-intents.js";

const closeAllMemorySearchManagersMock = vi.hoisted(() => vi.fn(async () => {}));
const getMemorySearchManagerMock = vi.hoisted(() => vi.fn(async () => ({ manager: null })));
const readForWrite = vi.hoisted(() => vi.fn());
const historyLoaded = vi.hoisted(() => vi.fn());
const admitHistory = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("openclaw/plugin-sdk/memory-host-search", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/memory-host-search")>()),
  admitMemoryHistoryImport: admitHistory,
}));
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
vi.mock("openclaw/plugin-sdk/config-mutation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/config-mutation")>()),
  readConfigFileSnapshotForWrite: readForWrite,
}));
const authorizeSearchHitsMock = vi.hoisted(() => vi.fn(async ({ hits }) => hits));
const createMemoryRuntimeMock = vi.hoisted(() =>
  vi.fn((_host: MemoryCoreRuntimeHost = {}) => ({
    authorizeSearchHits: authorizeSearchHitsMock,
    getMemorySearchManager: getMemorySearchManagerMock,
  })),
);

// mock-isolation: Keep the lazy manager engine outside registration tests.
vi.mock("./src/runtime-provider.js", () => ({
  createMemoryRuntime: createMemoryRuntimeMock,
}));
// mock-isolation: Observe manager cleanup; the real close skips managers this test never loaded.
vi.mock("./src/memory/manager-runtime-loader.js", () => ({
  closeAllMemorySearchManagers: closeAllMemorySearchManagersMock,
}));

// mock-isolation: Observe optional history-module evaluation without opening session storage.
vi.mock("./src/memory/manager-session-corpus.js", () => {
  historyLoaded();
  return {
    listMemorySessionCorpusEntries: async () => [],
    readMemorySessionSource: async () => null,
  };
});

import plugin from "./index.js";

const hostRuntime = {
  llm: { acquireLocalService: async () => undefined },
  state: {
    openKeyedStore: vi.fn(() => {
      throw new Error("Registration must not open a state store");
    }),
  },
} as unknown as OpenClawPluginApi["runtime"];

function hostRuntimeWithConfig(current: () => OpenClawConfig) {
  return createPluginRuntimeMock({
    ...hostRuntime,
    config: { ...hostRuntime.config, current },
  });
}

type ApiOptions = Parameters<typeof createTestPluginApi>[0];

function captureCapability(
  overrides: ApiOptions = {},
  configure?: (api: OpenClawPluginApi) => void,
) {
  const registerTool = vi.fn<OpenClawPluginApi["registerTool"]>();
  const registerMemoryCapability = vi.fn<OpenClawPluginApi["registerMemoryCapability"]>();
  const services: OpenClawPluginService[] = [];
  const backgroundTasks: unknown[] = [];
  const disposals: Array<() => void | Promise<void>> = [];
  const api = createTestPluginApi({
    id: "memory-core",
    runtime: hostRuntime,
    registerTool,
    registerService(service) {
      if (service.id === "memory-core-index") {
        assert(
          service.apiVersion !== 2 && service.apiVersion !== 3,
          "Unexpected scheduled service",
        );
        services.push(service);
      }
    },
    ...overrides,
    registerMemoryCapability,
  });
  api.lifecycle.runInBackgroundContext = (run) => {
    const task = run();
    backgroundTasks.push(task);
    return task;
  };
  api.lifecycle.onDispose = (callback) => {
    disposals.push(callback);
    return () => {};
  };
  configure?.(api);
  plugin.register(api);
  const captured = registerMemoryCapability.mock.calls[0]?.[0];
  assert(captured?.promptBuilder && captured.runtime, "Expected memory capability");
  return {
    promptBuilder: captured.promptBuilder,
    workspacePromptBuilder: captured.workspacePromptBuilder,
    runtime: captured.runtime,
    tools: registerTool.mock.calls,
    services,
    backgroundTasks,
    disposals,
    context: { config: api.config, stateDir: "unused", logger: api.logger },
  };
}

function captureMemoryModelContract(initialConfig: OpenClawConfig) {
  const { promptBuilder, tools } = captureCapability({
    config: initialConfig,
    runtime: hostRuntimeWithConfig(() => initialConfig),
  });
  const create = (name: string) => {
    const factory = tools.find(([, options]) => options?.names?.includes(name))?.[0];
    assert(typeof factory === "function", `Missing tool factory: ${name}`);
    const tool = factory({
      agentId: "main",
      config: initialConfig,
      getRuntimeConfig: () => initialConfig,
    });
    assert(tool && !Array.isArray(tool), `Expected one tool: ${name}`);
    return tool;
  };
  return { search: create("memory_search"), get: create("memory_get"), promptBuilder };
}

function indexConfig(memory?: string): OpenClawConfig {
  return {
    agents: { entries: { main: {}, research: {} } },
    ...(memory ? { plugins: { slots: { memory } } } : {}),
  };
}

describe("buildPromptSection", () => {
  it("prepares explicitly owned memory tools without resolving the system agent", () => {
    let systemAgentReads = 0;
    const defaults = {
      get systemAgent() {
        systemAgentReads += 1;
        return { agentId: "unrelated" };
      },
    };
    const config: OpenClawConfig = { agents: { defaults, entries: { main: {}, unrelated: {} } } };
    const { search, get, promptBuilder } = captureMemoryModelContract(config);
    expect(search.description).toContain("MEMORY.md");
    expect(get.description).toContain("MEMORY.md");
    expect(
      promptBuilder({ availableTools: new Set(["memory_search", "memory_get"]), agentId: "main" }),
    ).toContain("## Memory Recall");
    expect(systemAgentReads).toBe(0);
  });

  it.each([true, false])(
    "adds only safe project write guidance with search enabled=%s",
    (enabled) => {
      const config: OpenClawConfig = {
        agents: { entries: { main: {} } },
        memory: { search: { enabled } },
      };
      const { workspacePromptBuilder } = captureCapability({
        config,
        runtime: hostRuntimeWithConfig(() => config),
      });
      assert(workspacePromptBuilder);
      const prompt = (projectKey?: string) =>
        workspacePromptBuilder({
          availableTools: new Set(["memory_search", "memory_get"]),
          agentId: "main",
          projectKey,
        }).join("\n");

      expect(prompt("github.com/OpenClaw/OpenClaw")).toContain(
        "<!-- project: github.com/OpenClaw/OpenClaw -->",
      );
      for (const projectKey of [undefined, "path:/tmp/unsafe-->note", "path:/tmp/a\nb"]) {
        expect(prompt(projectKey)).not.toContain("<!-- project:");
      }
    },
  );

  it.each([
    [["memory_search", "memory_get"], undefined],
    [["memory_search"], undefined],
    [["memory_get"], undefined],
    [["memory_search"], "off"],
  ] as const)("guides recall using %j with citations=%s", (tools, citationsMode) => {
    const result = buildMemoryPromptSection({ availableTools: new Set(tools), citationsMode });
    expect(result[1]).toContain(tools[0]);
    expect(result[1]).toContain(
      tools[0] === "memory_search" ? "absent from this turn" : "not in this turn",
    );
    expect(result[1]).toContain(
      tools[0] === "memory_search"
        ? "supplied context or the task's files answer it"
        : "supplied context fully answers",
    );
    const { search, get } = captureMemoryModelContract({
      agents: { entries: { main: {} } },
      memory: { citations: citationsMode },
    });
    for (const tool of [search, get]) {
      expect(tool.description).toContain("say you checked");
      expect(tool.description).toContain(
        citationsMode === "off"
          ? "Citations are disabled"
          : "Citations: include Source: <path#line>",
      );
    }
    expect(search.description).toContain("only the needed lines of file hits");
    expect(search.description).toContain(
      "use `corpus=all` only when compiled wiki supplements are needed",
    );
    if (tools[0] === "memory_get") {
      expect(result[1]).not.toContain("run memory_search");
    }
    expect(result.join("\n").includes("Citations are disabled")).toBe(citationsMode === "off");
    expect(result.at(-1)).toBe("");
  });

  it("defers session recall recipes without changing definitions with turn availability", () => {
    const { search, get } = captureMemoryModelContract({
      agents: { entries: { main: {} } },
    });
    for (const tool of [search, get]) {
      expect(tool.description).toContain("if available use sessions_search");
      expect(tool.description).toContain("then sessions_history");
      expect(tool.description).toContain("returned sessionKey, messageId, and sessionId");
      expect(tool.description).toContain("Without history, hits are snippets only");
      expect(tool.description).toContain("Search line numbers are not history offsets");
      expect(tool.description).toContain("never read raw transcript files");
      expect(tool.description).toContain("top-level warning or action guidance");
      expect(tool.description).toContain("disabled=true, or stale=true");
    }
  });

  it.each([
    { label: "base files", extraPaths: [], sessions: false },
    { label: "configured extra paths", extraPaths: ["notes"], sessions: false },
    { label: "session transcripts", extraPaths: [], sessions: true },
  ])("describes the configured memory sources for $label", (sourceCase) => {
    const search = {
      sources: sourceCase.sessions ? ["memory", "sessions"] : ["memory"],
      ...(sourceCase.sessions ? { experimental: { sessionMemory: true } } : {}),
    };
    const config = {
      agents: { entries: { main: { memory: { search } } } },
      memory: { search: { provider: "none", extraPaths: sourceCase.extraPaths } },
    } as OpenClawConfig;
    const lazy = captureMemoryModelContract(config);
    for (const text of [lazy.search.description, lazy.get.description]) {
      expect(text).toContain("MEMORY.md, USER.md");
      expect(text).toContain("recursively under memory/");
      expect(text).toContain("Report recall as partial");
      expect(text.includes("configured extra paths")).toBe(sourceCase.extraPaths.length > 0);
    }
    const defaultSearchScope = lazy.search.description.split(". ", 1)[0] ?? "";
    expect(defaultSearchScope.includes("indexed session transcripts")).toBe(sourceCase.sessions);
    expect(lazy.get.description).not.toContain("indexed session transcripts");
    expect(lazy.get.description).toContain("status=ok");
    expect(lazy.get.description).toContain("status=not_found");
  });
});

describe("memory-core plugin runtime registration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("keeps history import unloaded until a history capability is used", async () => {
    const runtime = await import("./runtime-api.js");
    expect(historyLoaded).not.toHaveBeenCalled();
    await runtime.listMemorySessionCorpusEntries({ config: {}, agentId: "main" });
    expect(historyLoaded).toHaveBeenCalledOnce();
  });

  it("guides file writes without loading search config", () => {
    const current = vi.fn(() => {
      throw new Error("runtime config must remain lazy");
    });
    const { promptBuilder, workspacePromptBuilder } = captureCapability({
      runtime: hostRuntimeWithConfig(current),
    });

    expect(promptBuilder({ availableTools: new Set() })).toStrictEqual([]);
    assert(workspacePromptBuilder);
    const readOnly = workspacePromptBuilder({ availableTools: new Set(["read"]) }).join("\n");
    expect(readOnly).toContain("MEMORY.md only in direct chats");
    expect(readOnly).not.toContain("memory/YYYY-MM-DD.md");
    const correction = "corrects or replaces a saved workspace fact";
    expect(readOnly).not.toContain(correction);
    for (const tool of ["write", "edit", "apply_patch"]) {
      const writable = workspacePromptBuilder({ availableTools: new Set([tool]) }).join("\n");
      expect(writable).toContain(correction);
      expect(writable).toContain("update only the matching entry");
      expect(writable).toContain("unless they ask you not to store the change");
      expect(writable).toContain("after the write succeeds");
      expect(writable).toContain("If you cannot save the change, say so");
    }
    const prompt = workspacePromptBuilder({
      availableTools: new Set(["write", "memory_search"]),
    }).join("\n");
    expect(prompt).toContain("memory/YYYY-MM-DD.md");
    expect(prompt).toContain("MEMORY.md only in direct chats");
    expect(prompt).not.toContain("memory_search");
    expect(prompt).not.toContain("personal_instructions");
    expect(prompt).toContain(
      "On a single-user Gateway, keep current preferences in USER.md and record preference changes in the daily note.",
    );
    expect(prompt).toContain("keep individual preferences out of them");
    for (const availableTools of [
      new Set(["personal_instructions"]),
      new Set(["personal_instructions", "write"]),
    ]) {
      const personal = workspacePromptBuilder({ availableTools }).join("\n");
      expect(personal).toContain("use personal_instructions");
      expect(personal).toContain("set with the returned hash");
      expect(personal.includes("memory/YYYY-MM-DD.md")).toBe(availableTools.has("write"));
    }
    expect(current).not.toHaveBeenCalled();
  });

  it("matches intents against the native chat rather than a routed topic id", async () => {
    const match = vi.spyOn(intents, "matchStandingIntents").mockResolvedValue([]);
    onTestFinished(() => match.mockRestore());
    const on = vi.fn<OpenClawPluginApi["on"]>();
    captureCapability({ on });
    const hook = on.mock.calls.find(([name]) => name === "before_prompt_build")?.[1];
    assert(hook, "Expected standing-intent prompt hook");
    const context = { trigger: "user", agentId: "main", sessionKey: "agent:main:main" };
    const identity = { chatId: "chat", channelId: "chat:topic:3" };
    const hookInvocation = { assertActive() {} };
    await Reflect.apply(hook, undefined, [
      { prompt: "release", messages: [] },
      { ...context, ...identity, hookInvocation },
    ]);
    expect(match).toHaveBeenCalledWith(expect.objectContaining({ channel: "chat" }));
  });

  it("keeps intent definitions stable and prepares integer arguments for validation", () => {
    const warn = vi.fn();
    const logger = { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn };
    const { tools } = captureCapability({ config: {}, logger });
    const factory = tools.find(([, options]) => options?.names?.includes("intent"))?.[0];
    assert(factory && "contextVersion" in factory, "Expected v2 intent factory");
    expect(factory.contextVersion).toBe(2);
    const intentFactory = (ctx: { config?: OpenClawConfig }) =>
      factory.create({ ...ctx, assertInvocationCurrent: () => {} });
    expect(intentFactory({})).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("runtime config is unavailable"));
    const ownerTool = intentFactory({ config: {} }) as AnyAgentTool;
    expect(ownerTool).toMatchObject({ name: "intent" });
    const next = intentFactory({ config: {} }) as AnyAgentTool;
    expect(next.description).toBe(ownerTool.description);
    expect(next.parameters).toBe(ownerTool.parameters);
    expect(next.execute).not.toBe(ownerTool.execute);
    const args = { action: "create", maxFires: "3", cooldownSeconds: "0" };
    const prepared = ownerTool.prepareArguments?.(args);
    expect(prepared).toEqual({ action: "create", maxFires: 3, cooldownSeconds: 0 });
    expect(Value.Check(ownerTool.parameters, prepared)).toBe(true);
    const invalid = () => ownerTool.prepareArguments?.({ action: "create", maxFires: "0" });
    expect(invalid).toThrow("maxFires must be a positive integer");
    expect(ownerTool.description).toContain("system injects the reminder automatically");
    expect(ownerTool.description).toContain("Use scheduled tasks for time-based reminders");
    expect(ownerTool.description).not.toMatch(/\b(?:cron|automations)\b/u);
    expect(ownerTool.parameters).not.toHaveProperty("properties.channelScope");
    expect(ownerTool.parameters).toHaveProperty("properties.scope.default", "channel");
    expect(ownerTool.parameters).toHaveProperty("properties.senderScope.default", "sender");
  });

  it.each([false, true])(
    "preserves the accepted selection when a switch is rejected (history: %s)",
    async (history) => {
      const registerGatewayMethod = vi.fn();
      const workspace = tempDirs.make("memory-import-");
      const runtime = createPluginRuntimeMock();
      vi.mocked(runtime.agent.resolveAgentWorkspaceDir).mockReturnValue(workspace);
      captureCapability({ config: indexConfig("memory-core"), runtime, registerGatewayMethod });
      const start = registerGatewayMethod.mock.calls.find(
        ([name]) => name === "memory.knowledgeImport.start",
      )?.[1];
      const saved: OpenClawConfig = {
        ...indexConfig("memory-core"),
        memory: {
          search: {
            sources: history ? ["sessions"] : ["memory"],
            rememberAcrossConversations: false,
            experimental: { sessionMemory: history },
          },
        },
      };
      const mutation = vi.mocked(runtime.config.mutateConfigFile);
      const defaultMutation = mutation.getMockImplementation()!;
      let committed: OpenClawConfig | undefined;
      mutation.mockImplementation(async (params) => {
        const result = await defaultMutation(params);
        const draft = structuredClone(saved);
        await params.mutate(draft, { snapshot: result.snapshot, previousHash: "saved" });
        committed = draft;
        return { ...result, nextConfig: draft };
      });
      readForWrite.mockResolvedValue({
        snapshot: {
          valid: true,
          hash: "saved",
          runtimeConfig: saved,
        },
      });
      const respond = vi.fn();
      const request = () =>
        start({
          context: {
            getRuntimeConfig: () => ({ gateway: { reload: { mode: "off" } } }),
            configRevisionProjector: { projectRawHash: (hash: string) => hash },
          },
          params: { baseHash: "saved" },
          respond,
        });
      await request();
      expect(runtime.agent.resolveAgentWorkspaceDir).toHaveBeenCalledWith(saved, "main");
      expect(admitHistory).toHaveBeenCalledWith({
        requestId: expect.any(String),
        agentIds: history ? ["main", "research"] : [],
        initialAgentIds: ["main", "research"],
        initialPrivateHistoryAgentIds: [],
      });
      expect(runtime.config.mutateConfigFile).toHaveBeenCalledWith({
        baseHash: "saved",
        afterWrite: { mode: "auto" },
        mutate: expect.any(Function),
      });
      expect(respond).toHaveBeenCalledWith(true, { blocked: null });
      expect(committed?.plugins?.slots?.memory).toBe("knowledge");
      const accepted = committed;
      mutation.mockRejectedValueOnce(new Error("Config changed"));
      await expect(request()).rejects.toThrow("Config changed");
      expect(admitHistory).toHaveBeenCalledTimes(1);
      expect(committed).toBe(accepted);
      admitHistory.mockRejectedValueOnce(new Error("History source unavailable"));
      await expect(request()).rejects.toThrow("History source unavailable");
      expect(committed).toBe(accepted);
      expect(respond).toHaveBeenCalledTimes(1);
    },
  );

  it("leaves cold-start indexing demand-driven until a manager has run", async () => {
    const config = indexConfig("memory-core");
    const {
      services: [service],
      backgroundTasks,
      context,
    } = captureCapability({ config });
    assert(service, "Expected the memory index service");
    await service.start(context);
    expect(backgroundTasks).toEqual([]);
    expect(getMemorySearchManagerMock).not.toHaveBeenCalled();

    markMemoryIndexingLive("main");
    markMemoryIndexingLive("research");
    await service.stop?.(context);
    await service.start(context);
    await Promise.all(backgroundTasks);
    expect(getMemorySearchManagerMock.mock.calls).toEqual([
      [{ cfg: config, agentId: "main" }],
      [{ cfg: config, agentId: "research" }],
    ]);
  });

  it.each(["full", "discovery", "memory-backend"] as const)(
    "keeps Knowledge workspace features separate from a passive provider (%s)",
    (registrationMode) => {
      const registerMemoryCapability = vi.fn<OpenClawPluginApi["registerMemoryCapability"]>();
      const registerGatewayMethod = vi.fn<OpenClawPluginApi["registerGatewayMethod"]>();
      const registerCli = vi.fn();
      const registerService = vi.fn<OpenClawPluginApi["registerService"]>();
      plugin.register(
        createTestPluginApi({
          id: "memory-core",
          runtime: hostRuntime,
          config: indexConfig("knowledge"),
          registerGatewayMethod,
          registerCli,
          registerService,
          registrationMode,
          registerMemoryCapability,
        }),
      );
      if (registrationMode === "memory-backend") {
        expect(registerMemoryCapability).toHaveBeenCalledOnce();
        expect(registerMemoryCapability.mock.calls[0]?.[0].runtime).toBeDefined();
        expect(registerMemoryCapability.mock.calls[0]?.[0].workspacePromptBuilder).toBeUndefined();
        expect(registerGatewayMethod).not.toHaveBeenCalled();
        expect(registerService).not.toHaveBeenCalled();
        expect(registerCli).not.toHaveBeenCalled();
        return;
      }
      if (registrationMode === "discovery") {
        expect(registerMemoryCapability).not.toHaveBeenCalled();
        expect(registerGatewayMethod).not.toHaveBeenCalled();
        expect(registerService).not.toHaveBeenCalled();
        expect(registerCli).toHaveBeenCalledOnce();
        return;
      }
      expect(registerGatewayMethod.mock.calls.map(([name]) => name).toSorted()).toEqual([
        "memory.sessionBackfill.apply",
        "memory.sessionBackfill.apply.markdown",
        "memory.sessionBackfill.apply.markdown.owner",
        "memory.sessionBackfill.apply.owner",
        "memory.sessionBackfill.preview",
        "memory.sessionBackfill.preview.markdown",
        "memory.sessionBackfill.preview.markdown.owner",
        "memory.sessionBackfill.preview.owner",
        "memory.sessionBackfill.rollback",
        "memory.sessionBackfill.rollback.markdown",
        "memory.sessionBackfill.rollback.markdown.owner",
        "memory.sessionBackfill.rollback.owner",
      ]);
      expect(registerService.mock.calls.map(([service]) => service.id)).toEqual([
        "memory-core-standing-intents",
      ]);
      expect(registerCli).toHaveBeenCalledOnce();
      expect(registerMemoryCapability).not.toHaveBeenCalled();
    },
  );

  it.each([
    { cleanupOwner: "stop", cleanupFails: false },
    { cleanupOwner: "stop", cleanupFails: true },
    { cleanupOwner: "dispose", cleanupFails: false },
    { cleanupOwner: "dispose", cleanupFails: true },
  ])(
    "drains managers after tracked activation rejects ($cleanupOwner, cleanup failure: $cleanupFails)",
    async ({ cleanupOwner, cleanupFails }) => {
      markMemoryIndexingLive("main");
      const activationFailure = new Error("plugin retired after activation");
      const cleanupFailure = new Error("memory manager cleanup failed");
      const config = indexConfig();
      const lifecycle = getMemoryManagerLifecycle();
      const previousPrepare = lifecycle.prepare;
      const previousReload = lifecycle.reload;
      const drain = vi.fn(async () => ({ errors: cleanupFails ? [cleanupFailure] : [] }));
      lifecycle.prepare = () => drain;
      if (cleanupFails) {
        closeAllMemorySearchManagersMock.mockRejectedValueOnce(cleanupFailure);
      }
      function runInBackgroundContext<T>(run: () => T): T;
      function runInBackgroundContext(run: () => unknown) {
        const result = run();
        if (!(result instanceof Promise)) {
          return result;
        }
        const tracked = result.then(() => {
          throw activationFailure;
        });
        void tracked.catch(() => {});
        return tracked;
      }
      try {
        const {
          services: [service],
          disposals,
          context,
        } = captureCapability({ config }, (api) => {
          api.lifecycle.runInBackgroundContext = runInBackgroundContext;
        });
        assert(service?.stop && disposals.length, "Expected memory index cleanup owners");
        const stop = service.stop.bind(service);
        await service.start(context);
        const failures: unknown[] = [];
        for (const cleanup of cleanupOwner === "stop"
          ? [() => stop(context)]
          : disposals.toReversed()) {
          try {
            await cleanup();
          } catch (error) {
            failures.push(error);
          }
        }
        const failure = failures.length === 1 ? failures[0] : new AggregateError(failures);
        const leaves = (error: unknown): unknown[] =>
          error instanceof AggregateError ? error.errors.flatMap(leaves) : [error];
        if (cleanupFails) {
          expect(leaves(failure)).toEqual([activationFailure, cleanupFailure]);
        } else {
          expect(failure).toBe(activationFailure);
        }
        expect(
          cleanupOwner === "stop" ? closeAllMemorySearchManagersMock : drain,
        ).toHaveBeenCalledOnce();
      } finally {
        lifecycle.prepare = previousPrepare;
        lifecycle.reload = previousReload;
        closeAllMemorySearchManagersMock.mockReset();
      }
    },
  );

  it("closes index managers without first-loading the runtime provider", async () => {
    const {
      services: [service],
      context,
    } = captureCapability({ config: indexConfig() });
    assert(service?.stop, "Expected memory index cleanup owner");
    await service.start(context);
    createMemoryRuntimeMock.mockClear();
    await service.stop(context);
    expect(closeAllMemorySearchManagersMock).toHaveBeenCalledOnce();
    expect(createMemoryRuntimeMock).not.toHaveBeenCalled();
  });

  it("defers nested host runtime access until the injected operation runs", async () => {
    const acquireLocalService = vi.fn(async () => undefined);
    const openKeyedStore = vi.fn(() => ({}));
    const llmGetter = vi.fn(() => ({ acquireLocalService }));
    const stateGetter = vi.fn(() => ({ openKeyedStore }));
    const host = Object.defineProperties(
      {},
      {
        llm: { configurable: true, enumerable: true, get: llmGetter },
        state: { configurable: true, enumerable: true, get: stateGetter },
      },
    ) as OpenClawPluginApi["runtime"];
    const { runtime } = captureCapability({ runtime: host });

    expect(llmGetter).not.toHaveBeenCalled();
    expect(stateGetter).not.toHaveBeenCalled();
    await runtime?.getMemorySearchManager({ cfg: {}, agentId: "main" });
    expect(llmGetter).not.toHaveBeenCalled();
    expect(stateGetter).not.toHaveBeenCalled();
    const injectedHost = createMemoryRuntimeMock.mock.calls.at(-1)?.[0];
    if (!injectedHost?.acquireLocalService || !injectedHost.openKeyedStore) {
      throw new Error("expected memory-core host operations");
    }

    const target: Parameters<OpenClawPluginApi["runtime"]["llm"]["acquireLocalService"]>[0] = {
      providerId: "local",
      baseUrl: "http://127.0.0.1:11434",
      onReadinessWait: vi.fn(),
    };
    await injectedHost.acquireLocalService(target);
    const storeOptions = { namespace: "lazy-host", maxEntries: 1 };
    injectedHost.openKeyedStore(storeOptions);

    expect(llmGetter).toHaveBeenCalledOnce();
    expect(acquireLocalService).toHaveBeenCalledWith(target);
    expect(stateGetter).toHaveBeenCalledOnce();
    expect(openKeyedStore).toHaveBeenCalledWith(storeOptions);
  });

  it("forwards search-hit authorization through the registered memory runtime", async () => {
    const { runtime } = captureCapability();
    const hits = [
      {
        source: "sessions" as const,
        path: "sessions/private.jsonl",
        startLine: 1,
        endLine: 1,
        score: 1,
        snippet: "private",
      },
    ];

    const params = {
      cfg: {},
      agentId: "main",
      requesterSessionKey: "agent:main:voice:15550001234",
      sandboxed: false,
      hits,
    };
    await expect(runtime.authorizeSearchHits?.(params)).resolves.toEqual(hits);
    expect(authorizeSearchHitsMock).toHaveBeenCalledWith(params);
  });
});

describe("buildMemoryFlushPlan", () => {
  const cfg: OpenClawConfig = {
    agents: { defaults: { userTimezone: "America/New_York" } },
  };
  const configuredFlush = (
    memoryFlush: NonNullable<
      NonNullable<NonNullable<OpenClawConfig["agents"]>["defaults"]>["compaction"]
    >["memoryFlush"],
  ) => buildMemoryFlushPlan({ cfg: { agents: { defaults: { compaction: { memoryFlush } } } } });

  it("replaces YYYY-MM-DD using user timezone and appends current time", () => {
    const plan = buildMemoryFlushPlan({
      cfg,
      nowMs: Date.UTC(2026, 1, 16, 15, 0, 0),
    });

    expect(plan?.prompt).toContain("memory/2026-02-16.md");
    expect(plan?.prompt).toContain(
      "Current time: Monday, February 16th, 2026 - 10:00 AM (America/New_York)",
    );
    expect(plan?.prompt).toContain("Reference UTC: 2026-02-16 15:00 UTC");
    expect(plan?.relativePath).toBe("memory/2026-02-16.md");
    expect((plan?.prompt.match(/Current time:/g) ?? []).length).toBe(1);
  });

  it("defaults to safe prompts and gating values", () => {
    const plan = buildMemoryFlushPlan();
    expect(plan).toMatchObject({
      softThresholdTokens: 4000,
      forceFlushTranscriptBytes: 2 * 1024 * 1024,
    });
    expect(plan?.prompt).toContain("MEMORY.md");
    expect(plan?.systemPrompt).toContain("MEMORY.md");
    expect(plan?.prompt).toMatch(/APPEND/i);
    expect(plan?.prompt).toContain("do not overwrite");
    expect(plan?.prompt).toContain("timestamped variant");
    expect(plan?.prompt).toMatch(/memory\/\d{4}-\d{2}-\d{2}\.md/);
  });

  it("respects disable flag", () => {
    expect(configuredFlush({ enabled: false })).toBeNull();
  });

  it.each([
    [
      { softThresholdTokens: -100 },
      { softThresholdTokens: 4000, forceFlushTranscriptBytes: 2 * 1024 * 1024 },
    ],
    [{ forceFlushTranscriptBytes: "3mb" }, { forceFlushTranscriptBytes: 3 * 1024 * 1024 }],
  ])("resolves memory flush override %j", (config, expected) => {
    expect(configuredFlush(config)).toMatchObject(expected);
  });
});
