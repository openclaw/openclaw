import { resolveAutoFallbackPrimaryProbe } from "../agents/agent-scope.js";
import { DEFAULT_PROVIDER } from "../agents/defaults.js";
import { resolveEmbeddedCyberFailoverConfig } from "../agents/embedded-agent-runner/embedded-cyber-failover.js";
import {
  readSessionRuntimeOwnership,
  readSessionRuntimeOwnershipAsync,
} from "../agents/harness/session-runtime-ownership.js";
import type { AgentHarnessSessionRuntimeOwnership } from "../agents/harness/types.js";
import type { ModelCatalogSnapshot } from "../agents/model-catalog.types.js";
import { resolveFallbackCandidatesUncached } from "../agents/model-fallback-routes.js";
import { peekStickySessionFallback } from "../agents/model-fallback-sticky.js";
import type { ModelManifestNormalizationContext } from "../agents/model-ref-shared.js";
import { resolveModelRefWithConfiguredAliases } from "../agents/model-selection-shared.js";
import {
  needsSelectionCatalog,
  createModelVisibilityPolicy,
} from "../agents/model-visibility-policy.js";
import { resolveSessionConfiguredDefault } from "../agents/session-model-ref.js";
import { resolveStoredSelection } from "../agents/stored-model-decision.js";
import { resolveChannelModelOverride } from "../channels/model-overrides.js";
import { resolveSessionParentSessionKey } from "../channels/plugins/session-conversation.js";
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
  params: Parameters<typeof resolveRequestedSessionModel>[0],
): ReturnType<typeof resolveRequestedSessionModel> {
  const requested = resolveRequestedSessionModel(params);
  const entry = params.source.entry;
  if (!requested || requested.unsupportedChat || !entry || isModelSelectionLocked(entry)) {
    return requested;
  }
  const first = peekStickySessionFallback(
    entry.sessionId,
    resolveEmbeddedCyberFailoverConfig(params.cfg).mode === "auto",
    () =>
      resolveFallbackCandidatesUncached({
        cfg: params.cfg,
        agentId: params.agentId,
        provider: requested.provider,
        model: requested.model,
        requestedRouteResolution: "resolved",
        manifestPlugins: params.manifestPlugins,
        allowPluginNormalization: false,
      }),
  );
  if (!first) {
    return requested;
  }
  return {
    ...requested,
    provider: first.provider,
    model: first.model,
    configuredFallbackProfileId: first.configuredFallbackProfileId,
    stickyRequested: { provider: requested.provider, model: requested.model },
  };
}

function resolveRequestedSessionModel(
  params: {
    cfg: OpenClawConfig;
    source: GatewaySessionModelSource;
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
  const storedOverride = resolveStoredModelOverrideCore(lookup);
  const entry = params.source.entry;
  const channelModel = resolveSessionChannelModelRef({
    cfg: params.cfg,
    agentId: params.agentId,
    entry,
    defaultProvider: lookup.defaultProvider,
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
