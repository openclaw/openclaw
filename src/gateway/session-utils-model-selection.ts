import {
  readSessionRuntimeOwnership,
  readSessionRuntimeOwnershipAsync,
} from "../agents/harness/session-runtime-ownership.js";
import type { AgentHarnessSessionRuntimeOwnership } from "../agents/harness/types.js";
import type { ModelManifestNormalizationContext, ModelRef } from "../agents/model-ref-shared.js";
import {
  buildModelAliasIndex,
  resolveModelRefFromString,
} from "../agents/model-selection-shared.js";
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
import { modelKey } from "../shared/model-key.js";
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
    ? resolveModelRefFromString({
        aliasIndex: buildModelAliasIndex(params),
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
  return (
    !channel ||
    (selection.provider === channel.provider &&
      modelKey(selection.provider, selection.model) === modelKey(channel.provider, channel.model))
  );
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
    /** Null records a worker-prepared absence; undefined retains final-authority reads. */
    preparedRuntimeOwnership?: AgentHarnessSessionRuntimeOwnership | null;
  } & ModelManifestNormalizationContext,
): ReturnType<typeof resolveSessionConfiguredDefault> & {
  storedOverrideSource: StoredModelOverride["source"] | null;
} {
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
    defaultProvider: configuredDefault.provider,
    allowPluginNormalization: params.allowPluginNormalization,
    manifestPlugins: params.manifestPlugins,
  });
  if (!storedOverride) {
    const channel = resolveSessionChannelModelRef({
      cfg: params.cfg,
      agentId: params.agentId,
      entry: params.source.entry,
      sessionKey: params.sessionKey,
      defaultProvider: configuredDefault.provider,
      operatorPolicy: params.operatorPolicy,
      allowPluginNormalization: params.allowPluginNormalization,
      manifestPlugins: params.manifestPlugins,
    });
    return { ...(channel ?? configuredDefault), storedOverrideSource: null };
  }
  return {
    provider: storedOverride.provider ?? configuredDefault.provider,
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
