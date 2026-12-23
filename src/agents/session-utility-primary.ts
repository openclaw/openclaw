import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { loadSessionEntryReadOnly } from "../config/sessions/session-accessor.sqlite-exact-read.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveStoredModelOverrideCore } from "../sessions/stored-model-overrides.js";
import { resolveNativeModelPrimary } from "./agent-scope.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";
import { resolveSessionModelRef } from "./session-model-ref.js";

export function resolveSessionUtilityPrimary(
  cfg: OpenClawConfig,
  agentId: string,
  entry?: Partial<SessionEntry>,
  source?: { sessionKey?: string; readSourceEntry?: (key: string) => SessionEntry | undefined },
) {
  let selected = entry;
  if (
    entry &&
    !entry.modelOverride &&
    entry.modelOverrideSource !== "default" &&
    (entry.parentSessionKey || source?.sessionKey)
  ) {
    let parent: SessionEntry | undefined;
    const inherited = resolveStoredModelOverrideCore({
      sessionKey: source?.sessionKey,
      parentSessionKey: entry.parentSessionKey,
      loadSessionEntry: (sessionKey) => {
        parent = source?.readSourceEntry
          ? source.readSourceEntry(sessionKey)
          : loadSessionEntryReadOnly({
              agentId,
              sessionKey,
              storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId }),
              projection: "list",
            });
        return parent;
      },
    });
    if (inherited) {
      selected = parent;
    }
  }
  const model = resolveSessionModelRef(cfg, selected, agentId);
  if (!model) {
    return undefined;
  }
  let profile = entry?.authProfileOverride?.trim() || selected?.authProfileOverride?.trim();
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
  };
}
