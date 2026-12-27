import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { listAgentIds } from "../../../agents/agent-roster.js";
import { resolveAgentConfig } from "../../../agents/agent-scope-config.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { compareOpenClawVersions } from "../../../config/version.js";
import { evaluateOpenAIAuth } from "./implicit-openai-primary.js";

const LAST_IMPLICIT_MEMORY_EMBEDDING_RELEASE = "2026.12.21";

function isImplicitMemoryEmbeddingEraConfig(cfg: OpenClawConfig): boolean {
  const touched = cfg.meta?.lastTouchedVersion;
  return (
    touched === undefined ||
    (compareOpenClawVersions(touched, LAST_IMPLICIT_MEMORY_EMBEDDING_RELEASE) ?? 1) <= 0
  );
}

function hasRemoteCredential(remote: unknown): boolean {
  if (!isRecord(remote)) {
    return false;
  }
  const headers = isRecord(remote.headers) ? Object.keys(remote.headers) : [];
  return (
    remote.apiKey !== undefined ||
    headers.some((header) => header.toLowerCase() === "authorization")
  );
}

export async function preserveImplicitOpenAIMemorySearch(
  cfg: OpenClawConfig,
  options: { env: NodeJS.ProcessEnv },
): Promise<{ config: OpenClawConfig; changes: string[] }> {
  const unchanged = { config: cfg, changes: [] };
  const search = cfg.memory?.search;
  if (
    search?.provider !== undefined ||
    search?.enabled === false ||
    !isImplicitMemoryEmbeddingEraConfig(cfg)
  ) {
    return unchanged;
  }
  const implicitAgents = listAgentIds(cfg).filter((agentId) => {
    const override = resolveAgentConfig(cfg, agentId)?.memory?.search;
    return override?.provider === undefined && override?.enabled !== false;
  });
  if (implicitAgents.length === 0) {
    return unchanged;
  }
  let usedOpenAI = hasRemoteCredential(search?.remote);
  for (const agentId of implicitAgents) {
    if (usedOpenAI) {
      break;
    }
    const auth = await evaluateOpenAIAuth(cfg, agentId, options.env);
    usedOpenAI = auth?.availability === true && auth.selectedAuthMode !== "oauth";
  }
  if (!usedOpenAI) {
    return unchanged;
  }
  return {
    config: { ...cfg, memory: { ...cfg.memory, search: { ...search, provider: "openai" } } },
    changes: [
      'Set memory.search.provider to "openai": earlier releases used OpenAI embeddings for memory search when no provider was configured.',
    ],
  };
}
