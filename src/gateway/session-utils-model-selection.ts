import { DEFAULT_PROVIDER } from "../agents/defaults.js";
import {
  readSessionRuntimeOwnership,
  readSessionRuntimeOwnershipAsync,
} from "../agents/harness/session-runtime-ownership.js";
import type { AgentHarnessSessionRuntimeOwnership } from "../agents/harness/types.js";
import type { ModelManifestNormalizationContext } from "../agents/model-ref-shared.js";
import { resolveModelRefWithConfiguredAliases } from "../agents/model-selection-shared.js";
import { resolveSessionConfiguredDefault } from "../agents/session-model-ref.js";
import { resolveChannelModelOverride } from "../channels/model-overrides.js";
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

/**
 * `channels.modelByChannel` from the session's persisted conversation facts, gated like the
 * reply path: a session model pick or a model lock keeps the mapping out.
 */
function resolveSessionChannelModelRef(
  params: Parameters<typeof resolveSessionChannelModelPrimary>[0],
) {
  const e = params.entry;
  return e?.modelOverride?.trim() || e?.providerOverride?.trim() || isModelSelectionLocked(e)
    ? undefined
    : resolveSessionChannelModelPrimary(params);
}

export function resolveSessionChannelModelPrimary(
  params: {
    cfg: OpenClawConfig;
    agentId: string;
    entry: SessionEntry | undefined;
    defaultProvider: string;
    allowPluginNormalization?: boolean;
  } & ModelManifestNormalizationContext,
) {
  const { cfg, entry } = params;
  if (!cfg.channels?.modelByChannel || !entry) {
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
    /** Null records a worker-prepared absence; undefined retains final-authority reads. */
    preparedRuntimeOwnership?: AgentHarnessSessionRuntimeOwnership | null;
  } & ModelManifestNormalizationContext,
):
  | (NonNullable<ReturnType<typeof resolveSessionConfiguredDefault>> & {
      storedOverrideSource: StoredModelOverride["source"] | null;
    })
  | undefined {
  // Native ownership remains session-specific even when configured defaults are shared.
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
    // A prepared miss is authoritative; the presentation store can contain another owner's alias.
    loadSessionEntry: params.source.readSourceEntry,
    sessionEntry: params.source.entry,
    sessionKey: params.sessionKey,
    parentSessionKey: params.source.entry?.parentSessionKey,
    defaultProvider: configuredDefault?.provider ?? DEFAULT_PROVIDER,
    allowPluginNormalization: params.allowPluginNormalization,
    manifestPlugins: params.manifestPlugins,
  });
  if (!storedOverride) {
    // No stored, channel-mapped or configured model: the session has none.
    const selected =
      resolveSessionChannelModelRef({
        cfg: params.cfg,
        agentId: params.agentId,
        entry: params.source.entry,
        defaultProvider: configuredDefault?.provider ?? DEFAULT_PROVIDER,
        allowPluginNormalization: params.allowPluginNormalization,
        manifestPlugins: params.manifestPlugins,
      }) ?? configuredDefault;
    return selected && { ...selected, storedOverrideSource: null };
  }
  return {
    provider: storedOverride.provider ?? configuredDefault?.provider ?? DEFAULT_PROVIDER,
    model: storedOverride.model,
    storedOverrideSource: storedOverride.source,
  };
}

/** Ordinary preparation reads native ownership through the harness's worker-owned contract. */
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
