import { cleanupSessionResources } from "@openclaw/ai/internal/session-resources";
import {
  listRegisteredAgentHarnesses,
  disposeRegisteredAgentHarnesses,
} from "../agents/harness/registry.js";
import {
  hasProviderTransportDispatcherPool,
  stopActiveManagedProviderLocalServices,
} from "../agents/provider-runtime-lifecycle.js";
import { getActiveMcpLoopbackRuntime } from "../gateway/mcp-http.loopback-runtime.js";
import { throwSettledAggregate } from "../infra/error-graph-internal.js";
import { cleanupSnapshotOperations } from "../infra/sqlite-readonly-location-cleanup.js";
import { hasMemoryRuntime } from "../plugins/memory-state.js";
import { markPluginRegistryRetired } from "../plugins/registry-lifecycle.js";
import { finalizeActiveDebugProxyCaptures } from "../proxy-capture/runtime-cleanup.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db-lifecycle.js";
import { hasOpenClawAgentDatabaseAsyncResources } from "../state/openclaw-agent-db-resources.js";
import type { CliHarnessCleanup } from "./runtime-cleanup-scope.js";
import { runCliDisposer, waitForPendingCliDisposers } from "./runtime-cleanup.js";

export async function finalizeCliResources(cleanup?: CliHarnessCleanup): Promise<void> {
  const runCleanup = cleanup?.pluginResources?.runCleanup;
  const finalizers: Record<string, () => Promise<void>> = {
    "agent-harnesses": async () => {
      const registered = listRegisteredAgentHarnesses();
      if (!cleanup) {
        if (registered.length > 0) {
          await disposeRegisteredAgentHarnesses();
        }
        return;
      }
      try {
        await Promise.all(
          [...cleanup.harnesses].map(([harness, dispose]) =>
            runCliDisposer(`agent-harness/${harness.id}`, dispose, runCleanup),
          ),
        );
      } finally {
        // Loader caches outlive operation metadata. Retire only registries used by
        // this terminal process command so their disposed harnesses cannot be reused.
        for (const registry of cleanup.registries) {
          markPluginRegistryRetired(registry);
        }
        cleanup.harnesses.clear();
        cleanup.registries.clear();
      }
    },
    "ai-session-resources": async () => {
      // Cleanup must not initialize an otherwise unused provider runtime.
      cleanupSessionResources();
    },
    "skills-watchers": async () => {
      if (cleanup) {
        // Only the executable owner retires process-wide skill observation.
        await cleanup.closeSkillsWatchers();
      }
    },
    "provider-local-services": stopActiveManagedProviderLocalServices,
    "provider-transport-dispatchers": async () => {
      if (hasProviderTransportDispatcherPool()) {
        const { closeProviderTransportDispatcherPool } =
          await import("../agents/provider-transport-dispatcher-pool.js");
        await closeProviderTransportDispatcherPool();
      }
    },
    "mcp-loopback": async () => {
      if (getActiveMcpLoopbackRuntime()) {
        const { closeMcpLoopbackServer } = await import("../gateway/mcp-http.js");
        await closeMcpLoopbackServer();
      }
    },
    memory: async () => {
      if (hasMemoryRuntime()) {
        const { closeActiveMemorySearchManagersCore } =
          await import("../plugins/memory-runtime.js");
        await closeActiveMemorySearchManagersCore();
      }
    },
    "proxy-capture": finalizeActiveDebugProxyCaptures,
  };
  for (const [name, finalize] of Object.entries(finalizers)) {
    await runCliDisposer(name, finalize, runCleanup);
  }
  if (cleanup?.closeRootPluginRegistry) {
    // Prepared inspections can borrow root plugin instances, and harness cleanup can pin
    // those inspections. Release both after the harnesses and before joining root retirement.
    await waitForPendingCliDisposers();
    if (cleanup.harnessRegistryClaims?.size) {
      const claims = [...cleanup.harnessRegistryClaims];
      await runCliDisposer(
        "agent-harness-registry-claims",
        async () => {
          throwSettledAggregate(
            await Promise.allSettled(claims.map((release) => release())),
            "CLI agent harness registry claims failed to close",
          );
        },
        runCleanup,
      );
      await waitForPendingCliDisposers();
    }
    if (cleanup.closePreparedModelRuntime) {
      await runCliDisposer("prepared-model-runtime", cleanup.closePreparedModelRuntime, runCleanup);
      await waitForPendingCliDisposers();
    }
    await runCliDisposer("plugin-runtime-registry", cleanup.closeRootPluginRegistry, runCleanup);
    await waitForPendingCliDisposers();
  }
  await runCliDisposer(
    "agent-databases",
    async () => {
      if (hasOpenClawAgentDatabaseAsyncResources()) {
        await closeOpenClawAgentDatabasesAsync();
      }
    },
    runCleanup,
  );
  // CLI-owned snapshot workers need asynchronous retirement; process exit is too late.
  await runCliDisposer("sqlite-snapshots", cleanupSnapshotOperations, runCleanup);
}
