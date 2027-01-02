import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MemorySearchManager } from "../../packages/memory-host-sdk/src/host/search-manager.types.js";
import { runWithLocalStateOwner } from "../cli/local-state-owner.js";
import { getScopedDatabaseEngineSelection } from "../infra/database-engine/context.js";
import { captureGatewayStateOwner } from "../infra/gateway-state-owner.js";
import type {
  OpenKeyedStoreOptions,
  PluginStateKeyedStore,
} from "../plugin-sdk/plugin-state-runtime.js";
import { createPluginStateKeyedStoreForTests } from "../plugin-sdk/plugin-state-test-runtime.js";
import { getRegisteredEmbeddingProvider } from "../plugins/embedding-providers.js";
import type { getActiveMemorySearchManagerCore } from "../plugins/memory-runtime.js";
import type { MemoryPluginRuntime } from "../plugins/registry-contribution-types.js";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveGlobalMap } from "../shared/global-singleton.js";
import {
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { rebuildPortedAgentMemory } from "./doctor-database-port-memory.js";

const plugin = vi.hoisted(() => ({
  open: vi.fn<typeof getActiveMemorySearchManagerCore>(),
}));

vi.mock("../plugins/memory-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/memory-runtime.js")>()),
  getActiveMemorySearchManagerCore: plugin.open,
}));
const ownership = vi.hoisted(() => ({ rejects: undefined as "before" | "after" | undefined }));
vi.mock("../cli/local-state-owner.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../cli/local-state-owner.js")>();
  return {
    ...actual,
    runWithLocalStateOwner: async <T>(params: Parameters<typeof runWithLocalStateOwner<T>>[0]) => {
      if (ownership.rejects === "before") {
        throw new Error("ownership refused");
      }
      const result = await actual.runWithLocalStateOwner(params);
      if (ownership.rejects === "after") {
        throw new Error("ownership release failed");
      }
      return result;
    },
  };
});
const host = vi.hoisted(() => ({ rebuildConcurrency: undefined as number | undefined }));
vi.mock("./doctor-database-port-memory-concurrency.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./doctor-database-port-memory-concurrency.js")>();
  return {
    ...actual,
    resolveMemoryRebuildConcurrency: () =>
      host.rebuildConcurrency ?? actual.resolveMemoryRebuildConcurrency(),
  };
});

let state: OpenClawTestState;
beforeEach(async () => {
  state = await createOpenClawTestState({ scenario: "minimal", prefix: "port-memory-" });
});
afterEach(async () => {
  plugin.open.mockReset();
  host.rebuildConcurrency = undefined;
  ownership.rejects = undefined;
  try {
    await state.cleanup();
  } finally {
    vi.unstubAllEnvs();
  }
});

function manager(overrides: Partial<MemorySearchManager> = {}): MemorySearchManager {
  return {
    search: async () => [],
    readFile: async ({ relPath }) => ({ status: "not_found", path: relPath, text: "" }),
    status: () => ({ backend: "builtin", provider: "fixture", dirty: false, files: 2, chunks: 7 }),
    sync: vi.fn(async () => {}),
    probeEmbeddingAvailability: async () => ({ ok: true }),
    probeVectorAvailability: async () => true,
    close: vi.fn(async () => {}),
    ...overrides,
  };
}

async function agentStores(agents: string[]) {
  const stores = agents.map((id) => path.join(state.agentDir(id), "openclaw-agent.sqlite"));
  await Promise.all(stores.map((store) => fs.mkdir(path.dirname(store), { recursive: true })));
  return stores;
}

function expectStatuses(
  results: Awaited<ReturnType<typeof rebuildPortedAgentMemory>>,
  expected: Record<string, "rebuilt" | "failed">,
) {
  expect(
    results
      .toSorted((left, right) => left.agentId.localeCompare(right.agentId))
      .map(({ agentId, status }) => [agentId, status]),
  ).toEqual(Object.entries(expected).toSorted(([left], [right]) => left.localeCompare(right)));
}

const fail = (message: string) => async () => {
  throw new Error(message);
};
const memoryAgent = (id: string) => ({
  memory: { search: { remote: { apiKey: { source: "env" as const, provider: "default", id } } } },
});

it("keeps a completed rebuild successful while another manager builds the same index", async () => {
  const { createMemoryRuntime } = await loadBundledPluginFacade<{
    createMemoryRuntime(
      this: void,
      host: {
        runInBackgroundContext: <T>(run: () => T) => T;
        openKeyedStore: <T>(options: OpenKeyedStoreOptions) => PluginStateKeyedStore<T>;
      },
    ): Omit<MemoryPluginRuntime, "getMemorySearchManager"> & {
      getMemorySearchManager(
        params: Parameters<typeof getActiveMemorySearchManagerCore>[0],
      ): Promise<{ manager: MemorySearchManager | null }>;
    };
  }>({ pluginId: "memory-core", artifactBasename: "runtime-api.js" });
  const runtime = createMemoryRuntime({
    runInBackgroundContext: (run) => run(),
    openKeyedStore: <T>(options: OpenKeyedStoreOptions) =>
      createPluginStateKeyedStoreForTests<T>("memory-core", { ...options, env: state.env }),
  });
  const entered = [createDeferredCore(), createDeferredCore()];
  const releases = [createDeferredCore(), createDeferredCore()];
  const adapter = getRegisteredEmbeddingProvider("openai-compatible")?.adapter;
  expect(adapter).toBeDefined();
  if (!adapter) {
    throw new Error("Expected the builtin embedding adapter");
  }
  let calls = 0;
  let nextBuild: Promise<void> | undefined;
  using provider = vi.spyOn(adapter, "create").mockImplementation(async ({ model }) => ({
    provider: {
      id: "openai-compatible",
      model,
      embed: async () => [1, 0, 0],
      embedBatch: async (inputs) => {
        const index = calls++;
        entered[index]?.resolve();
        await releases[index]?.promise;
        return inputs.map(() => [1, 0, 0]);
      },
    },
  }));
  const stores = await agentStores(["main"]);
  await fs.writeFile(path.join(state.workspaceDir, "MEMORY.md"), "A queued memory note.");
  await state.writeConfig({
    agents: { entries: { main: { workspace: state.workspaceDir } } },
    memory: {
      search: {
        provider: "openai-compatible",
        model: "queued-fixture",
        cache: { enabled: false },
        sources: ["memory"],
        rememberAcrossConversations: false,
      },
    },
  });
  plugin.open.mockImplementation(async (params) => {
    const first = (await runtime.getMemorySearchManager(params)).manager;
    const second = (
      await runtime.getMemorySearchManager({
        ...params,
        cfg: {
          ...params.cfg,
          memory: {
            ...params.cfg.memory,
            search: { ...params.cfg.memory?.search, model: "second-fixture" },
          },
        },
      })
    ).manager;
    if (!first?.sync || !first.close || !second?.sync) {
      throw new Error("Expected two writable builtin managers");
    }
    expect(first).not.toBe(second);
    const sync = first.sync.bind(first);
    const close = first.close.bind(first);
    vi.spyOn(first, "sync").mockImplementation(async (options) => {
      const current = sync(options);
      await Promise.race([entered[0]!.promise, current]);
      const builds = resolveGlobalMap<string, Promise<void>>(
        Symbol.for("openclaw.memoryCore.reindexBuilds"),
      );
      const queued = createDeferredCore();
      const set = builds.set.bind(builds);
      const dbPath = first.status().dbPath;
      using enqueued = vi.spyOn(builds, "set").mockImplementation((key, tail) => {
        const result = set(key, tail);
        if (key === dbPath) {
          queued.resolve();
        }
        return result;
      });
      nextBuild = second.sync!({ reason: "test", force: true });
      await Promise.race([queued.promise, nextBuild]);
      expect(enqueued).toHaveBeenCalled();
      releases[0]!.resolve();
      await current;
      await Promise.race([entered[1]!.promise, nextBuild]);
    });
    vi.spyOn(first, "close").mockImplementation(async () => {
      releases[1]!.resolve();
      await nextBuild;
      await close();
    });
    return { manager: first, searchRuntimeRegistered: true };
  });
  try {
    const results = await rebuildPortedAgentMemory({ stateDir: state.stateDir, stores });
    expect(results[0]?.warning).toBeUndefined();
    expectStatuses(results, { main: "rebuilt" });
    expect(calls).toBe(2);
    expect(provider).toHaveBeenCalled();
  } finally {
    releases.forEach((release) => release.resolve());
    await nextBuild?.catch(() => undefined);
    await runtime.closeAllMemorySearchManagers?.();
  }
});

it("rebuilds under fresh configured custody and keeps that custody through plugin close", async () => {
  const stores = await agentStores(["main"]);
  const originalWorkspace = state.path("before-port");
  const publishedWorkspace = state.path("after-port");
  await state.writeConfig({ agents: { entries: { main: { workspace: originalWorkspace } } } });
  let previousOwner: ReturnType<typeof captureGatewayStateOwner>;
  await runWithLocalStateOwner({
    method: "database.port",
    params: {},
    target: state.stateDir,
    databasePortMaintenance: true,
    onForeignOwner: "refuse",
    runLocal: async ({ config }) => {
      expect(config.agents?.entries?.main?.workspace).toBe(originalWorkspace);
      previousOwner = captureGatewayStateOwner(state.statePath("state", "openclaw.sqlite"));
      expect(previousOwner?.role).toBe("sqlite-maintenance");
      await state.writeConfig({
        agents: { entries: { main: { workspace: publishedWorkspace } } },
      });
    },
  });
  expect(() => previousOwner?.assertCurrent()).toThrow();

  let memoryOwner: ReturnType<typeof captureGatewayStateOwner>;
  const selected = manager({
    sync: async () => {
      memoryOwner = captureGatewayStateOwner(state.statePath("state", "openclaw.sqlite"));
      expect(memoryOwner?.role).toBe("agent-embedded");
      expect(memoryOwner?.ownerId).not.toBe(previousOwner?.ownerId);
      expect(getScopedDatabaseEngineSelection()?.effectiveEngines.agent).toBe("sqlite");
    },
    close: async () => {
      expect(memoryOwner).toBeDefined();
      expect(() => memoryOwner?.assertCurrent()).not.toThrow();
    },
  });
  plugin.open.mockResolvedValue({ manager: selected, searchRuntimeRegistered: true });

  const results = await rebuildPortedAgentMemory({ stateDir: state.stateDir, stores });
  expect(plugin.open.mock.calls[0]?.[0].cfg.agents?.entries?.main?.workspace).toBe(
    publishedWorkspace,
  );
  expect(results).toEqual([
    {
      agentId: "main",
      path: stores[0],
      status: "rebuilt",
      elapsedMs: expect.any(Number),
      files: 2,
      chunks: 7,
    },
  ]);
  expect(plugin.open).toHaveBeenCalledTimes(1);
  expect(() => memoryOwner?.assertCurrent()).toThrow();
  expect(captureGatewayStateOwner(state.statePath("state", "openclaw.sqlite"))).toBeUndefined();
});

it("reports one result per agent and continues after sync, dirty-state, and close failures", async () => {
  const agents = ["bad-sync", "dirty", "bad-close", "healthy"];
  await state.writeConfig({
    agents: {
      ownership: "explicit",
      entries: Object.fromEntries(agents.map((id) => [id, {}])),
    },
  });
  const stores = await agentStores(agents);
  const selected = new Map([
    ["bad-sync", manager({ sync: fail("private provider response") })],
    [
      "dirty",
      manager({ status: () => ({ backend: "builtin", provider: "fixture", dirty: true }) }),
    ],
    ["bad-close", manager({ close: vi.fn(fail("private close response")) })],
    ["healthy", manager()],
  ]);
  plugin.open.mockImplementation(async ({ agentId }) => ({
    manager: selected.get(agentId) ?? null,
    searchRuntimeRegistered: true,
  }));
  const closeSpies = [...selected].map(
    ([agentId, current]) => [agentId, vi.spyOn(current, "close")] as const,
  );

  const results = await rebuildPortedAgentMemory({ stateDir: state.stateDir, stores });
  expectStatuses(results, {
    "bad-close": "failed",
    "bad-sync": "failed",
    dirty: "failed",
    healthy: "rebuilt",
  });
  for (const [agentId, close] of closeSpies) {
    expect(close, agentId).toHaveBeenCalledTimes(1);
  }
  for (const result of results.filter((candidate) => candidate.status === "failed")) {
    expect(result.warning).toContain(`openclaw memory index --agent ${result.agentId}`);
  }
  expect(JSON.stringify(results)).not.toContain("private provider response");
  expect(JSON.stringify(results)).not.toContain("private close response");
});

it("does not open unrelated, unconfigured, or retained custom-path memory stores", async () => {
  const current = path.join(state.agentDir("main"), "openclaw-agent.sqlite");
  const retained = path.join(state.agentDir("retired"), "openclaw-agent.sqlite");
  const customDir = state.path("custom-agent");
  const custom = path.join(customDir, "openclaw-agent.sqlite");
  const unrelated = path.join(state.agentDir("unrelated"), "openclaw-agent.sqlite");
  await Promise.all(
    [current, retained, custom, unrelated].map((store) =>
      fs.mkdir(path.dirname(store), { recursive: true }),
    ),
  );
  await state.writeConfig({
    agents: {
      ownership: "explicit",
      entries: { main: {}, custom: { agentDir: customDir }, unrelated: {} },
    },
  });
  const selected = manager();
  const sync = vi.spyOn(selected, "sync");
  const close = vi.spyOn(selected, "close");
  plugin.open.mockResolvedValue({ manager: selected, searchRuntimeRegistered: true });

  const results = await rebuildPortedAgentMemory({
    stateDir: state.stateDir,
    stores: [current, current, retained, custom],
  });
  expectStatuses(results, { custom: "failed", main: "rebuilt", retired: "failed" });
  expect(plugin.open).toHaveBeenCalledTimes(1);
  expect(plugin.open.mock.calls[0]?.[0].agentId).toBe("main");
  expect(sync).toHaveBeenCalledTimes(1);
  expect(sync).toHaveBeenCalledWith({ reason: "cli", force: true });
  expect(close).toHaveBeenCalledTimes(1);
  await expect(
    fs.stat(path.join(state.agentDir("custom"), "openclaw-agent.sqlite")),
  ).rejects.toMatchObject({ code: "ENOENT" });
});

it("reports a retained sibling under its registered owner without an unreachable retry", async () => {
  await state.writeConfig({
    agents: { ownership: "explicit", entries: { scribe: {}, former: {} } },
  });
  const current = path.join(state.agentDir("scribe"), "openclaw-agent.sqlite");
  const retained = path.join(state.agentDir("former"), "openclaw-agent.sqlite");
  for (const store of [current, retained]) {
    openOpenClawAgentDatabase({ agentId: "scribe", env: state.env, path: store });
  }
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
  plugin.open.mockResolvedValue({ manager: manager(), searchRuntimeRegistered: true });

  const results = await rebuildPortedAgentMemory({
    stateDir: state.stateDir,
    stores: [current, retained],
  });

  expect(plugin.open).toHaveBeenCalledTimes(1);
  expect(results.find((result) => result.path === current)).toMatchObject({
    agentId: "scribe",
    status: "rebuilt",
  });
  const skipped = results.find((result) => result.path === retained);
  expect(skipped).toMatchObject({ agentId: "scribe", status: "failed" });
  expect(skipped?.warning).toContain(retained);
  expect(skipped?.warning).not.toContain("openclaw memory index --agent");
});

it("uses the owner stored in each database over stale registrations and folder names", async () => {
  await state.writeConfig({ agents: { ownership: "explicit", entries: { alpha: {} } } });
  const [current, copied] = await agentStores(["alpha", "alpha-old"]);
  const moved = path.join(state.path("elsewhere"), "openclaw-agent.sqlite");
  const open = (agentId: string, store: string) => {
    openOpenClawAgentDatabase({ agentId, env: state.env, path: store });
    closeOpenClawAgentDatabasesForTest();
  };
  open("zulu", current!);
  await fs.rm(path.dirname(current!), { recursive: true });
  open("alpha", current!);
  await fs.copyFile(current!, copied!);
  open("alpha", moved);
  const { db } = openOpenClawStateDatabase({ env: state.env });
  const stale = db
    .prepare("DELETE FROM agent_databases WHERE agent_id = 'alpha' AND path LIKE '%alpha%'")
    .run();
  const older = db
    .prepare(
      "UPDATE agent_databases SET schema_version = schema_version - 1 WHERE path LIKE '%elsewhere%'",
    )
    .run();
  expect([Number(stale.changes), Number(older.changes)]).toEqual([1, 1]);
  closeOpenClawStateDatabaseForTest();
  plugin.open.mockResolvedValue({ manager: manager(), searchRuntimeRegistered: true });

  const results = await rebuildPortedAgentMemory({
    stateDir: state.stateDir,
    stores: [current!, copied!, moved],
  });

  expect(plugin.open).toHaveBeenCalledTimes(1);
  expect(results).toHaveLength(3);
  for (const [store, status] of [
    [current, "rebuilt"],
    [copied, "failed"],
    [moved, "failed"],
  ]) {
    const result = results.find((candidate) => candidate.path === store);
    expect(result).toMatchObject({ agentId: "alpha", status });
    expect(result?.warning ?? "").not.toContain("openclaw memory index --agent");
  }
});

it.each(["before", "after"] as const)(
  "offers an index retry only for a verified current store when ownership rejects %s the rebuild",
  async (rejects) => {
    await state.writeConfig({
      agents: { ownership: "explicit", entries: { scribe: {}, former: {} } },
    });
    const stores = await agentStores(["scribe", "former"]);
    for (const store of stores) {
      openOpenClawAgentDatabase({ agentId: "scribe", env: state.env, path: store });
    }
    closeOpenClawAgentDatabasesForTest();
    closeOpenClawStateDatabaseForTest();
    plugin.open.mockResolvedValue({ manager: manager(), searchRuntimeRegistered: true });
    ownership.rejects = rejects;

    const results = await rebuildPortedAgentMemory({ stateDir: state.stateDir, stores });

    const [current, retained] = stores.map((store) =>
      results.find((result) => result.path === store),
    );
    if (rejects === "before") {
      expect(current?.warning).toContain(stores[0]);
      expect(current?.warning).not.toContain("openclaw memory index --agent");
    } else {
      expect(current?.warning).toContain("openclaw memory index --agent scribe");
    }
    expect(retained).toMatchObject({ status: "failed" });
    expect(retained?.warning).toContain(stores[1]);
    expect(retained?.warning).not.toContain("openclaw memory index --agent");
  },
);

it("resolves each agent's embedding SecretRef without a peer's missing key blocking it", async () => {
  vi.stubEnv("OPENCLAW_TEST_PORT_MEMORY_READY", "synthetic-memory-value");
  vi.stubEnv("OPENCLAW_TEST_PORT_MEMORY_MISSING", undefined);
  const agents = ["missing", "ready"];
  await state.writeConfig({
    memory: { search: { provider: "openai" } },
    agents: {
      ownership: "explicit",
      entries: Object.fromEntries(
        agents.map((agentId) => [
          agentId,
          memoryAgent(`OPENCLAW_TEST_PORT_MEMORY_${agentId.toUpperCase()}`),
        ]),
      ),
    },
  });
  const stores = await agentStores(agents);
  plugin.open.mockResolvedValue({ manager: manager(), searchRuntimeRegistered: true });

  const results = await rebuildPortedAgentMemory({ stateDir: state.stateDir, stores });
  expectStatuses(results, { missing: "failed", ready: "rebuilt" });
  expect(plugin.open).toHaveBeenCalledTimes(1);
  const acquired = plugin.open.mock.calls[0]?.[0];
  expect(acquired?.agentId).toBe("ready");
  expect(acquired?.cfg.agents?.entries?.ready?.memory?.search?.remote?.apiKey).toBe(
    "synthetic-memory-value",
  );
  expect(JSON.stringify(results)).not.toContain("synthetic-memory-value");
});

function overlappingSyncs(expected: number) {
  let active = 0;
  let peak = 0;
  let started = 0;
  const allStarted = Promise.withResolvers<void>();
  return {
    peak: () => peak,
    sync: async () => {
      active += 1;
      started += 1;
      peak = Math.max(peak, active);
      if (started >= expected) {
        allStarted.resolve();
      }
      await allStarted.promise;
      active -= 1;
    },
  };
}

it("overlaps agent rebuilds up to the host limit and isolates one agent's failure", async () => {
  host.rebuildConcurrency = 3;
  const agents = ["alpha", "beta", "broken", "delta"];
  await state.writeConfig({
    agents: { ownership: "explicit", entries: Object.fromEntries(agents.map((id) => [id, {}])) },
  });
  const stores = await agentStores(agents);
  const syncs = overlappingSyncs(3);
  plugin.open.mockImplementation(async ({ agentId }) => ({
    manager: manager({
      sync: async () => {
        await syncs.sync();
        if (agentId === "broken") {
          throw new Error("private provider response");
        }
      },
    }),
    searchRuntimeRegistered: true,
  }));

  const results = await rebuildPortedAgentMemory({ stateDir: state.stateDir, stores });
  expect(syncs.peak()).toBe(3);
  expectStatuses(results, {
    alpha: "rebuilt",
    beta: "rebuilt",
    broken: "failed",
    delta: "rebuilt",
  });
  expect(results.find(({ agentId }) => agentId === "broken")?.warning).toContain(
    "openclaw memory index --agent broken",
  );
  expect(JSON.stringify(results)).not.toContain("private provider response");
});

it("rebuilds one agent at a time when the host allows no fanout", async () => {
  host.rebuildConcurrency = 1;
  const agents = ["alpha", "beta", "gamma"];
  await state.writeConfig({
    agents: { ownership: "explicit", entries: Object.fromEntries(agents.map((id) => [id, {}])) },
  });
  const stores = await agentStores(agents);
  const syncs = overlappingSyncs(1);
  plugin.open.mockImplementation(async () => ({
    manager: manager({ sync: syncs.sync }),
    searchRuntimeRegistered: true,
  }));

  const results = await rebuildPortedAgentMemory({ stateDir: state.stateDir, stores });
  expect(syncs.peak()).toBe(1);
  expectStatuses(results, { alpha: "rebuilt", beta: "rebuilt", gamma: "rebuilt" });
});
