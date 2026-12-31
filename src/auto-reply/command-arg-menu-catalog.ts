import { resolveAgentDir } from "../agents/agent-scope.js";
import type { ModelCatalogEntry } from "../agents/model-catalog.types.js";
import type { OpenClawConfig } from "../config/types.js";

export async function loadCommandArgMenuModelCatalog(params: {
  cfg: OpenClawConfig;
  agentId?: string;
}): Promise<ModelCatalogEntry[]> {
  const { loadPublishedPreparedModelCatalog } = await import("../agents/prepared-model-catalog.js");
  return await loadPublishedPreparedModelCatalog({
    config: params.cfg,
    ...(params.agentId
      ? { agentId: params.agentId, agentDir: resolveAgentDir(params.cfg, params.agentId) }
      : {}),
    readOnly: true,
  });
}
