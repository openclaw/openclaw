import { listAgentIds } from "../agents/agent-roster.js";
import { resolveAgentConfig } from "../agents/agent-scope-config.js";
import type { OpenClawConfig } from "./types.openclaw.js";
import { compareOpenClawVersions } from "./version.js";

export const LAST_IMPLICIT_MEMORY_EMBEDDING_RELEASE = "2026.12.21";

export function isImplicitMemoryEmbeddingEraVersion(touched: string | undefined): boolean {
  return (
    touched === undefined ||
    (compareOpenClawVersions(touched, LAST_IMPLICIT_MEMORY_EMBEDDING_RELEASE) ?? 1) <= 0
  );
}

export function isImplicitMemoryEmbeddingEraConfig(cfg: OpenClawConfig | undefined): boolean {
  return isImplicitMemoryEmbeddingEraVersion(cfg?.meta?.lastTouchedVersion);
}

export function listImplicitMemoryEmbeddingAgents(cfg: OpenClawConfig): string[] {
  const search = cfg.memory?.search;
  if (search?.provider !== undefined || search?.enabled === false) {
    return [];
  }
  return listAgentIds(cfg).filter((agentId) => {
    const override = resolveAgentConfig(cfg, agentId)?.memory?.search;
    return override?.provider === undefined && override?.enabled !== false;
  });
}
