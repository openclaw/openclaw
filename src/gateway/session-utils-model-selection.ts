import { DEFAULT_PROVIDER } from "../agents/defaults.js";
import {
  readSessionRuntimeOwnership,
  readSessionRuntimeOwnershipAsync,
} from "../agents/harness/session-runtime-ownership.js";
import type { AgentHarnessSessionRuntimeOwnership } from "../agents/harness/types.js";
import type { ModelManifestNormalizationContext, ModelRef } from "../agents/model-ref-shared.js";
import { resolveModelRefWithConfiguredAliases } from "../agents/model-selection-shared.js";
import type { ModelVisibilityPolicy } from "../agents/model-visibility-policy.js";
import type { PreparedOperatorModelPolicy } from "../agents/operator-model-policy.types.js";
import { resolveSessionConfiguredDefault } from "../agents/session-model-ref.js";
import type { MsgContext } from "../auto-reply/templating.js";
import { resolveSessionChannelModelOverride } from "../channels/model-overrides.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isModelSelectionLocked } from "../sessions/model-overrides.js";
import {
  resolveStoredModelOverrideCore,
  type StoredModelOverride,
} from "../sessions/stored-model-overrides.js";
import { sameModelRoute } from "../shared/model-key.js";
import type {
  GatewaySessionModelSource,
  SessionListRowContext,
} from "./session-utils-contracts.js";

export function resolveSessionChannelModelRef(
  params: {
    cfg: OpenClawConfig;
    agentId: string;
    entry: SessionEntry | undefined;
    sessionKey?: string;
    ctx?: MsgContext;
    agentPolicy?: Pick<ModelVisibilityPolicy, "allows">;
    operatorPolicy?: PreparedOperatorModelPolicy;
    defaultProvider: string;
    allowPluginNormalization?: boolean;
  } & ModelManifestNormalizationContext,
) {
  const { cfg, entry } = params;
  if (!cfg.channels?.modelByChannel || !entry || isModelSelectionLocked(entry)) {
    return undefined;
  }
  const channelModel = resolveSessionChannelModelOverride({
    cfg,
    sessionEntry: entry,
    sessionKey: params.sessionKey,
    ctx: params.ctx,
  });
  const ref = channelModel
    ? resolveModelRefWithConfiguredAliases({
        cfg,
        agentId: params.agentId,
        raw: channelModel.model,
        defaultProvider: params.defaultProvider,
        allowPluginNormalization: params.allowPluginNormalization,
        manifestPlugins: params.manifestPlugins,
      })?.ref
    : undefined;
  if (
    ref &&
    (params.agentPolicy?.allows(ref) === false || params.operatorPolicy?.allows(ref) === false)
  ) {
    return undefined;
  }
  return ref;
}

export function shouldClearSessionModelPin(
  selection: ModelRef & { isDefault: boolean; resetToDefault?: true },
  entry: SessionEntry,
  session: {
    cfg: OpenClawConfig;
    agentId: string;
    sessionKey: string;
    ctx?: MsgContext;
  },
): boolean {
  if (!selection.isDefault || selection.resetToDefault || !session.cfg.channels?.modelByChannel) {
    return selection.isDefault;
  }
  const channel = resolveSessionChannelModelRef({
    ...session,
    entry,
    defaultProvider: selection.provider,
  });
  return !channel || sameModelRoute(selection, channel);
}

export function resolveSessionSelectedModelRef(
  params: {
    cfg: OpenClawConfig;
    source: GatewaySessionModelSource;
    operatorPolicy?: PreparedOperatorModelPolicy;
    agentId: string;
    sessionKey?: string;
    rowContext?: Pick<SessionListRowContext, "configuredDefaultModelByAgent">;
    allowPluginNormalization?: boolean;
    preparedRuntimeOwnership?: AgentHarnessSessionRuntimeOwnership | null;
  } & ModelManifestNormalizationContext,
):
  | (NonNullable<ReturnType<typeof resolveSessionConfiguredDefault>> & {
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
  if (!storedOverride) {
    const selected =
      resolveSessionChannelModelRef({
        cfg: params.cfg,
        agentId: params.agentId,
        entry: params.source.entry,
        sessionKey: params.sessionKey,
        operatorPolicy: params.operatorPolicy,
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

export function resolvePatchedSessionModelRef(
  cfg: OpenClawConfig,
  entry: SessionEntry,
  agentId: string,
  sessionKey: string,
  operatorPolicy?: PreparedOperatorModelPolicy,
) {
  return resolveSessionSelectedModelRef({
    operatorPolicy,
    cfg,
    agentId,
    sessionKey,
    source: { entry, readSourceEntry: () => undefined },
    preparedRuntimeOwnership: null,
  });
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
