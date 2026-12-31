import { resolveAutoFallbackPrimaryProbe } from "../agents/agent-scope.js";
import { DEFAULT_PROVIDER } from "../agents/defaults.js";
import {
  readSessionRuntimeOwnership,
  readSessionRuntimeOwnershipAsync,
} from "../agents/harness/session-runtime-ownership.js";
import type { AgentHarnessSessionRuntimeOwnership } from "../agents/harness/types.js";
import type { ModelCatalogSnapshot } from "../agents/model-catalog.types.js";
import type { ModelManifestNormalizationContext, ModelRef } from "../agents/model-ref-shared.js";
import { resolveModelRefWithConfiguredAliases } from "../agents/model-selection-shared.js";
import {
  needsSelectionCatalog,
  createModelVisibilityPolicy,
  type ModelVisibilityPolicy,
} from "../agents/model-visibility-policy.js";
import type { PreparedOperatorModelPolicy } from "../agents/operator-model-policy.types.js";
import {
  resolveSessionConfiguredDefault,
  resolveSessionModelRef,
} from "../agents/session-model-ref.js";
import { resolveStoredSelection } from "../agents/stored-model-decision.js";
import type { MsgContext } from "../auto-reply/templating.js";
import { resolveSessionChannelModelOverride } from "../channels/model-overrides.js";
import { resolveSessionParentSessionKey } from "../channels/plugins/session-conversation.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isModelSelectionLocked } from "../sessions/model-overrides.js";
import {
  resolveStoredModelOverrideCore,
  type StoredModelOverride,
} from "../sessions/stored-model-overrides.js";
import { sameModelRoute } from "../shared/model-key.js";
import type { GatewayTurnModel } from "./session-turn-model.types.js";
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

export function resolveEffectiveSessionModelRef(params: {
  cfg: OpenClawConfig;
  agentId: string;
  entry: SessionEntry | undefined;
  sessionKey?: string;
  ctx?: MsgContext;
  defaultProvider?: string;
}): ModelRef | undefined {
  const fallback = resolveSessionModelRef(params.cfg, params.entry, params.agentId);
  if (!params.entry || params.entry.modelOverride?.trim()) {
    return fallback;
  }
  const channel = resolveSessionChannelModelRef({
    cfg: params.cfg,
    agentId: params.agentId,
    entry: params.entry,
    sessionKey: params.sessionKey,
    ctx: params.ctx,
    defaultProvider: params.defaultProvider ?? fallback?.provider ?? DEFAULT_PROVIDER,
  });
  return channel ?? fallback;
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

export function resolveGatewayStoredDecision(
  params: {
    cfg: OpenClawConfig;
    agentId: string;
    entry: SessionEntry | undefined;
    primary: ReturnType<typeof resolveSessionConfiguredDefault>;
    stored: StoredModelOverride;
    channelPrimary?: GatewayTurnModel["channelSelection"];
    sessionKey?: string;
    catalog?: ModelCatalogSnapshot;
  } & ModelManifestNormalizationContext,
) {
  const { cfg, agentId, entry, primary, stored } = params;
  const normalization = {
    allowPluginNormalization: false,
    allowManifestNormalization: true,
    manifestPlugins: params.manifestPlugins,
  };
  const direct = stored.source === "session" ? entry : undefined;
  const defaultProvider = primary?.provider ?? DEFAULT_PROVIDER;
  const model = { provider: stored.provider ?? defaultProvider, model: stored.model };
  const incoming =
    params.channelPrimary ??
    (direct?.modelOverrideSource === "auto" && cfg.channels?.modelByChannel
      ? (resolveSessionChannelModelRef({
          cfg,
          agentId,
          entry: direct,
          defaultProvider,
          ...normalization,
        }) ?? primary)
      : primary);
  const visibility = createModelVisibilityPolicy({
    cfg,
    agentId,
    catalog: [],
    defaultProvider,
    defaultModel: primary,
    ...normalization,
  });
  const requiresAuthority = needsSelectionCatalog(visibility, primary);
  const decision = resolveStoredSelection({
    cfg,
    agentId,
    sessionKey: params.sessionKey,
    model,
    entry: direct,
    primary: incoming,
    incoming,
    visibility,
    catalog: params.catalog?.entries,
    locked: entry?.modelSelectionLocked,
    authoritative: !requiresAuthority || params.catalog?.authoritative !== false,
    normalization,
  });
  return { ...decision, visibility };
}

export function resolveSessionSelectedModelRef(
  params: {
    cfg: OpenClawConfig;
    source: GatewaySessionModelSource;
    operatorPolicy?: PreparedOperatorModelPolicy;
    forTurn?: boolean;
    acpOwned?: boolean;
    catalog?: ModelCatalogSnapshot;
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
  const acpRow = params.acpOwned === true && !params.forTurn;
  const storedOverride = resolveStoredModelOverrideCore(
    acpRow ? { ...lookup, loadSessionEntry: undefined } : lookup,
  );
  const entry = params.source.entry;
  if (acpRow && storedOverride?.source !== "session" && entry?.modelOverrideSource !== "default") {
    return undefined;
  }
  const channelModel = resolveSessionChannelModelRef({
    cfg: params.cfg,
    agentId: params.agentId,
    entry,
    sessionKey: params.sessionKey,
    defaultProvider: lookup.defaultProvider,
    operatorPolicy: params.operatorPolicy,
    allowPluginNormalization: params.allowPluginNormalization,
    manifestPlugins: params.manifestPlugins,
  });
  const primary = channelModel ?? configuredDefault;
  const channel = channelModel ? { channelSelection: channelModel } : {};
  const asPrimary = (replacement: boolean) =>
    primary && {
      ...primary,
      storedOverrideSource: null,
      ...channel,
      ...(replacement ? { replacedOverride: true as const } : {}),
    };
  if (!storedOverride) {
    return asPrimary(false);
  }
  const stored = {
    provider: storedOverride.provider ?? lookup.defaultProvider,
    model: storedOverride.model,
  };
  if (!params.forTurn) {
    return { ...stored, storedOverrideSource: storedOverride.source };
  }
  const direct = storedOverride.source === "session";
  const { reset, visibility, chat } = resolveGatewayStoredDecision({
    cfg: params.cfg,
    agentId: params.agentId,
    entry,
    sessionKey: params.sessionKey,
    primary: configuredDefault,
    stored: storedOverride,
    channelPrimary: channelModel,
    manifestPlugins: params.manifestPlugins,
    catalog: params.catalog,
  });
  if (chat === false) {
    return {
      ...stored,
      storedOverrideSource: storedOverride.source,
      unsupportedChat: true,
      ...(direct ? {} : { inherited: true as const }),
    };
  }
  if (
    direct &&
    entry &&
    !entry.modelSelectionLocked &&
    primary &&
    entry.modelOverrideFallbackOriginModel
  ) {
    const probe = resolveAutoFallbackPrimaryProbe({
      entry,
      sessionKey: params.sessionKey,
      primaryProvider: primary.provider,
      primaryModel: primary.model,
    });
    if (probe) {
      return {
        ...primary,
        ...channel,
        probeFallback: stored,
        replacedOverride: true,
        storedOverrideSource: null,
      };
    }
  }
  const hasParent =
    direct && (entry?.parentSessionKey || resolveSessionParentSessionKey(params.sessionKey));
  if (reset !== "keep") {
    const parent =
      hasParent && reset === "reset"
        ? resolveStoredModelOverrideCore({ ...lookup, sessionEntry: undefined })
        : undefined;
    if (parent) {
      const inherited = {
        provider: parent.provider ?? lookup.defaultProvider,
        model: parent.model,
      };
      if (visibility.allows(inherited)) {
        return {
          ...inherited,
          ...channel,
          storedOverrideSource: "parent",
          inherited: true,
          replacedOverride: true,
        };
      }
    }
    const replacement = asPrimary(true);
    return replacement && !direct ? { ...replacement, retainedOverride: stored } : replacement;
  }
  return {
    ...stored,
    ...channel,
    storedOverrideSource: storedOverride.source,
    ...(direct ? {} : { inherited: true as const }),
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
