import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { listAgentIds } from "../agents/agent-roster.js";
import { resolveAgentConfig } from "../agents/agent-scope-config.js";
import {
  isImplicitMemoryEmbeddingEraVersion,
  LAST_IMPLICIT_MEMORY_EMBEDDING_RELEASE,
  listImplicitMemoryEmbeddingAgents,
} from "./implicit-memory-embedding-era.js";
import { resolveAgentModelPrimaryValue } from "./model-input.js";
import type { OpenClawConfig } from "./types.openclaw.js";
import { compareOpenClawVersions } from "./version.js";

const LAST_IMPLICIT_PRIMARY_RELEASE = "2026.11.6";

export function isImplicitPrimaryEraConfig(
  cfg: OpenClawConfig | undefined,
  unstampedVersion?: string | null,
): boolean {
  const touched = cfg?.meta?.lastTouchedVersion ?? unstampedVersion;
  return (
    touched === undefined ||
    (touched !== null &&
      (compareOpenClawVersions(touched, LAST_IMPLICIT_PRIMARY_RELEASE) ?? 1) <= 0)
  );
}

function hasAgentWithoutPrimary(cfg: OpenClawConfig): boolean {
  if (resolveAgentModelPrimaryValue(cfg.agents?.defaults?.model)) {
    return false;
  }
  return listAgentIds(cfg).some(
    (agentId) => !resolveAgentModelPrimaryValue(resolveAgentConfig(cfg, agentId)?.model),
  );
}

export function resolveConfigWriteTouchedVersion(
  cfg: OpenClawConfig,
  previousRaw: unknown,
  version: string,
): string | undefined {
  const pendingPrimary = hasAgentWithoutPrimary(cfg);
  const pendingMemory = listImplicitMemoryEmbeddingAgents(cfg).length > 0;
  if (!isRecord(previousRaw) || !(pendingPrimary || pendingMemory)) {
    return version;
  }
  const meta = isRecord(previousRaw.meta) ? previousRaw.meta : undefined;
  const previous =
    typeof meta?.lastTouchedVersion === "string" ? meta.lastTouchedVersion : undefined;
  if (cfg.meta?.lastTouchedVersion === version && previous !== version) {
    return version;
  }
  const holds = (lastRelease: string, era: boolean) =>
    era && (compareOpenClawVersions(version, lastRelease) ?? 1) > 0;
  return (pendingPrimary &&
    holds(
      LAST_IMPLICIT_PRIMARY_RELEASE,
      isImplicitPrimaryEraConfig({ meta: { lastTouchedVersion: previous } }),
    )) ||
    (pendingMemory &&
      holds(LAST_IMPLICIT_MEMORY_EMBEDDING_RELEASE, isImplicitMemoryEmbeddingEraVersion(previous)))
    ? previous
    : version;
}
