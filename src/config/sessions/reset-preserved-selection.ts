// Reset preservation keeps explicit model/auth and communication choices, not automatic fallbacks.
import { resolveSessionAuthProfileOverrideSource } from "./auth-profile-override-provenance.js";
import { resolveSessionModelOverrideSource } from "./model-override-provenance.js";
import type { SessionEntry } from "./types.js";

type ResetPreservedSelectionState = Pick<
  SessionEntry,
  | "providerOverride"
  | "modelOverride"
  | "modelOverrideSource"
  | "modelOverrideRouteResolution"
  | "agentRuntimeOverride"
  | "agentRuntimeOverrideSource"
  | "authProfileOverride"
  | "authProfileOverrideSource"
  | "authProfileOverrideCompactionCount"
  | "communication"
  | "cyberAccessProgram"
>;

/**
 * Decide which model/provider/auth overrides survive a `/new` or `/reset`.
 *
 * Only user-driven overrides (explicit `/model`, `sessions.patch`, etc.) are
 * preserved. Auto-created overrides (runtime fallbacks, rate-limit rotations)
 * are cleared so resets actually return the session to the configured default.
 *
 * Legacy entries persisted before `modelOverrideSource` was tracked are
 * treated as user-driven, matching the prior reset behavior so explicit
 * selections made before the source field existed are not silently dropped.
 */
export function resolveResetPreservedSelection(params: {
  entry?: SessionEntry;
}): Partial<ResetPreservedSelectionState> {
  const { entry } = params;
  if (!entry) {
    return {};
  }

  const preserved: Partial<ResetPreservedSelectionState> = {};
  if (entry.cyberAccessProgram !== undefined) {
    preserved.cyberAccessProgram = entry.cyberAccessProgram;
  }
  if (entry.communication) {
    preserved.communication = { ...entry.communication };
  }
  if (entry.modelOverrideSource === "default") {
    preserved.modelOverrideSource = "default";
    // Older and inferred default-model choices have no recorded runtime intent.
    if (entry.agentRuntimeOverride !== undefined && entry.agentRuntimeOverrideSource === "user") {
      preserved.agentRuntimeOverride = entry.agentRuntimeOverride;
      preserved.agentRuntimeOverrideSource = entry.agentRuntimeOverrideSource;
    }
  }
  if (resolveSessionModelOverrideSource(entry) === "user" && entry.modelOverride) {
    preserved.providerOverride = entry.providerOverride;
    preserved.modelOverride = entry.modelOverride;
    preserved.modelOverrideSource = "user";
    if (entry.agentRuntimeOverride !== undefined) {
      preserved.agentRuntimeOverride = entry.agentRuntimeOverride;
      if (entry.agentRuntimeOverrideSource !== undefined) {
        preserved.agentRuntimeOverrideSource = entry.agentRuntimeOverrideSource;
      }
    }
    if (entry.modelOverrideRouteResolution) {
      preserved.modelOverrideRouteResolution = entry.modelOverrideRouteResolution;
    }
  }

  if (preserved.modelOverride && entry.authProfileOverrideSource === "implicit") {
    preserved.authProfileOverrideSource = "implicit";
  }
  const authProfileOverrideSource = resolveSessionAuthProfileOverrideSource(entry);
  if (authProfileOverrideSource === "user" || authProfileOverrideSource === "user-link") {
    preserved.authProfileOverride = entry.authProfileOverride;
    preserved.authProfileOverrideSource = authProfileOverrideSource;
    if (entry.authProfileOverrideCompactionCount !== undefined) {
      preserved.authProfileOverrideCompactionCount = entry.authProfileOverrideCompactionCount;
    }
  }

  return preserved;
}
