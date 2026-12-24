import { resolveSessionAuthProfileOverrideSource } from "../config/sessions/auth-profile-override-provenance.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { selectStoredSessionLineage } from "../gateway/session-store-key.js";
import { resolveGatewayStoredDecision } from "../gateway/session-utils-model-selection.js";
import { createGatewaySessionLineageReader } from "../gateway/session-utils-store-lineage.native.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { resolveStoredModelOverrideCore } from "../sessions/stored-model-overrides.js";
import { resolveSessionAuthProfilePreference } from "./auth-profiles/selection-preference.js";
import { resolveSessionModelRef } from "./session-model-ref.js";

export type SessionPrimary = ReturnType<typeof sessionUtilityPrimaryForModel>;

export function resolveSessionUtilityPrimary(
  cfg: OpenClawConfig,
  agentId: string,
  entry?: Partial<SessionEntry>,
  source?: { sessionKey?: string; readSourceEntry?: (key: string) => SessionEntry | undefined },
) {
  const { sessionKey, readSourceEntry } = source ?? {};
  let model = resolveSessionModelRef(cfg, entry, agentId);
  if (
    entry &&
    !entry.modelOverride &&
    entry.modelOverrideSource !== "default" &&
    (entry.parentSessionKey || sessionKey)
  ) {
    const stored = resolveStoredModelOverrideCore({
      defaultProvider: model?.provider,
      sessionKey,
      parentSessionKey: entry.parentSessionKey,
      loadSessionEntry: (key) => {
        const owner = parseAgentSessionKey(key)?.agentId;
        if (owner && owner !== agentId) {
          return undefined;
        }
        if (readSourceEntry) {
          return readSourceEntry(key);
        }
        const reader = createGatewaySessionLineageReader(cfg);
        return selectStoredSessionLineage({
          cfg,
          agentId,
          sessionKey: key,
          read: reader.readStored,
          readAlias: () => reader.readAlias(key, agentId),
        }).value;
      },
    });
    if (stored?.provider) {
      const decision = resolveGatewayStoredDecision({
        cfg,
        agentId,
        sessionKey,
        entry: undefined,
        primary: model,
        stored,
      });
      if (decision.reset === "keep") {
        model = { provider: stored.provider, model: stored.model };
      }
    }
  }
  if (!model) {
    return undefined;
  }
  const preference = resolveSessionAuthProfilePreference({
    cfg,
    agentId,
    provider: model.provider,
    modelId: model.model,
    sessionProfileId: entry?.authProfileOverride?.trim() || undefined,
    sessionProfileSource: resolveSessionAuthProfileOverrideSource(entry),
  });
  return sessionUtilityPrimaryForModel(model, preference?.profileId);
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
