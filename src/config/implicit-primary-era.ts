import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { listAgentIds } from "../agents/agent-roster.js";
import { resolveAgentConfig } from "../agents/agent-scope-config.js";
import { resolveAgentModelPrimaryValue } from "./model-input.js";
import type { OpenClawConfig } from "./types.openclaw.js";
import { compareOpenClawVersions } from "./version.js";

/** The last release that ran an implicit model when config named none. */
const LAST_IMPLICIT_PRIMARY_RELEASE = "2026.11.6";

/** True for a config last written by a release that ran an implicit model. */
export function isImplicitPrimaryEraConfig(
  cfg: OpenClawConfig | undefined,
  unstampedVersion?: string | null,
): boolean {
  // Startup supplies the previous state writer; null means there is no era evidence.
  const touched = cfg?.meta?.lastTouchedVersion ?? unstampedVersion;
  return (
    touched === undefined ||
    (touched !== null &&
      (compareOpenClawVersions(touched, LAST_IMPLICIT_PRIMARY_RELEASE) ?? 1) <= 0)
  );
}

/** True while some agent still relies on the retired implicit model. */
function hasAgentWithoutPrimary(cfg: OpenClawConfig): boolean {
  if (resolveAgentModelPrimaryValue(cfg.agents?.defaults?.model)) {
    return false;
  }
  return listAgentIds(cfg).some(
    (agentId) => !resolveAgentModelPrimaryValue(resolveAgentConfig(cfg, agentId)?.model),
  );
}

/**
 * Doctor decides, with credentials in hand, which model an implicit-era install keeps. Until a
 * primary is configured, ordinary writes retain an existing era stamp or its absence, so
 * startup still judges unstamped installs from their shared database's previous writer.
 */
export function resolveConfigWriteTouchedVersion(
  cfg: OpenClawConfig,
  previousRaw: unknown,
  version: string,
): string | undefined {
  // The previous file is raw JSON; only its recorded version string matters here.
  if (!isRecord(previousRaw) || !hasAgentWithoutPrimary(cfg)) {
    return version;
  }
  const meta = isRecord(previousRaw.meta) ? previousRaw.meta : undefined;
  const previous =
    typeof meta?.lastTouchedVersion === "string" ? meta.lastTouchedVersion : undefined;
  // Doctor can explicitly stamp a completed repair after judging implicit-primary preservation.
  if (cfg.meta?.lastTouchedVersion === version && previous !== version) {
    return version;
  }
  const newerRelease = (compareOpenClawVersions(version, LAST_IMPLICIT_PRIMARY_RELEASE) ?? 1) > 0;
  if (!newerRelease || !isImplicitPrimaryEraConfig({ meta: { lastTouchedVersion: previous } })) {
    return version;
  }
  return previous;
}
