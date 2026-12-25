import type { OpenClawConfig } from "openclaw/plugin-sdk/memory-core-host-runtime-core";
import type { MemorySearchResult } from "openclaw/plugin-sdk/memory-core-host-runtime-files";
import { describe, expect, it, vi } from "vitest";

const managerDebug = {
  backend: "builtin" as const,
  purpose: "default" as const,
  managerMs: 7,
};

const getMemorySearchManagerMock = vi.hoisted(() =>
  vi.fn(async () => ({
    manager: null,
    debug: managerDebug,
    error: undefined,
  })),
);
const filterMemorySearchHitsBySessionVisibilityMock = vi.hoisted(() => vi.fn());
const configureMemoryCoreStateMock = vi.hoisted(() => vi.fn());
const liveIndexingAgents = vi.hoisted(() => new Set<string>());
const closeMemorySearchManagerMock = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("./memory/index.js", () => ({
  closeAllMemorySearchManagers: vi.fn(async () => {}),
  closeMemorySearchManager: closeMemorySearchManagerMock,
  getMemorySearchManager: getMemorySearchManagerMock,
}));

vi.mock("./session-search-visibility.js", () => ({
  filterMemorySearchHitsBySessionVisibility: filterMemorySearchHitsBySessionVisibilityMock,
}));

vi.mock("./memory-core-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./memory-core-state.js")>()),
  configureMemoryCoreState: configureMemoryCoreStateMock,
}));

vi.mock("./memory/lifecycle.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./memory/lifecycle.js")>()),
  isMemoryIndexingLive: (agentId: string) => liveIndexingAgents.has(agentId),
}));

import { runInMemoryTestBackgroundContext } from "./memory/background-context.test-support.js";
import { createMemoryRuntime } from "./runtime-provider.js";

const memoryRuntime = createMemoryRuntime({
  runInBackgroundContext: runInMemoryTestBackgroundContext,
});

describe("memoryRuntime", () => {
  it("preserves manager debug metadata", async () => {
    const cfg = {} as OpenClawConfig;

    const result = await memoryRuntime.getMemorySearchManager({
      cfg,
      agentId: "main",
    });

    expect(result.debug).toEqual(managerDebug);
    expect(getMemorySearchManagerMock).toHaveBeenCalledWith({
      cfg,
      agentId: "main",
      runInBackgroundContext: runInMemoryTestBackgroundContext,
    });
  });

  it("forwards optional diagnostic source inspection", async () => {
    const cfg = {} as OpenClawConfig;

    await memoryRuntime.getMemorySearchManager({
      cfg,
      agentId: "main",
      purpose: "status",
      inspectSources: true,
    });

    expect(getMemorySearchManagerMock).toHaveBeenCalledWith({
      cfg,
      agentId: "main",
      purpose: "status",
      inspectSources: true,
      runInBackgroundContext: runInMemoryTestBackgroundContext,
    });
  });

  it("keeps local-service acquisition scoped to each runtime instance", async () => {
    const cfg = {} as OpenClawConfig;
    const firstAcquire = vi.fn(async () => undefined);
    const secondAcquire = vi.fn(async () => undefined);

    await Promise.all([
      createMemoryRuntime({ acquireLocalService: firstAcquire }).getMemorySearchManager({
        cfg,
        agentId: "first",
      }),
      createMemoryRuntime({ acquireLocalService: secondAcquire }).getMemorySearchManager({
        cfg,
        agentId: "second",
      }),
    ]);

    expect(getMemorySearchManagerMock).toHaveBeenCalledWith({
      cfg,
      agentId: "first",
      acquireLocalService: firstAcquire,
    });
    expect(getMemorySearchManagerMock).toHaveBeenCalledWith({
      cfg,
      agentId: "second",
      acquireLocalService: secondAcquire,
    });
  });

  it("binds the scoped state opener inside each lazy runtime instance", async () => {
    const cfg = {} as OpenClawConfig;
    const openKeyedStore = vi.fn();
    configureMemoryCoreStateMock.mockClear();

    await createMemoryRuntime({ openKeyedStore }).getMemorySearchManager({
      cfg,
      agentId: "main",
    });

    expect(configureMemoryCoreStateMock).toHaveBeenCalledWith(openKeyedStore);
  });

  it("reopens chat indexing after closing the managers of an agent whose index is live", async () => {
    const cfg = {} as OpenClawConfig;
    liveIndexingAgents.add("main");
    getMemorySearchManagerMock.mockClear();

    await memoryRuntime.closeMemorySearchManager({ cfg, agentId: "Main" });
    await memoryRuntime.closeMemorySearchManager({ cfg, agentId: "other" });

    expect(closeMemorySearchManagerMock).toHaveBeenCalledTimes(2);
    await vi.waitFor(() =>
      expect(getMemorySearchManagerMock).toHaveBeenCalledWith({
        cfg,
        agentId: "main",
        runInBackgroundContext: runInMemoryTestBackgroundContext,
      }),
    );
    expect(getMemorySearchManagerMock).toHaveBeenCalledTimes(1);
  });

  it("delegates raw-hit authorization to the canonical session visibility filter", async () => {
    const cfg = {} as OpenClawConfig;
    const hits: MemorySearchResult[] = [
      {
        source: "sessions",
        path: "sessions/private.jsonl",
        startLine: 1,
        endLine: 1,
        score: 1,
        snippet: "private",
      },
    ];
    filterMemorySearchHitsBySessionVisibilityMock.mockResolvedValue([]);
    await expect(
      memoryRuntime.authorizeSearchHits({
        cfg,
        agentId: "main",
        requesterSessionKey: "agent:main:voice:15550001234",
        sandboxed: false,
        hits,
      }),
    ).resolves.toEqual([]);
    expect(filterMemorySearchHitsBySessionVisibilityMock).toHaveBeenCalledWith({
      cfg,
      agentId: "main",
      requesterSessionKey: "agent:main:voice:15550001234",
      sandboxed: false,
      hits,
    });
  });
});
