import { DEFAULT_PROVIDER } from "../agents/defaults.js";
import {
  readSessionRuntimeOwnership,
  readSessionRuntimeOwnershipAsync,
} from "../agents/harness/session-runtime-ownership.js";
import type { AgentHarnessSessionRuntimeOwnership } from "../agents/harness/types.js";
import type { ModelManifestNormalizationContext } from "../agents/model-ref-shared.js";
import { resolveModelRefWithConfiguredAliases } from "../agents/model-selection-shared.js";
import {
  allowsStoredModelOverride,
  createModelVisibilityPolicy,
} from "../agents/model-visibility-policy.js";
import { resolveSessionConfiguredDefault } from "../agents/session-model-ref.js";
import { resolveChannelModelOverride } from "../channels/model-overrides.js";
import { resolveSessionParentSessionKey } from "../channels/plugins/session-conversation.js";
import { hasLegacyAutoFallbackWithoutOrigin } from "../config/sessions/model-override-provenance.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isModelSelectionLocked } from "../sessions/model-overrides.js";
import {
  resolveStoredModelOverrideCore,
  type StoredModelOverride,
} from "../sessions/stored-model-overrides.js";
import { sessionDeliveryChannel, sessionDeliveryOrigin } from "../utils/delivery-context.read.js";
import type { GatewayTurnModel } from "./session-turn-model.types.js";
import type {
  GatewaySessionModelSource,
  SessionListRowContext,
} from "./session-utils-contracts.js";

function resolveSessionChannelModelRef(
  params: {
    cfg: OpenClawConfig;
    agentId: string;
    entry: SessionEntry | undefined;
    defaultProvider: string;
    allowPluginNormalization?: boolean;
  } & ModelManifestNormalizationContext,
) {
  const { cfg, entry } = params;
  if (!cfg.channels?.modelByChannel || !entry || isModelSelectionLocked(entry)) {
    return undefined;
  }
  const origin = sessionDeliveryOrigin(entry);
  const channelModel = resolveChannelModelOverride({
    cfg,
    channel: sessionDeliveryChannel(entry),
    groupId: entry.groupId,
    groupChatType: entry.chatType,
    groupChannel: entry.groupChannel,
    groupSubject: entry.subject,
    parentSessionKey: entry.parentSessionKey,
    directUserIds: [origin?.nativeDirectUserId, origin?.from, origin?.to],
  });
  return channelModel
    ? resolveModelRefWithConfiguredAliases({
        cfg,
        agentId: params.agentId,
        raw: channelModel.model,
        defaultProvider: params.defaultProvider,
        allowPluginNormalization: params.allowPluginNormalization,
        manifestPlugins: params.manifestPlugins,
      })?.ref
    : undefined;
}

export function previewParentPolicy(
  cfg: OpenClawConfig,
  agentId: string,
  entry: SessionEntry,
  primary: ReturnType<typeof resolveSessionConfiguredDefault>,
  stored: StoredModelOverride,
) {
  if (!primary || entry.modelSelectionLocked || entry.modelOverrideSource === "default") {
    return undefined;
  }
  const visibility = createModelVisibilityPolicy({
    cfg,
    agentId,
    catalog: [],
    defaultProvider: primary.provider,
    defaultModel: primary,
    allowPluginNormalization: false,
    allowManifestNormalization: true,
  });
  if (
    !hasLegacyAutoFallbackWithoutOrigin(entry) &&
    allowsStoredModelOverride(
      visibility,
      { provider: stored.provider ?? primary.provider, model: stored.model },
      entry,
    )
  ) {
    return undefined;
  }
  return visibility;
}

export function resolveSessionSelectedModelRef(
  params: {
    cfg: OpenClawConfig;
    source: GatewaySessionModelSource;
    agentId: string;
    sessionKey?: string;
    rowContext?: Pick<SessionListRowContext, "configuredDefaultModelByAgent">;
    allowPluginNormalization?: boolean;
    preparedRuntimeOwnership?: AgentHarnessSessionRuntimeOwnership | null;
  } & ModelManifestNormalizationContext,
):
  | (GatewayTurnModel & {
      storedOverrideSource: StoredModelOverride["source"] | null;
    })
  | undefined {
  const ownership =
    params.preparedRuntimeOwnership === undefined
      ? readSessionRuntimeOwnership({
          config: params.cfg,
          agentId: params.agentId,
          sessionKey: params.sessionKey,
          sessionEntry: params.source.entry,
        })
      : params.preparedRuntimeOwnership;
  if (ownership?.modelRef) {
    return { ...ownership.modelRef, storedOverrideSource: null };
  }
  const configuredDefault = resolveSessionConfiguredDefault(params.cfg, params.agentId, {
    allowPluginNormalization: params.allowPluginNormalization,
    manifestPlugins: params.manifestPlugins,
    configuredDefaultModelByAgent: params.rowContext?.configuredDefaultModelByAgent,
  });
  const lookup = {
    loadSessionEntry: params.source.readSourceEntry,
    sessionEntry: params.source.entry,
    sessionKey: params.sessionKey,
    parentSessionKey: params.source.entry?.parentSessionKey,
    defaultProvider: configuredDefault?.provider ?? DEFAULT_PROVIDER,
    allowPluginNormalization: params.allowPluginNormalization,
    manifestPlugins: params.manifestPlugins,
  };
  const storedOverride = resolveStoredModelOverrideCore(lookup);
  const entry = params.source.entry;
  if (
    storedOverride?.source === "session" &&
    entry &&
    (entry.parentSessionKey || resolveSessionParentSessionKey(params.sessionKey))
  ) {
    const policy = previewParentPolicy(
      params.cfg,
      params.agentId,
      entry,
      configuredDefault,
      storedOverride,
    );
    const parent = policy && resolveStoredModelOverrideCore({ ...lookup, sessionEntry: undefined });
    if (parent && policy) {
      const inherited = {
        provider: parent.provider ?? lookup.defaultProvider,
        model: parent.model,
      };
      if (policy.allows(inherited)) {
        return { ...inherited, storedOverrideSource: "parent", inherited: true };
      }
    }
  }
  const staleAutomatic =
    storedOverride?.source === "session" &&
    !isModelSelectionLocked(params.source.entry) &&
    hasLegacyAutoFallbackWithoutOrigin(params.source.entry);
  const defaultProvider = configuredDefault?.provider ?? DEFAULT_PROVIDER;
  const channelModel = resolveSessionChannelModelRef({
    cfg: params.cfg,
    agentId: params.agentId,
    entry: params.source.entry,
    defaultProvider,
    allowPluginNormalization: params.allowPluginNormalization,
    manifestPlugins: params.manifestPlugins,
  });
  if (!storedOverride || staleAutomatic) {
    if (channelModel) {
      return { ...channelModel, channelSelection: "primary", storedOverrideSource: null };
    }
    return configuredDefault && { ...configuredDefault, storedOverrideSource: null };
  }
  const stored = {
    provider: storedOverride.provider ?? defaultProvider,
    model: storedOverride.model,
    storedOverrideSource: storedOverride.source,
    ...(storedOverride.source === "parent" ? { inherited: true as const } : {}),
  };
  if (channelModel) {
    const visibility = createModelVisibilityPolicy({
      cfg: params.cfg,
      agentId: params.agentId,
      catalog: [],
      defaultProvider,
      defaultModel: configuredDefault,
      allowPluginNormalization: params.allowPluginNormalization,
      allowManifestNormalization: true,
      manifestPlugins: params.manifestPlugins,
    });
    if (
      !allowsStoredModelOverride(
        visibility,
        stored,
        storedOverride.source === "session" ? params.source.entry : undefined,
      )
    ) {
      return { ...channelModel, channelSelection: "replacement", storedOverrideSource: null };
    }
  }
  return stored;
}

export async function resolveSessionSelectedModelRefAsync(
  params: Omit<Parameters<typeof resolveSessionSelectedModelRef>[0], "preparedRuntimeOwnership"> & {
    assertCurrent?: () => void;
  },
): Promise<ReturnType<typeof resolveSessionSelectedModelRef>> {
  const ownership = await readSessionRuntimeOwnershipAsync({
    config: params.cfg,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    sessionEntry: params.source.entry,
    assertCurrent: params.assertCurrent,
  });
  params.assertCurrent?.();
  return resolveSessionSelectedModelRef({ ...params, preparedRuntimeOwnership: ownership ?? null });
}
