import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MemorySearchManager } from "../../packages/memory-host-sdk/src/host/search-manager.types.js";
import * as localState from "../cli/local-state-owner.js";
import { getScopedDatabaseEngineSelection } from "../infra/database-engine/context.js";
import { captureGatewayStateOwner } from "../infra/gateway-state-owner.js";
import type { getActiveMemorySearchManagerCore } from "../plugins/memory-runtime.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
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

it("rebuilds under fresh configured custody and keeps that custody through plugin close", async () => {
  const stores = await agentStores(["main"]);
  const originalWorkspace = state.path("before-port");
  const publishedWorkspace = state.path("after-port");
  await state.writeConfig({ agents: { entries: { main: { workspace: originalWorkspace } } } });
  let previousOwner: ReturnType<typeof captureGatewayStateOwner>;
  await localState.runWithLocalStateOwner({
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

it("reports the owner of a retained store without suggesting a rebuild of its active sibling", async () => {
  await state.writeConfig({ agents: { ownership: "explicit", entries: { scribe: {} } } });
  const active = path.join(state.agentDir("scribe"), "openclaw-agent.sqlite");
  const retained = path.join(state.agentDir("former"), "openclaw-agent.sqlite");
  for (const file of [active, retained]) {
    openOpenClawAgentDatabase({ agentId: "scribe", path: file, env: state.env });
  }
  await closeOpenClawAgentDatabasesAsync(state.stateDir);

  plugin.open.mockResolvedValue({ manager: manager(), searchRuntimeRegistered: true });
  const results = await rebuildPortedAgentMemory({
    stateDir: state.stateDir,
    stores: [active, retained],
  });
  expect(results).toHaveLength(2);
  expect(results.find((row) => row.path === active)).toMatchObject({
    agentId: "scribe",
    status: "rebuilt",
  });
  const historical = results.find((row) => row.path === retained);
  expect(historical).toMatchObject({
    agentId: "scribe",
    retained: true,
    status: "failed",
    warning: expect.stringContaining("Retained store"),
  });
  expect(historical?.warning).not.toContain("memory index");
  expect(plugin.open).toHaveBeenCalledTimes(1);
});

it("gives safe recovery guidance when the offline owner is unavailable", async () => {
  const stores = await agentStores(["scribe", "former"]);
  const owner = vi
    .spyOn(localState, "runWithLocalStateOwner")
    .mockRejectedValueOnce(new Error("private owner details"));
  try {
    const results = await rebuildPortedAgentMemory({ stateDir: state.stateDir, stores });
    expect(results).toHaveLength(2);
    for (const result of results) {
      expect(result.ownershipUnresolved).toBe(true);
      expect(result.warning).toContain("Wait for other local commands");
      expect(result.warning).toContain("active store");
      expect(result.warning).not.toContain("memory index --agent");
      expect(result.warning).not.toContain("private owner details");
    }
    expect(plugin.open).not.toHaveBeenCalled();
  } finally {
    owner.mockRestore();
  }
});

it("reports a conflicting custom path without blocking a healthy store", async () => {
  const agentDir = state.path("archive");
  const conflict = path.join(agentDir, "openclaw-agent.sqlite");
  const active = path.join(state.agentDir("scribe"), "openclaw-agent.sqlite");
  await state.writeConfig({
    agents: { ownership: "explicit", entries: { scribe: {}, indexer: { agentDir } } },
  });
  openOpenClawAgentDatabase({ agentId: "scribe", path: conflict, env: state.env });
  await closeOpenClawAgentDatabasesAsync(state.stateDir);
  await fs.mkdir(state.agentDir("scribe"), { recursive: true });
  plugin.open.mockResolvedValue({ manager: manager(), searchRuntimeRegistered: true });

  const results = await rebuildPortedAgentMemory({
    stateDir: state.stateDir,
    stores: [active, conflict],
  });
  expect(results.find((row) => row.path === active)?.status).toBe("rebuilt");
  const blocked = results.find((row) => row.path === conflict);
  expect(blocked).toMatchObject({ status: "failed", ownershipUnresolved: true });
  expect(blocked?.warning).not.toContain("memory index");
  expect(plugin.open).toHaveBeenCalledTimes(1);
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
