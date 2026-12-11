import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveNativeModelPrimary } from "./agent-scope.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";
import { resolveSessionModelRef } from "./session-model-ref.js";

export function resolveSessionUtilityPrimary(
  cfg: OpenClawConfig,
  agentId: string,
  entry?: Partial<SessionEntry>,
  profileSource: "session" | "agent" = "session",
) {
  const model = resolveSessionModelRef(cfg, entry, agentId);
  if (!model) {
    return undefined;
  }
  let profile = profileSource === "session" ? entry?.authProfileOverride?.trim() : undefined;
  if (!profile) {
    const configured = resolveNativeModelPrimary(cfg, agentId);
    const configuredProfile = configured && splitTrailingAuthProfile(configured).profile;
    if (
      configuredProfile &&
      resolveSessionModelRef(cfg, undefined, agentId)?.provider === model.provider
    ) {
      profile = configuredProfile;
    }
  }
  return sessionUtilityPrimaryForModel(model, profile);
}

export function sessionUtilityPrimaryForModel(
  model: { provider: string; model: string },
  profile?: string,
) {
  return {
    primaryProvider: model.provider,
    primaryModelId: model.model,
    primaryModelRef: model.provider + "/" + model.model + (profile ? "@" + profile : ""),
    preferredProfile: profile,
  };
}
