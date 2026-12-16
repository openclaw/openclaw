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
  | "authProfileOverrideRequired"
  | "communication"
  | "cyberAccessProgram"
>;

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

  const authProfileOverrideSource = resolveSessionAuthProfileOverrideSource(entry);
  if (authProfileOverrideSource === "user" || authProfileOverrideSource === "user-link") {
    preserved.authProfileOverride = entry.authProfileOverride;
    preserved.authProfileOverrideSource = authProfileOverrideSource;
    if (entry.authProfileOverrideCompactionCount !== undefined) {
      preserved.authProfileOverrideCompactionCount = entry.authProfileOverrideCompactionCount;
    }
    if (entry.authProfileOverrideRequired) {
      preserved.authProfileOverrideRequired = true;
    }
  }

  return preserved;
}
