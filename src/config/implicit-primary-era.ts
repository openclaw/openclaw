import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { listAgentIds } from "../agents/agent-roster.js";
import { resolveAgentConfig } from "../agents/agent-scope-config.js";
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
  if (!isRecord(previousRaw) || !hasAgentWithoutPrimary(cfg)) {
    return version;
  }
  const meta = isRecord(previousRaw.meta) ? previousRaw.meta : undefined;
  const previous =
    typeof meta?.lastTouchedVersion === "string" ? meta.lastTouchedVersion : undefined;
  if (cfg.meta?.lastTouchedVersion === version && previous !== version) {
    return version;
  }
  const newerRelease = (compareOpenClawVersions(version, LAST_IMPLICIT_PRIMARY_RELEASE) ?? 1) > 0;
  if (!newerRelease || !isImplicitPrimaryEraConfig({ meta: { lastTouchedVersion: previous } })) {
    return version;
  }
  return previous;
}
