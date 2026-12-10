import {
  isDefaultAgentRuntimeId,
  normalizeOptionalAgentRuntimeId,
} from "../../agents/agent-runtime-id.js";
import { normalizeProviderId } from "../../agents/model-selection.js";
import { resolveCompatibleAgentRuntimeForProvider } from "../../agents/session-runtime-compat.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";

type ModelRuntimeDirectiveResolution =
  | { kind: "unchanged" }
  | { kind: "clear" }
  | { kind: "set"; runtime: string; source?: "user"; replace?: true }
  | { kind: "invalid"; runtime: string; errorText: string };

/** Keeps a compatible pin within its provider and validates explicit runtime selections. */
export function resolveModelRuntimeDirective(params: {
  rawRuntime?: string;
  provider: string;
  previousProvider?: string;
  cfg: OpenClawConfig;
  sessionEntry?: Pick<SessionEntry, "agentRuntimeOverride">;
}): ModelRuntimeDirectiveResolution {
  const requestedRuntime = params.rawRuntime?.trim();
  const rawRuntime = requestedRuntime || params.sessionEntry?.agentRuntimeOverride?.trim();
  if (!rawRuntime) {
    return { kind: "unchanged" };
  }

  const runtime = normalizeOptionalAgentRuntimeId(rawRuntime);
  if (isDefaultAgentRuntimeId(runtime)) {
    return { kind: requestedRuntime ? "clear" : "unchanged" };
  }

  const provider = normalizeProviderId(params.provider);
  if (
    !requestedRuntime &&
    params.previousProvider &&
    normalizeProviderId(params.previousProvider) !== provider
  ) {
    return { kind: "clear" };
  }
  const compatibleRuntime = resolveCompatibleAgentRuntimeForProvider({
    provider,
    runtime,
    cfg: params.cfg,
  });
  if (compatibleRuntime) {
    return requestedRuntime
      ? { kind: "set", runtime: compatibleRuntime, source: "user" }
      : { kind: "unchanged" };
  }

  if (!requestedRuntime) {
    // A stored pin can outlive changes to the runtime's provider support.
    return { kind: "clear" };
  }

  return {
    kind: "invalid",
    runtime: rawRuntime,
    errorText: `Runtime "${rawRuntime}" is not supported for ${provider || params.provider}.`,
  };
}

/** Applies a validated runtime choice, clearing consent with an incompatible or reset pin. */
export function applyModelRuntimeDirective(
  entry: Pick<
    SessionEntry,
    "agentRuntimeOverride" | "agentRuntimeOverrideSource" | "nativeRuntimeConsent"
  >,
  resolution: ModelRuntimeDirectiveResolution,
): { updated: boolean } {
  if (resolution.kind !== "clear" && resolution.kind !== "set") {
    return { updated: false };
  }
  const runtime = resolution.kind === "set" ? resolution.runtime : undefined;
  const runtimeChanged = entry.agentRuntimeOverride !== runtime;
  const retiresPin = resolution.kind === "clear" || resolution.replace === true;
  const source =
    resolution.kind === "set"
      ? (resolution.source ??
        (retiresPin || runtimeChanged ? undefined : entry.agentRuntimeOverrideSource))
      : undefined;
  const consentChanged =
    entry.nativeRuntimeConsent !== undefined &&
    (runtimeChanged || retiresPin || entry.nativeRuntimeConsent !== runtime);
  const updated = runtimeChanged || consentChanged || entry.agentRuntimeOverrideSource !== source;
  if (resolution.kind === "clear") {
    delete entry.agentRuntimeOverride;
  }
  if (runtimeChanged || consentChanged || retiresPin) {
    delete entry.nativeRuntimeConsent;
  }
  if (source) {
    entry.agentRuntimeOverrideSource = source;
  } else {
    delete entry.agentRuntimeOverrideSource;
  }
  if (resolution.kind === "set") {
    entry.agentRuntimeOverride = resolution.runtime;
  }
  return { updated };
}
