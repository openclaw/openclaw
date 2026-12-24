import { resolveSessionAuthProfileOverrideSource } from "../config/sessions/auth-profile-override-provenance.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { selectStoredSessionLineage } from "../gateway/session-store-key.js";
import { resolveGatewayStoredDecision } from "../gateway/session-utils-model-selection.js";
import { createGatewaySessionLineageReader } from "../gateway/session-utils-store-lineage.native.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { resolveStoredModelOverrideCore } from "../sessions/stored-model-overrides.js";
import { resolveSessionAuthProfilePreference } from "./auth-profiles/selection-preference.js";
import { DEFAULT_PROVIDER } from "./defaults.js";
import { resolveSessionConfiguredDefault } from "./session-model-ref.js";

export type SessionPrimary = ReturnType<typeof sessionUtilityPrimaryForModel>;

export function resolveSessionUtilityPrimary(
  cfg: OpenClawConfig,
  agentId: string,
  entry?: Partial<SessionEntry>,
  source?: { sessionKey?: string; readSourceEntry?: (key: string) => SessionEntry | undefined },
) {
  const { sessionKey, readSourceEntry } = source ?? {};
  const primary = resolveSessionConfiguredDefault(cfg, agentId);
  const lookup = {
    defaultProvider: primary?.provider ?? DEFAULT_PROVIDER,
    sessionKey,
    parentSessionKey: entry?.parentSessionKey,
    loadSessionEntry: (key: string) => {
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
  };
  // SAFETY: Both stored-selection readers use only optional model fields, not sessionId or updatedAt.
  const sessionEntry = entry as SessionEntry | undefined;
  let stored = entry && resolveStoredModelOverrideCore({ ...lookup, sessionEntry });
  let account = entry;
  if (stored) {
    const { reset, visibility, clearAccount } = resolveGatewayStoredDecision({
      cfg,
      agentId,
      sessionKey,
      entry: sessionEntry,
      primary,
      stored,
      // Cached routes are shared across channels, so channels.modelByChannel is ignored here.
      channelPrimary: primary,
    });
    if (reset !== "keep") {
      const parent =
        stored.source === "session" ? resolveStoredModelOverrideCore(lookup) : undefined;
      stored =
        parent?.provider && visibility.allows({ provider: parent.provider, model: parent.model })
          ? parent
          : null;
      if (clearAccount) {
        account = undefined;
      }
    }
  }
  const model = stored
    ? { provider: stored.provider ?? lookup.defaultProvider, model: stored.model }
    : primary;
  if (!model) {
    return undefined;
  }
  const preference = resolveSessionAuthProfilePreference({
    cfg,
    agentId,
    provider: model.provider,
    modelId: model.model,
    sessionProfileId: account?.authProfileOverride?.trim() || undefined,
    sessionProfileSource: resolveSessionAuthProfileOverrideSource(account),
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
