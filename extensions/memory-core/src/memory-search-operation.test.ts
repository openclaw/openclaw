import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { MemorySearchManager } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { resetPluginStateStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { createTestPluginServiceScheduler } from "openclaw/plugin-sdk/plugin-test-api";
import {
  createPluginRegistryFixture,
  registerTestPlugin,
} from "openclaw/plugin-sdk/plugin-test-contracts";
import {
  createPluginRecord,
  createPluginRegistryOwner,
  disposePluginRegistryInstances,
  getActivePluginRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { closeOpenClawStateDatabaseAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import plugin from "../index.js";
import {
  resetMemoryToolMockState,
  setMemoryWorkspaceDir,
} from "./memory-tool-manager.test-mocks.js";
import { withMemoryWorkspaceLock } from "./memory-workspace-lock.js";
import { recallResult } from "./recall-result.test-support.js";
import * as recallStore from "./short-term-promotion-store.js";
import {
  rankShortTermPromotionCandidates,
  readShortTermRecallEntries,
} from "./short-term-promotion.js";
import {
  configureMemoryCoreDreamingStateForTests,
  resetMemoryCoreDreamingStateForTests,
} from "./test-helpers.js";

const roots = useAutoCleanupTempDirTracker(afterEach);

afterEach(async () => {
  await closeOpenClawStateDatabaseAsync();
  resetPluginStateStoreForTests();
  resetMemoryCoreDreamingStateForTests();
  vi.unstubAllEnvs();
});

it("makes routed CLI recalls available to dreaming in the requested agent workspace", async () => {
  const root = roots.make("memory-search-recall-");
  const workspaceDir = path.join(root, "qa");
  const otherWorkspace = path.join(root, "main");
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  const { registry, config } = createPluginRegistryFixture({
    agents: { entries: { main: { workspace: otherWorkspace }, qa: { workspace: workspaceDir } } },
    plugins: { entries: { "memory-core": { config: { dreaming: { enabled: true } } } } },
  });
  registerTestPlugin({
    registry,
    config,
    record: createPluginRecord({ id: "memory-core", kind: "memory", memorySlotSelected: true }),
    register: plugin.register,
  });
  const previousRegistry = getActivePluginRegistry();
  resetMemoryCoreDreamingStateForTests();
  const runtime = registry.registry.memoryCapabilities[0]?.capability.runtime;
  assert(typeof runtime?.searchForCli === "function");
  const hit = {
    path: "memory/2026-10-10.md",
    startLine: 1,
    endLine: 1,
    score: 0.9,
    snippet: "NEBULA-73 belongs in durable memory.",
    source: "memory" as const,
  };
  await fs.mkdir(path.join(workspaceDir, "memory"), { recursive: true });
  await fs.writeFile(path.join(workspaceDir, hit.path), `${hit.snippet}\n`);
  const search = vi.fn(async () => [hit]);
  const manager: MemorySearchManager = {
    search,
    status: () => ({ backend: "builtin", provider: "none", dirty: false, workspaceDir }),
    readFile: async ({ relPath }) => ({ status: "not_found", path: relPath, text: "" }),
    probeEmbeddingAvailability: async () => ({ ok: false, error: "Unused fixture probe" }),
    probeVectorAvailability: async () => false,
  };
  try {
    setActivePluginRegistry(registry.registry);
    for (const query of ["nebula canary", "durable memory", "which canary"]) {
      const result = await runtime.searchForCli({
        manager,
        cfg: config,
        agentId: "qa",
        query,
        assertCurrent() {},
      });
      expect(result.results).toEqual([hit]);
      expect(result.warning).toBeUndefined();
    }
    expect(search).toHaveBeenLastCalledWith("which canary", {
      sessionKey: "agent:qa:cli:direct:memory-search",
      maxResults: undefined,
      minScore: undefined,
    });
    await configureMemoryCoreDreamingStateForTests();
    const thresholds = { minScore: 0, minRecallCount: 3, minUniqueQueries: 3 };
    expect(await rankShortTermPromotionCandidates({ workspaceDir, ...thresholds })).toEqual([
      expect.objectContaining({ path: hit.path, recallCount: 3, uniqueQueries: 3 }),
    ]);
    expect(
      await rankShortTermPromotionCandidates({ workspaceDir: otherWorkspace, ...thresholds }),
    ).toEqual([]);
  } finally {
    if (previousRegistry) {
      setActivePluginRegistry(previousRegistry);
    } else {
      resetPluginRuntimeStateForTest();
    }
    await disposePluginRegistryInstances(registry.registry);
  }
});

it.each(["staged", "queued", "published", "between operations"] as const)(
  "records a surfaced memory across replacement with %s timing",
  async (phase) => {
    const root = roots.make("memory-search-reload-");
    const workspaceDir = path.join(root, "workspace");
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    const config = {
      agents: { entries: { main: { workspace: workspaceDir } } },
      plugins: { entries: { "memory-core": { config: { dreaming: { enabled: true } } } } },
    };
    setRuntimeConfigSnapshot(config);
    const started = createDeferred<void>();
    const release = createDeferred<void>();
    resetMemoryToolMockState({
      searchImpl: async () => {
        started.resolve();
        await release.promise;
        return [recallResult];
      },
    });
    setMemoryWorkspaceDir(workspaceDir);
    const load = () => {
      const { registry } = createPluginRegistryFixture(config);
      const record = createPluginRecord({
        id: "memory-core",
        kind: "memory",
        memorySlotSelected: true,
        generationOverlap: true,
        contracts: { tools: ["memory_search", "memory_get", "intent"] },
      });
      registerTestPlugin({
        registry,
        config,
        record,
        register(api) {
          assert(api.lifecycle.runInBackgroundContext && api.lifecycle.onDispose);
          api.lifecycle.runInBackgroundContext(() => plugin.register(api));
          api.lifecycle.onDispose(() => stop());
        },
      });
      const service = registry.registry.services.find(
        (item) => item.id === "memory-core-dreaming",
      )?.service;
      assert(service?.apiVersion === 2);
      const context = {
        config,
        stateDir: root,
        logger: { info() {}, warn() {}, error() {} },
        scheduler: createTestPluginServiceScheduler(),
        getCron: () => undefined,
      };
      const stop = async () => {
        await service.stop?.(context);
        await context.scheduler.stop();
      };
      return {
        registry: registry.registry,
        start: () => service.start(context),
      };
    };
    const prior = getActivePluginRegistry();
    const first = load();
    setActivePluginRegistry(first.registry);
    const owner = createPluginRegistryOwner(first.registry);
    const next = load();
    try {
      await first.start();
      const tool = first.registry.tools
        .find((item) => item.names.includes("memory_search"))
        ?.factory({ config, agentId: "main" });
      assert(tool && !Array.isArray(tool));
      const searching = tool.execute("search", { query: "backup", corpus: "memory" });
      await Promise.race([started.promise, searching]);
      await next.start();
      const publish = () => {
        setActivePluginRegistry(next.registry);
        owner.publish(next.registry, async () => {});
      };
      const finish = async () => {
        release.resolve();
        expect((await searching).details).toMatchObject({ results: [{ path: recallResult.path }] });
        await vi.dynamicImportSettled();
      };
      if (phase === "between operations") {
        const read = recallStore.readStore;
        const prepared = createDeferred<void>();
        const resume = createDeferred<void>();
        const spy = vi.spyOn(recallStore, "readStore").mockImplementationOnce(async (...args) => {
          const value = await read(...args);
          prepared.resolve();
          await resume.promise;
          return value;
        });
        try {
          await finish();
          await prepared.promise;
          publish();
        } finally {
          resume.resolve();
          spy.mockRestore();
        }
      } else if (phase === "queued") {
        await withMemoryWorkspaceLock(workspaceDir, async () => {
          await finish();
          publish();
        });
      } else {
        if (phase === "published") {
          publish();
        }
        await finish();
      }
      await configureMemoryCoreDreamingStateForTests();
      const entries = await withMemoryWorkspaceLock(workspaceDir, () =>
        readShortTermRecallEntries({ workspaceDir }),
      );
      expect(entries).toMatchObject([{ path: recallResult.path, recallCount: 1 }]);
    } finally {
      release.resolve();
      if (phase === "staged") {
        await disposePluginRegistryInstances(next.registry);
      }
      const { pluginFailures } = await owner.close();
      if (prior) {
        setActivePluginRegistry(prior);
      }
      clearRuntimeConfigSnapshot();
      expect(pluginFailures).toEqual([]);
    }
  },
);
