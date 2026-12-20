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
import { hasLegacyAutoFallbackWithoutOrigin } from "../config/sessions/model-override-provenance.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isModelSelectionLocked } from "../sessions/model-overrides.js";
import {
  resolveStoredModelOverrideCore,
  type StoredModelOverride,
} from "../sessions/stored-model-overrides.js";
import { sessionDeliveryChannel, sessionDeliveryOrigin } from "../utils/delivery-context.read.js";
import type {
  GatewaySessionModelSource,
  SessionListRowContext,
} from "./session-utils-contracts.js";

export type GatewayTurnModel = {
  provider: string;
  model: string;
  channelSelection?: "primary" | "replacement";
};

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
  const storedOverride = resolveStoredModelOverrideCore({
    loadSessionEntry: params.source.readSourceEntry,
    sessionEntry: params.source.entry,
    sessionKey: params.sessionKey,
    parentSessionKey: params.source.entry?.parentSessionKey,
    defaultProvider: configuredDefault?.provider ?? DEFAULT_PROVIDER,
    allowPluginNormalization: params.allowPluginNormalization,
    manifestPlugins: params.manifestPlugins,
  });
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
