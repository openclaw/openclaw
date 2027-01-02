import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expectDefined } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MemorySearchManager } from "../../../packages/memory-host-sdk/src/host/search-manager.types.js";
import { resolveDefaultAgentId } from "../../agents/agent-scope.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  acquireGatewayLock,
  readLockPayloadSync,
  resolveGatewayLockPaths,
} from "../../infra/gateway-lock.js";
import {
  readMemorySearchManagerStatus,
  type MemoryProviderStatus,
  type MemorySearchResult,
} from "../../memory-host-sdk/host/types.js";
import {
  createPluginStateKeyedStore,
  type OpenKeyedStoreOptions,
  type PluginStateKeyedStore,
} from "../../plugin-state/plugin-state-store.js";
import { PluginInstance } from "../../plugins/plugin-instance.js";
import type {
  MemoryPluginRuntime,
  RegisteredMemorySearchManager,
} from "../../plugins/registry-contribution-types.js";
import { createDeferredCore } from "../../shared/deferred.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import type { GatewayRequestContext, RespondFn } from "./types.js";

const getActiveMemorySearchManagerCore = vi.hoisted(() => vi.fn());
const resolveActiveMemoryBackendConfig = vi.hoisted(() => vi.fn());
const isActiveMemoryProviderNative = vi.hoisted(() => vi.fn());

vi.mock("../../plugins/memory-runtime.js", () => ({
  getActiveMemorySearchManagerCore,
  isActiveMemoryProviderNative,
  resolveActiveMemoryBackendConfig,
}));
vi.mock("../../agents/agent-scope.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/agent-scope.js")>();
  return { ...actual, resolveDefaultAgentId: vi.fn(actual.resolveDefaultAgentId) };
});

import { memorySearchHandlers } from "./memory-search.js";

let testState: OpenClawTestState;
const { createMemoryRuntime: createCliMemoryRuntime } = await vi.importActual<{
  createMemoryRuntime: (host: object) => {
    searchForCli: NonNullable<MemoryPluginRuntime["searchForCli"]>;
  };
}>("../../../extensions/memory-core/runtime-api.js");
const searchForCli = createCliMemoryRuntime({}).searchForCli;

function createConfig(workspaceDir: string): OpenClawConfig {
  return {
    memory: {
      search: {
        provider: "none",
        query: { minScore: 0 },
      },
    },
    agents: {
      defaults: { workspace: workspaceDir },
      entries: { main: {} },
    },
  };
}

async function invokeMemorySearch(
  params: unknown,
  cfg: OpenClawConfig,
  method = "memory.search",
  hasCurrentClientAuthority = () => true,
  respond = vi.fn(),
) {
  await expectDefined(
    memorySearchHandlers[method],
    'memorySearchHandlers["memory.search"] test invariant',
  )({
    req: { id: "memory-search-test" } as never,
    params: params as never,
    respond: respond as unknown as RespondFn,
    context: { getRuntimeConfig: () => cfg } as unknown as GatewayRequestContext,
    hasCurrentClientAuthority,
    client: null,
    isWebchatConnect: () => false,
  });
  return respond;
}

function createStubManager() {
  return {
    search: vi.fn<
      import("../../../packages/memory-host-sdk/src/host/search-manager.types.js").MemorySearchManager["search"]
    >(async () => []),
    status: vi.fn((): MemoryProviderStatus => ({
      backend: "builtin" as const,
      provider: "none",
      dirty: false,
      custom: { searchMode: "fts-only" },
    })),
    close: vi.fn(async () => undefined),
  };
}

async function expectSearchRetrievalBudget(
  maxRequests: number,
  readDiagnostics: () => Promise<unknown>,
  search: () => Promise<void>,
) {
  const tasks = channel("openclaw.worker.task");
  let requests = 0;
  const observe = (event: unknown) => {
    if (
      isRecord(event) &&
      typeof event.worker === "string" &&
      /(?:manager|memory)-search\.worker\.(?:js|ts)$/.test(event.worker)
    ) {
      requests += 1;
    }
  };
  tasks.subscribe(observe);
  try {
    await readDiagnostics();
    expect(requests, "the real status worker must be observable").toBeGreaterThan(0);
    requests = 0;
    await search();
    expect
      .soft(requests, "warm keyword search retrieval requests")
      .toBeLessThanOrEqual(maxRequests);
  } finally {
    tasks.unsubscribe(observe);
  }
}

describe("memory.search gateway method", () => {
  beforeEach(async () => {
    testState = await createOpenClawTestState({
      label: "gateway-memory-search",
      layout: "state-only",
    });
    setRuntimeConfigSnapshot({});
    getActiveMemorySearchManagerCore.mockReset();
    resolveActiveMemoryBackendConfig.mockReset().mockReturnValue({ backend: "builtin" });
    isActiveMemoryProviderNative.mockReset().mockReturnValue(false);
    vi.mocked(resolveDefaultAgentId).mockClear();
  });

  afterEach(async () => {
    await testState.cleanup();
    clearRuntimeConfigSnapshot();
  });

  async function withOwner(cfg: OpenClawConfig, run: (ownerId: string) => Promise<void>) {
    await testState.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    const owner = await acquireGatewayLock({ allowInTests: true, timeoutMs: 0 });
    assert(owner, "Expected a Gateway owner");
    const ownerId = readLockPayloadSync(
      resolveGatewayLockPaths(process.env).ownerLockPath,
      true,
    )?.ownerId;
    assert(ownerId, "Expected a Gateway owner identity");
    try {
      await run(ownerId);
    } finally {
      await owner.release();
    }
  }

  it("keeps CLI result limits, session scope, and rebuild diagnostics when routed", async () => {
    const cfg = createConfig(testState.workspaceDir);
    cfg.agents = {
      ownership: "explicit",
      defaults: { ...cfg.agents?.defaults, systemAgent: { agentId: "ops" } },
      entries: { alpha: {}, ops: {} },
    };
    const manager = createStubManager();
    const notice = { sequence: 0, warning: "" };
    manager.status.mockReturnValue({
      backend: "builtin",
      provider: "none",
      dirty: true,
      lastSyncError: "fixture index unavailable",
      custom: { automaticRebuildNotice: notice },
    });
    const hits = Array.from({ length: 75 }, (_, index): MemorySearchResult => ({
      path: `memory/result-${index}.md`,
      startLine: 1,
      endLine: 1,
      score: 0.8,
      snippet: `Matching fact ${index}`,
      source: "memory",
    }));
    manager.search.mockImplementation(async (_query, options) => {
      notice.sequence += 1;
      notice.warning = "A keyword rebuild was attempted.";
      return hits.slice(0, options?.maxResults ?? 75);
    });
    getActiveMemorySearchManagerCore.mockResolvedValue({ manager, searchForCli });
    await withOwner(cfg, async (expectedOwnerId) => {
      for (const maxResults of [0, -1, 1.5]) {
        const response = await invokeMemorySearch(
          { query: "matching fact", maxResults, expectedOwnerId },
          cfg,
          "memory.search.owner",
        );
        expect(response).toHaveBeenCalledWith(
          false,
          undefined,
          expect.objectContaining({ code: "INVALID_REQUEST" }),
        );
      }
      expect(getActiveMemorySearchManagerCore).not.toHaveBeenCalled();
      for (const maxResults of [undefined, 75]) {
        const response = await invokeMemorySearch(
          { query: " matching fact ", maxResults, minScore: 0.3, expectedOwnerId },
          cfg,
          "memory.search.owner",
        );
        expect(response).toHaveBeenCalledWith(
          true,
          expect.objectContaining({
            results: hits,
            stale: true,
            warning: expect.stringContaining("A keyword rebuild was attempted."),
            action: expect.stringContaining("openclaw memory status --index"),
          }),
          undefined,
        );
        expect(manager.search).toHaveBeenLastCalledWith(" matching fact ", {
          maxResults,
          minScore: 0.3,
          sessionKey: "agent:ops:cli:direct:memory-search",
        });
      }
    });
    expect(getActiveMemorySearchManagerCore).toHaveBeenCalledWith({
      cfg,
      agentId: "ops",
      purpose: "cli",
      inspectSources: true,
    });
    expect(manager.close).toHaveBeenCalledTimes(2);
  });

  it("preserves routed disabled and failed acquisition outcomes for CLI rendering", async () => {
    const cfg = createConfig(testState.workspaceDir);
    await withOwner(cfg, async (expectedOwnerId) => {
      for (const error of [undefined, "fixture memory acquisition failed"]) {
        getActiveMemorySearchManagerCore.mockResolvedValueOnce({ manager: null, error });
        const response = await invokeMemorySearch(
          { query: "tea", expectedOwnerId },
          cfg,
          "memory.search.owner",
        );
        expect(response).toHaveBeenCalledExactlyOnceWith(
          true,
          error
            ? { agentId: "main", status: "failed", error }
            : { agentId: "main", status: "disabled" },
          undefined,
        );
      }
    });
  });

  it("delivers routed results before cleanup and preserves them if cleanup fails", async () => {
    const cfg = createConfig(testState.workspaceDir);
    const manager = createStubManager();
    manager.close.mockRejectedValue(new Error("fixture manager cleanup failed"));
    getActiveMemorySearchManagerCore.mockResolvedValue({ manager, searchForCli });
    await withOwner(cfg, async (expectedOwnerId) => {
      const legacy = await invokeMemorySearch({ query: "tea" }, cfg);
      expect(legacy).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ results: [] }),
        undefined,
      );
      expect(manager.close).not.toHaveBeenCalled();
      const closeStarted = createDeferredCore();
      const releaseClose = createDeferredCore();
      manager.close.mockImplementationOnce(async () => {
        closeStarted.resolve();
        await releaseClose.promise;
        throw new Error("fixture manager cleanup failed");
      });
      const routed = vi.fn();
      let requestSettled = false;
      const request = invokeMemorySearch(
        { query: "tea", expectedOwnerId },
        cfg,
        "memory.search.owner",
        () => true,
        routed,
      ).then(() => {
        requestSettled = true;
      });
      try {
        await closeStarted.promise;
        expect(routed).toHaveBeenCalledExactlyOnceWith(true, { results: [] }, undefined);
        expect(requestSettled).toBe(false);
      } finally {
        releaseClose.resolve();
        await request;
      }
      expect(routed).toHaveBeenCalledTimes(1);
      expect(manager.close).toHaveBeenCalledOnce();
    });
  });

  it("returns routed results and refuses revoked or mismatched owners", async () => {
    const cfg = createConfig(testState.workspaceDir);
    let current = true;
    const instance = new PluginInstance("memory-core");
    const manager = createStubManager();
    manager.status.mockReturnValue({
      backend: "builtin",
      provider: "none",
      dirty: false,
      workspaceDir: testState.workspaceDir,
    });
    const hit: MemorySearchResult = {
      path: "memory/2026-10-01.md",
      startLine: 1,
      endLine: 1,
      score: 0.8,
      snippet: "The owner prefers green tea.",
      source: "memory",
      provenance: { originClass: "owner", sessionKind: "interactive", observedAt: 1000 },
    };
    manager.search.mockResolvedValue([hit]);
    getActiveMemorySearchManagerCore.mockResolvedValue({
      manager,
      searchForCli: instance.wrap(searchForCli),
    });
    try {
      await withOwner(cfg, async (expectedOwnerId) => {
        const invalid = await invokeMemorySearch(
          { query: "tea", expectedOwnerId: "replaced-owner" },
          cfg,
          "memory.search.owner",
        );
        expect(invalid).toHaveBeenCalledWith(
          false,
          undefined,
          expect.objectContaining({ code: "UNAVAILABLE" }),
        );
        expect(manager.search).not.toHaveBeenCalled();
        getActiveMemorySearchManagerCore.mockImplementationOnce(async () => {
          current = false;
          return { manager, searchForCli: instance.wrap(searchForCli) };
        });
        const duringAcquisition = await invokeMemorySearch(
          { query: "tea", expectedOwnerId },
          cfg,
          "memory.search.owner",
          () => current,
        );
        expect(duringAcquisition).not.toHaveBeenCalledWith(true, expect.anything(), undefined);
        expect(manager.search).not.toHaveBeenCalled();
        expect(manager.close).toHaveBeenCalledOnce();
        current = true;
        const response = await invokeMemorySearch(
          { query: "tea", expectedOwnerId },
          cfg,
          "memory.search.owner",
        );
        expect(response).toHaveBeenCalledWith(true, { results: [hit] }, undefined);
        manager.search.mockImplementationOnce(async () => {
          current = false;
          return [hit];
        });
        const revoked = await invokeMemorySearch(
          { query: "tea", expectedOwnerId },
          cfg,
          "memory.search.owner",
          () => current,
        );
        expect(revoked).not.toHaveBeenCalledWith(true, expect.anything(), undefined);
      });
    } finally {
      await instance.dispose();
    }
  });

  it("rejects a missing or whitespace-only query before acquiring a manager", async () => {
    const cfg = createConfig(testState.workspaceDir);

    for (const params of [{}, { query: "   " }]) {
      const respond = await invokeMemorySearch(params, cfg);
      expect(respond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({
          code: "INVALID_REQUEST",
          message: "query must be a non-empty string",
        }),
      );
    }
    expect(getActiveMemorySearchManagerCore).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "omits manual rebuild advice only while a rebuild runs (active=%s)",
    async (active) => {
      const cfg = createConfig(testState.workspaceDir);
      const manager = createStubManager();
      const notice = { sequence: 0, warning: "" };
      manager.status.mockReturnValue({
        backend: "builtin",
        provider: "none",
        dirty: false,
        custom: { automaticRebuildNotice: notice, indexRebuildActive: active },
      });
      manager.search.mockImplementation(async () => {
        notice.sequence += 1;
        notice.warning = "To rebuild manually, run the index command.";
        return [];
      });
      getActiveMemorySearchManagerCore.mockResolvedValue({ manager });
      const respond = await invokeMemorySearch({ query: "alpha" }, cfg);
      const payload = respond.mock.calls[0]?.[1] as { warning?: string };
      expect(payload.warning).toBe(active ? undefined : notice.warning);
    },
  );

  it("keeps automatic rebuild disclosure when subsequent retrieval fails", async () => {
    const cfg = createConfig(testState.workspaceDir);
    const manager = createStubManager();
    const notice = { sequence: 0, warning: "" };
    manager.status.mockReturnValue({
      backend: "builtin",
      provider: "none",
      dirty: false,
      custom: { automaticRebuildNotice: notice },
    });
    manager.search.mockImplementation(async () => {
      notice.sequence += 1;
      notice.warning =
        "Rebuilding may call the configured embedding provider and can incur provider cost.";
      throw new Error("query retrieval failed");
    });
    getActiveMemorySearchManagerCore.mockResolvedValue({ manager });
    const respond = await invokeMemorySearch({ query: "alpha" }, cfg);
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: expect.stringContaining(notice.warning) }),
    );
    expect(manager.close).not.toHaveBeenCalled();
  });

  it.each([
    { requested: 100, expected: 50 },
    { requested: 0, expected: 1 },
  ])("clamps maxResults=$requested to $expected", async ({ requested, expected }) => {
    const cfg = createConfig(testState.workspaceDir);
    const manager = createStubManager();
    getActiveMemorySearchManagerCore.mockResolvedValue({ manager });

    await invokeMemorySearch({ query: "lantern", maxResults: requested, minScore: 0.42 }, cfg);

    expect(manager.search).toHaveBeenCalledWith(
      "lantern",
      expect.objectContaining({
        maxResults: expected,
        minScore: 0.42,
      }),
    );
    expect(manager.close).not.toHaveBeenCalled();
  });

  it("rejects an unknown agentId without acquiring a manager", async () => {
    const cfg = createConfig(testState.workspaceDir);

    const respond = await invokeMemorySearch({ query: "lantern", agentId: "invented" }, cfg);

    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        code: "INVALID_REQUEST",
        message: "unknown agentId",
      }),
    );
    expect(getActiveMemorySearchManagerCore).not.toHaveBeenCalled();
  });

  it.each([undefined, "ops"])(
    "requires agentId for ordinary search in an explicit fleet with system agent %j",
    async (systemAgentId) => {
      const cfg = createConfig(testState.workspaceDir);
      cfg.agents = {
        ownership: "explicit",
        defaults: {
          ...cfg.agents?.defaults,
          ...(systemAgentId ? { systemAgent: { agentId: systemAgentId } } : {}),
        },
        entries: { ops: {}, research: {} },
      };

      const respond = await invokeMemorySearch({ query: "lantern" }, cfg);

      expect(respond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({
          code: "INVALID_REQUEST",
          message: expect.stringContaining("Pass agentId to select a configured agent."),
        }),
      );
      expect(getActiveMemorySearchManagerCore).not.toHaveBeenCalled();
    },
  );

  it("rejects a non-string agentId without acquiring a manager", async () => {
    const cfg = createConfig(testState.workspaceDir);

    const respond = await invokeMemorySearch({ query: "lantern", agentId: 42 }, cfg);

    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        code: "INVALID_REQUEST",
        message: "agentId must be a string",
      }),
    );
    expect(getActiveMemorySearchManagerCore).not.toHaveBeenCalled();
  });

  it.each(["   ", "---", "ſ"])(
    "rejects a normalization-empty agentId without acquiring a manager: %j",
    async (agentId) => {
      const cfg = createConfig(testState.workspaceDir);

      const respond = await invokeMemorySearch({ query: "lantern", agentId }, cfg);

      expect(respond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({
          code: "INVALID_REQUEST",
          message: "unknown agentId",
        }),
      );
      expect(resolveDefaultAgentId).not.toHaveBeenCalled();
      expect(getActiveMemorySearchManagerCore).not.toHaveBeenCalled();
    },
  );

  it.each([
    { configured: "research", requested: "Research" },
    { configured: "_", requested: "_" },
  ])("searches configured non-default agent $configured", async ({ configured, requested }) => {
    const cfg = createConfig(testState.workspaceDir);
    cfg.agents = {
      ...cfg.agents,
      entries: { main: {}, [configured]: {} },
    };
    const result = {
      path: "memory/project-lantern.md",
      startLine: 2,
      endLine: 2,
      score: 0.75,
      snippet: "The launch window opens at sunrise.",
      source: "memory" as const,
    };
    const manager = createStubManager();
    manager.search.mockResolvedValue([result]);
    getActiveMemorySearchManagerCore.mockResolvedValue({ manager });

    const respond = await invokeMemorySearch({ query: "lantern", agentId: requested }, cfg);

    expect(getActiveMemorySearchManagerCore).toHaveBeenCalledWith({
      cfg,
      agentId: configured,
      purpose: "default",
    });
    expect(resolveDefaultAgentId).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(
      true,
      {
        agentId: configured,
        provider: "none",
        searchMode: "fts-only",
        results: [result],
      },
      undefined,
    );
  });

  it("reports keyword mode when a hybrid index serves only keyword hits", async () => {
    const manager = createStubManager();
    manager.status.mockReturnValue({
      backend: "builtin",
      provider: "local",
      dirty: false,
      custom: { searchMode: "hybrid" },
    });
    getActiveMemorySearchManagerCore.mockResolvedValue({ manager });
    const cfg = createConfig(testState.workspaceDir);
    const searchMode = async () =>
      (await invokeMemorySearch({ query: "lantern" }, cfg)).mock.calls[0]?.[1]?.searchMode;

    expect(await searchMode()).toBe("hybrid");
    manager.search.mockImplementation(async (_query, opts) => {
      opts?.onDebug?.({ backend: "builtin", effectiveMode: "keyword-only" });
      return [];
    });
    expect(await searchMode()).toBe("fts-only");
    manager.search.mockImplementation(async (_query, opts) => {
      opts?.onDebug?.({ backend: "builtin", effectiveMode: "keyword-only" });
      opts?.onDebug?.({ backend: "builtin" });
      return [];
    });
    expect(await searchMode()).toBe("hybrid");
  });

  it("returns unavailable when no memory manager is configured", async () => {
    const cfg: OpenClawConfig = {};
    getActiveMemorySearchManagerCore.mockResolvedValue({
      manager: null,
      error: "memory plugin unavailable",
    });

    const respond = await invokeMemorySearch({ query: "lantern" }, cfg);

    expect(resolveDefaultAgentId).toHaveBeenCalledWith(cfg, {
      surface: "memory search",
      hint: "Pass agentId to select a configured agent.",
    });
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        code: "UNAVAILABLE",
        message: "memory plugin unavailable",
      }),
    );
  });

  it("does not ask a legacy memory runtime for its backend before searching", async () => {
    getActiveMemorySearchManagerCore.mockResolvedValue({
      manager: null,
      error: "memory plugin unavailable",
    });

    await invokeMemorySearch({ query: "lantern" }, {});

    expect(isActiveMemoryProviderNative).toHaveBeenCalledWith({ cfg: {}, agentId: "main" });
    expect(resolveActiveMemoryBackendConfig).not.toHaveBeenCalled();
    expect(getActiveMemorySearchManagerCore).toHaveBeenCalledOnce();
  });

  it("reports pending index work in a successful search response", async () => {
    const cfg = createConfig(testState.workspaceDir);
    const manager = createStubManager();
    manager.status.mockReturnValue({ ...manager.status(), dirty: true });
    getActiveMemorySearchManagerCore.mockResolvedValue({ manager });

    const respond = await invokeMemorySearch({ query: "hidden codeword" }, cfg);

    expect(respond).toHaveBeenCalledWith(
      true,
      {
        agentId: "main",
        provider: "none",
        searchMode: "fts-only",
        results: [],
        stale: true,
        warning: "Memory index has pending updates. Results use the last published index.",
        action:
          "Retry after background indexing, or run: openclaw memory status --index --agent main. If this Gateway is running, it must be stopped first and started again afterward. Rebuilding uses keyword indexing only and does not call an embedding provider.",
      },
      undefined,
    );
  });

  it("qualifies results after automatic indexing fails", async () => {
    const cfg = createConfig(testState.workspaceDir);
    const manager = createStubManager();
    manager.status.mockReturnValue({
      backend: "builtin",
      provider: "none",
      dirty: true,
      lastSyncError: "embedding request timed out",
      custom: { searchMode: "fts-only" },
    });
    getActiveMemorySearchManagerCore.mockResolvedValue({ manager });

    const respond = await invokeMemorySearch({ query: "hidden codeword" }, cfg);

    expect(respond).toHaveBeenCalledWith(
      true,
      {
        agentId: "main",
        provider: "none",
        searchMode: "fts-only",
        results: [],
        stale: true,
        warning:
          "Memory index is stale: embedding request timed out. Search results may be incomplete.",
        action:
          "Run: openclaw memory status --index --agent main. If this Gateway is running, it must be stopped first and started again afterward. Rebuilding uses keyword indexing only and does not call an embedding provider.",
      },
      undefined,
    );
  });

  it("preserves OpenClaw index ownership and configured provider intent", async () => {
    const cfg = createConfig(testState.workspaceDir);
    const manager = createStubManager();
    manager.status.mockReturnValue({
      backend: "builtin",
      provider: "none",
      requestedProvider: "openai",
      dirty: true,
      custom: {
        searchMode: "fts-only",
        indexIdentity: {
          status: "mismatched",
          reason: "index provenance classifier changed",
          code: "provenance_version",
          owner: "openclaw",
        },
      },
    });
    getActiveMemorySearchManagerCore.mockResolvedValue({ manager });

    const respond = await invokeMemorySearch({ query: "hidden codeword" }, cfg);

    expect(respond).toHaveBeenCalledWith(
      true,
      {
        agentId: "main",
        provider: "none",
        searchMode: "fts-only",
        results: [],
        stale: true,
        warning:
          "Memory index is stale: index provenance classifier changed (owner: openclaw, code: provenance_version). Search results may be incomplete.",
        action:
          "Run: openclaw memory status --index --agent main. If this Gateway is running, it must be stopped first and started again afterward. Rebuilding may call the configured embedding provider and can incur provider cost.",
      },
      undefined,
    );
  });

  it("shares one service-owned index and format repair across Gateway searches", async () => {
    const { createMemoryRuntime } = await vi.importActual<{
      createMemoryRuntime: (host: {
        openKeyedStore: <T>(options: OpenKeyedStoreOptions) => PluginStateKeyedStore<T>;
        runInBackgroundContext: <T>(run: () => T) => T;
      }) => Omit<MemoryPluginRuntime, "getMemorySearchManager"> & {
        getMemorySearchManager: (
          params: Parameters<MemoryPluginRuntime["getMemorySearchManager"]>[0],
        ) => Promise<{ manager: MemorySearchManager | null; error?: string }>;
      };
    }>("../../../extensions/memory-core/runtime-api.js");
    const stateEnv = testState.env;
    const memoryRuntime = createMemoryRuntime({
      runInBackgroundContext: (run) => run(),
      openKeyedStore: <T>(options: OpenKeyedStoreOptions) =>
        createPluginStateKeyedStore<T>("memory-core", { ...options, env: stateEnv }),
    });
    const cfg: OpenClawConfig = {
      ...createConfig(testState.workspaceDir),
      plugins: { enabled: false },
      memory: {
        search: {
          provider: "none",
          sources: ["memory"],
          store: { vector: { enabled: false } },
          query: { minScore: 0 },
        },
      },
    };
    const memoryDir = path.join(testState.workspaceDir, "memory");
    await fs.mkdir(memoryDir, { recursive: true });
    await fs.writeFile(
      path.join(memoryDir, "orchard.md"),
      "# Orchard\nJuniper orchard uses copper lanterns.\n",
    );
    let db: DatabaseSync | undefined;
    try {
      const seeded = await memoryRuntime.getMemorySearchManager({
        cfg,
        agentId: "main",
        purpose: "cli",
      });
      assert(
        typeof seeded.manager?.sync === "function",
        seeded.error ?? "Expected a memory index manager",
      );
      await seeded.manager.sync({ reason: "cli", force: true });
      const dbPath = seeded.manager.status().dbPath;
      assert(dbPath, "Expected a memory index database path");
      await seeded.manager.close?.();
      db = new DatabaseSync(dbPath);
      const database = db;
      const readRevision = () => {
        const row = database.prepare("SELECT revision FROM memory_index_state WHERE id = 1").get();
        assert(typeof row?.revision === "number", "Expected a memory index revision");
        return row.revision;
      };
      const markOldProvenance = () => {
        database
          .prepare(
            "UPDATE memory_index_meta SET value = json_set(value, '$.provenanceVersion', 0) WHERE key = 'memory_index_meta_v1'",
          )
          .run();
      };
      const expectRecall = (
        respond: Awaited<ReturnType<typeof invokeMemorySearch>>,
        repaired = true,
      ) => {
        expect(respond).toHaveBeenCalledWith(
          true,
          expect.objectContaining({
            ...(repaired
              ? { warning: expect.stringContaining("does not call an embedding provider") }
              : {}),
            results: [
              expect.objectContaining({
                path: "memory/orchard.md",
                snippet: expect.stringContaining("copper lanterns"),
              }),
            ],
          }),
          undefined,
        );
        if (!repaired) {
          const payload = respond.mock.calls[0]?.[1];
          if (
            payload?.warning ===
            "Memory index has pending updates. Results use the last published index."
          ) {
            expect(payload).toHaveProperty("stale", true);
          } else {
            expect(payload).not.toHaveProperty("stale");
            expect(payload).not.toHaveProperty("warning");
          }
        }
      };
      getActiveMemorySearchManagerCore.mockImplementation((params) =>
        memoryRuntime.getMemorySearchManager(params),
      );
      markOldProvenance();
      const beforeControl = readRevision();
      expectRecall(await invokeMemorySearch({ query: "Juniper", agentId: "main" }, cfg));
      const singleRepairWrites = readRevision() - beforeControl;
      expect(singleRepairWrites).toBeGreaterThan(0);

      await memoryRuntime.closeAllMemorySearchManagers?.();
      markOldProvenance();
      const observer = await memoryRuntime.getMemorySearchManager({
        cfg,
        agentId: "main",
        purpose: "default",
      });
      assert(observer.manager, observer.error ?? "Expected a memory index observer");
      const beforeConcurrent = readRevision();
      const acquired: RegisteredMemorySearchManager[] = [];
      const bothSearching = createDeferredCore();
      let searching = 0;
      const search = observer.manager.search.bind(observer.manager);
      const searchSpy = vi.spyOn(observer.manager, "search").mockImplementation(async (...args) => {
        if (++searching === 2) {
          bothSearching.resolve();
        }
        await bothSearching.promise;
        return search(...args);
      });
      getActiveMemorySearchManagerCore.mockImplementation(async (params) => {
        const result = await memoryRuntime.getMemorySearchManager(params);
        if (result.manager) {
          acquired.push(result.manager);
        } else {
          bothSearching.resolve();
        }
        return result;
      });
      const responses = await Promise.all([
        invokeMemorySearch({ query: "Juniper", agentId: "main" }, cfg),
        invokeMemorySearch({ query: "Juniper", agentId: "main" }, cfg),
      ]);
      searchSpy.mockRestore();
      expect(acquired).toHaveLength(2);
      expect(acquired[0]).toBe(acquired[1]);
      responses.forEach((response) => expectRecall(response));
      expect(readRevision() - beforeConcurrent).toBe(singleRepairWrites);
      getActiveMemorySearchManagerCore.mockResolvedValueOnce(observer);
      const observerManager = observer.manager;
      await expectSearchRetrievalBudget(
        3,
        () => readMemorySearchManagerStatus(observerManager),
        async () => {
          expectRecall(await invokeMemorySearch({ query: "Juniper", agentId: "main" }, cfg), false);
        },
      );
      const cli = await memoryRuntime.getMemorySearchManager({
        cfg,
        agentId: "main",
        purpose: "cli",
      });
      const cliManager = cli.manager;
      const cliSearch = memoryRuntime.searchForCli?.bind(memoryRuntime);
      assert(cliManager && cliSearch, "Expected the real CLI search runtime");
      try {
        const result = await cliSearch({
          manager: cliManager,
          cfg,
          agentId: "main",
          query: "Juniper",
        });
        expect(result.results).toEqual([
          expect.objectContaining({
            path: "memory/orchard.md",
            snippet: expect.stringContaining("copper lanterns"),
          }),
        ]);
        expect(result).not.toHaveProperty("warning");
      } finally {
        await cliManager.close?.();
      }
      expect(readRevision() - beforeConcurrent).toBe(singleRepairWrites);
    } finally {
      await memoryRuntime.closeAllMemorySearchManagers?.();
      db?.close();
    }
  });
});
