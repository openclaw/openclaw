import { afterEach, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { diffConfigPaths } from "./config-diff.js";
import { buildGatewayReloadPlan } from "./config-reload-plan.js";
import { createDefaultGatewayReloadState } from "./server-reload-handlers.config.test-support.js";
import { createGatewayReloadHandlers } from "./server-reload-hot.js";

const mocks = vi.hoisted(() => ({
  advancePreparedModelRuntimeConfig: vi.fn(),
  markPreparedModelRuntimeSnapshotsStale: vi.fn(),
  refreshPreparedModelRuntimeSnapshots: vi.fn(async () => {}),
  refreshContextWindowCache: vi.fn(async () => {}),
}));

// mock-isolation: Observe hot-reload model/context work counts without loading provider catalogs.
vi.mock("../agents/prepared-model-runtime.js", () => ({
  advancePreparedModelRuntimeConfig: mocks.advancePreparedModelRuntimeConfig,
  beginPreparedModelRuntimePluginDrain: () => ({ pendingPublication: false, release: () => {} }),
  markPreparedModelRuntimeSnapshotsStale: mocks.markPreparedModelRuntimeSnapshotsStale,
  rejectPendingPreparedModelRuntimeReplacement: vi.fn(),
  refreshPreparedModelRuntimeSnapshots: mocks.refreshPreparedModelRuntimeSnapshots,
}));

vi.mock("../agents/context.js", () => ({
  refreshContextWindowCache: mocks.refreshContextWindowCache,
}));

afterEach(() => {
  vi.clearAllMocks();
  clearRuntimeConfigSnapshot();
});

it("retires removed agents on detach-only hot reload without refreshing bystanders", async () => {
  const initialConfig: OpenClawConfig = {
    agents: {
      ownership: "explicit",
      entries: {
        main: {},
        bystander: { model: "anthropic/claude-sonnet-4-6" },
        "detached-a": { model: "openai/gpt-5.4" },
        "detached-b": {},
      },
    },
  };
  const nextConfig: OpenClawConfig = {
    agents: {
      ownership: "explicit",
      entries: {
        main: {},
        bystander: { model: "anthropic/claude-sonnet-4-6" },
      },
    },
  };
  setRuntimeConfigSnapshot(initialConfig, initialConfig);
  const scheduler = createTestGatewayScheduler();
  let state = createDefaultGatewayReloadState();
  const noopLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  try {
    const { applyHotReload } = createGatewayReloadHandlers({
      deps: {} as never,
      broadcast: vi.fn(),
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      startChannel: vi.fn(async () => {}),
      stopChannel: vi.fn(async () => {}),
      reloadPlugins: vi.fn(async () => ({ activeChannels: new Set() })),
      getPluginRegistry: () => createEmptyPluginRegistry(),
      pruneInactiveChannelAccountState: vi.fn(),
      logHooks: noopLog,
      logBrowser: noopLog,
      logChannels: noopLog,
      logCron: noopLog,
      logReload: noopLog,
      scheduler,
      cronReconciliation: { invalidate: vi.fn() } as never,
      requestRecoveryRestart: () => ({ status: "emitted", settle: vi.fn() }),
    });
    const plan = buildGatewayReloadPlan([
      ...diffConfigPaths(initialConfig, nextConfig),
      "agents.ownership",
    ]);

    const outcome = await applyHotReload(plan, nextConfig);

    expect(outcome).toBe("applied");
    expect(mocks.markPreparedModelRuntimeSnapshotsStale).not.toHaveBeenCalled();
    expect(mocks.refreshPreparedModelRuntimeSnapshots).not.toHaveBeenCalled();
    expect(mocks.refreshContextWindowCache).not.toHaveBeenCalled();
    expect(mocks.advancePreparedModelRuntimeConfig).toHaveBeenCalledExactlyOnceWith(nextConfig, {
      retireAgentIds: new Set(["detached-a", "detached-b"]),
    });
  } finally {
    await scheduler.stop();
  }
});
