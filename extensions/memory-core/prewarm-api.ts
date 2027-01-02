import { listAgentIds } from "openclaw/plugin-sdk/agent-scope-runtime";
import {
  resolveMemorySearchSyncConfig,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/memory-core-host-engine-foundation";

export async function prewarmMemorySearchWorker(cfg: OpenClawConfig): Promise<void> {
  if (!listAgentIds(cfg).some((id) => resolveMemorySearchSyncConfig(cfg, id))) {
    return;
  }
  const runtime = await import("./src/memory/manager-cpu-worker-runtime.js");
  await runtime.prewarmMemorySearchWorker();
}

export async function prewarmMemorySearch(params: {
  cfg: OpenClawConfig;
  agentId: string;
}): Promise<void> {
  if (!resolveMemorySearchSyncConfig(params.cfg, params.agentId)) {
    return;
  }
  const runtime = await import("./src/memory/manager-cpu-worker-runtime.js");
  runtime.startMemorySearchWorker();
}
