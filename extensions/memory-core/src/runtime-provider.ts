import type { MemoryPluginRuntime } from "openclaw/plugin-sdk/memory-core-host-runtime-core";
import { resolveMemoryBackendConfig } from "openclaw/plugin-sdk/memory-core-host-runtime-files";
import { normalizeAgentId } from "openclaw/plugin-sdk/routing";
import { configureMemoryCoreState } from "./memory-core-state.js";
import {
  closeAllMemorySearchManagers,
  closeMemorySearchManager,
  getMemorySearchManager,
} from "./memory/index.js";
import {
  getMemoryManagerLifecycle,
  isMemoryIndexingLive,
  prepareMemoryManagerReload,
} from "./memory/lifecycle.js";
import type { MemoryCoreRuntimeHost } from "./memory/runtime-host.js";

export function createMemoryRuntime(host: MemoryCoreRuntimeHost) {
  if (host.openKeyedStore) {
    configureMemoryCoreState(host.openKeyedStore);
  }

  const openManager: MemoryPluginRuntime["getMemorySearchManager"] = async (params) =>
    await getMemorySearchManager({
      ...params,
      ...(host.acquireLocalService ? { acquireLocalService: host.acquireLocalService } : {}),
      runInBackgroundContext: host.runInBackgroundContext,
    });

  return {
    async searchForCli(params) {
      const { searchMemoryForCli } = await import("./memory-search-operation.js");
      return searchMemoryForCli(params);
    },
    prepareReload: prepareMemoryManagerReload,
    getMemorySearchManager: openManager,
    resolveMemoryBackendConfig,
    async authorizeSearchHits(params) {
      const { filterMemorySearchHitsBySessionVisibility } =
        await import("./session-search-visibility.js");
      return await filterMemorySearchHitsBySessionVisibility(params);
    },
    closeAllMemorySearchManagers,
    async closeMemorySearchManager(params) {
      await closeMemorySearchManager(params);
      const agentId = normalizeAgentId(params.agentId);
      if (!isMemoryIndexingLive(agentId) || getMemoryManagerLifecycle().gatewaySignal?.aborted) {
        return;
      }
      const reopen = () => openManager({ cfg: params.cfg, agentId });
      void (host.runInBackgroundContext ? host.runInBackgroundContext(reopen) : reopen());
    },
  } satisfies MemoryPluginRuntime;
}
