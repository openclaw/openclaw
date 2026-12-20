import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { sortUniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { Type } from "typebox";
import type { ChatType } from "../../channels/chat-type.js";
import { resolveChannelDefaultAccountId } from "../../channels/plugins/helpers.js";
import { getChannelPlugin, getLoadedChannelPlugin } from "../../channels/plugins/index.js";
import {
  type ChannelMessageActionDiscoveryInput,
  createMessageActionDiscoveryContext,
  resolveConfiguredOutboundMessageToolDiscoveryAdapter,
  listCrossChannelSchemaSupportedMessageActionsSteps,
  listMessageActionDiscoveryChannels,
  type MessageActionDiscoverySteps,
  type PreparedMessageToolCatalog,
  resolveChannelMessageToolSchemaPropertiesSteps,
  resolveCurrentMessageActionDiscoverySteps,
  runMessageActionDiscovery,
  runMessageActionDiscoveryAsync,
} from "../../channels/plugins/message-action-discovery.js";
import {
  isBoundThreadControl,
  isChannelMessageActionName,
  resolveChannelMessageActionFacts,
} from "../../channels/plugins/message-action-names.js";
import type { ChannelMessageCapability } from "../../channels/plugins/message-capabilities.js";
import { acceptsDeliveryThreadId } from "../../channels/plugins/thread-actions.js";
import type { ChannelMessageActionName } from "../../channels/plugins/types.public.js";
import { isDashboardDiscordRead } from "../../channels/scheduled-discord-read.js";
import { listRouteBindings } from "../../config/bindings.js";
import { getRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { WEBCHAT_PROMPT_REACTIONS_CAPABILITY } from "../../config/sessions/client-capabilities.js";
import { readExactSessionDeliveryContext } from "../../config/sessions/delivery-info.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { loadExactSessionEntryReadOnly } from "../../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { SessionRowProjectionBinding } from "../../gateway/session-row-projection-binding.js";
import { stripTargetProviderPrefix } from "../../infra/outbound/channel-target-prefix.js";
import { resolveImplicitMessageActionTarget } from "../../infra/outbound/message-action-normalization.js";
import {
  actionHasTarget,
  resolveActionThreadTarget,
} from "../../infra/outbound/message-action-spec.js";
import {
  resolveAllowedMessageActions,
  resolveEffectiveMessageToolsConfig,
} from "../../infra/outbound/outbound-policy.js";
import { getInProcessGatewayRequestContext } from "../../plugins/runtime/gateway-request-scope.js";
import { normalizeRouteBindingChannelId } from "../../routing/binding-scope.js";
import {
  normalizeAccountId,
  normalizeAgentId,
  parseAgentSessionKey,
  parseSessionDeliveryRoute,
} from "../../routing/session-key.js";
import { isAccountEnabled } from "../../shared/account-enabled.js";
import {
  INTERNAL_MESSAGE_CHANNEL,
  isDeliverableMessageChannel,
  normalizeMessageChannel,
} from "../../utils/message-channel.js";
import { listChannelSupportedActionsSteps } from "../channel-tools.js";
import type { ScheduledToolPolicyContext } from "../scheduled-tool-policy.js";
import { buildMessageToolSchemaFromActions } from "./message-tool-schema.js";
export type MessageToolDiscoveryParams = {
  cfg: OpenClawConfig;
  currentChatType?: ChatType;
  currentChannelProvider?: string;
  currentChannelId?: string;
  currentThreadTs?: string;
  currentMessageId?: string | number;
  supportsPromptReactions?: boolean;
  currentAccountId?: string;
  sessionKey?: string;
  sessionId?: string;
  agentId?: string;
  requesterSenderId?: string;
  senderIsOwner?: boolean;
  isScheduledRun?: boolean;
  scheduledAccountScope?: {
    channels?: readonly string[];
    accountId: string;
    discoverDiscordRead?: boolean;
  };
  preparedMessageToolCatalog?: PreparedMessageToolCatalog;
};

type MessageActionDiscoveryInput = Omit<ChannelMessageActionDiscoveryInput, "cfg" | "channel"> & {
  cfg: OpenClawConfig;
  channel?: string;
  preparedMessageToolCatalog?: PreparedMessageToolCatalog;
};

type MessageToolCurrentContextOptions = {
  agentSessionKey?: string;
  sessionId?: string;
  currentChannelId?: string;
  currentChannelProvider?: string;
  currentChatType?: ChatType;
  currentMessagingTarget?: string;
};
type MessageToolSessionOptions = MessageToolCurrentContextOptions & {
  config?: OpenClawConfig;
  agentId?: string;
};

function readMessageToolSessionBinding(options?: MessageToolSessionOptions) {
  const sessionKey = options?.agentSessionKey;
  const agentId = options?.agentId ?? parseAgentSessionKey(sessionKey)?.agentId;
  const config = options?.config ?? getRuntimeConfigSnapshot();
  if (!sessionKey || !agentId || !config) {
    return undefined;
  }
  const scope = {
    agentId,
    storePath: resolveSessionStorePathCore(config.session?.store, { agentId }),
    sessionKey,
    projection: "list" as const,
  };
  const owner = getInProcessGatewayRequestContext()?.sessionRowProjectionOwner;
  const current =
    owner instanceof SessionRowProjectionBinding
      ? owner.readCommittedEntry({ ...scope, key: sessionKey })
      : undefined;
  return { scope, current };
}

export function readMessageToolSessionEntry(options?: MessageToolSessionOptions) {
  const binding = readMessageToolSessionBinding(options);
  return binding?.current
    ? binding.current.entry
    : binding
      ? loadExactSessionEntryReadOnly(binding.scope)?.entry
      : undefined;
}

export async function prepareMessageToolSessionBinding(options?: MessageToolSessionOptions) {
  const binding = readMessageToolSessionBinding(options);
  return binding?.current
    ? binding.current.entry
    : binding
      ? await readSessionEntryReadOnlyInWorker(binding.scope)
      : undefined;
}
type InferredSessionDelivery = {
  accountId?: string;
  channel: string;
  chatType?: ChatType;
  threadId?: string;
  to: string;
};

function formatSessionDeliveryTarget(channel: string, peerKind: string, to: string): string {
  return (peerKind === "direct" || peerKind === "dm") &&
    getChannelPlugin(channel)?.messaging?.directTargetStyle === "user-prefixed"
    ? `user:${to}`
    : to;
}

function resolveSessionDeliveryChatType(peerKind: string): ChatType | undefined {
  if (peerKind === "direct" || peerKind === "dm") {
    return "direct";
  }
  return peerKind === "group" || peerKind === "channel" ? peerKind : undefined;
}

type MessageToolDeliveryRequest = {
  config: OpenClawConfig;
  action: ChannelMessageActionName;
  params: Record<string, unknown>;
  accountId?: string;
  preparedMessageToolCatalog?: PreparedMessageToolCatalog;
};

async function recoverSessionCanonicalPeerId(params: {
  channel: string;
  peerId: string;
  sessionKey?: string;
  sessionId?: string;
  request?: MessageToolDeliveryRequest;
}): Promise<string> {
  const { request } = params;
  if (
    !request ||
    normalizeOptionalString(request.params.target) ||
    (Array.isArray(request.params.targets) && request.params.targets.length > 0) ||
    actionHasTarget(request.action, request.params, {
      channel: params.channel,
      aliasSpec: request.preparedMessageToolCatalog
        ? (request.preparedMessageToolCatalog.getChannel(params.channel)?.actions
            ?.messageActionTargetAliases?.[request.action] ?? null)
        : undefined,
    })
  ) {
    return params.peerId;
  }
  const plugin = getChannelPlugin(params.channel);
  if (plugin?.messaging?.targetIdComparison !== "case-sensitive") {
    return params.peerId;
  }
  const delivery = await readExactSessionDeliveryContext({
    cfg: request.config,
    sessionKey: params.sessionKey,
    sessionId: params.sessionId,
  });
  const accountId =
    request.accountId ??
    resolveChannelDefaultAccountId({
      plugin,
      cfg: request.config,
    });
  if (
    normalizeMessageChannel(delivery?.channel) !== params.channel ||
    normalizeAccountId(delivery?.accountId) !== normalizeAccountId(accountId)
  ) {
    return params.peerId;
  }
  const storedTo = normalizeOptionalString(delivery?.to);
  const canonical = storedTo
    ? stripTargetProviderPrefix(storedTo, params.channel, delivery?.channel ?? "")
    : undefined;
  return canonical && canonical.toLowerCase() === params.peerId.toLowerCase()
    ? canonical
    : params.peerId;
}

function inferDeliveryFromSessionKey(
  sessionKey: string | undefined,
  canonicalPeerId?: string,
): InferredSessionDelivery | null {
  const route = parseSessionDeliveryRoute(sessionKey);
  if (!route) {
    return null;
  }
  const channel = normalizeMessageChannel(route.channel);
  if (!channel || channel === INTERNAL_MESSAGE_CHANNEL) {
    return null;
  }
  const accountId = route.accountId ? resolveAgentAccountId(route.accountId) : undefined;
  const peerId = canonicalPeerId ?? route.peerId;
  return {
    accountId,
    channel,
    chatType: resolveSessionDeliveryChatType(route.peerKind),
    threadId: route.threadId,
    to: formatSessionDeliveryTarget(channel, route.peerKind, peerId),
  };
}

export function supportsMessageToolPromptReactions(
  options?: MessageToolCurrentContextOptions,
  entry?: SessionEntry,
) {
  return options?.agentSessionKey
    ? entry?.clientCapabilities?.includes(WEBCHAT_PROMPT_REACTIONS_CAPABILITY) === true
    : normalizeMessageChannel(options?.currentChannelProvider) === INTERNAL_MESSAGE_CHANNEL;
}

export function resolveMessageToolDefinitionContext(
  options?: MessageToolCurrentContextOptions,
  entry?: SessionEntry,
) {
  if (!options?.agentSessionKey) {
    return resolveEffectiveCurrentChannelContext(options);
  }
  const delivery = inferDeliveryFromSessionKey(options.agentSessionKey);
  const stored = entry?.delivery?.kind === "external" ? entry.delivery : undefined;
  return {
    currentChannelProvider:
      stored?.context.channel ??
      delivery?.channel ??
      (entry?.delivery?.kind === "internal" ? INTERNAL_MESSAGE_CHANNEL : undefined),
    currentChannelId: stored?.context.to ?? delivery?.to,
    currentChatType: stored?.origin.chatType ?? delivery?.chatType,
    currentThreadTs: stored?.context.threadId?.toString() ?? delivery?.threadId,
    accountId: stored?.context.accountId ?? delivery?.accountId,
  };
}

export function resolveMessageToolScheduledAccountScope(
  suppliedPolicy?: ScheduledToolPolicyContext,
  entry?: SessionEntry,
) {
  const continuation = entry?.cronRunContinuation;
  const policy =
    continuation?.scheduledToolPolicy?.mode === "account"
      ? {
          ...continuation.scheduledToolPolicy,
          ownerOrigin: continuation.scheduledToolCallerOrigin,
        }
      : suppliedPolicy;
  if (policy?.mode !== "account") {
    return undefined;
  }
  const origin = policy.ownerOrigin;
  const dashboard = isDashboardDiscordRead(
    policy,
    parseAgentSessionKey(policy.ownerSessionKey)?.rest.startsWith("dashboard:") === true,
  );
  const scope = {
    accountId: policy.ownerAccountId,
    ...(dashboard ? { discoverDiscordRead: true } : {}),
  };
  return origin?.kind === "local"
    ? scope
    : origin?.kind === "external"
      ? { ...scope, channels: [origin.channel] }
      : dashboard
        ? { ...scope, channels: [] }
        : undefined;
}

export function resolveEffectiveCurrentChannelContext(options?: MessageToolCurrentContextOptions) {
  return projectCurrentChannelContext(
    options,
    inferDeliveryFromSessionKey(options?.agentSessionKey),
  );
}

export function hasMessageToolSourceConversation(
  options?: MessageToolCurrentContextOptions,
): boolean {
  const context = resolveEffectiveCurrentChannelContext(options);
  const channel = normalizeMessageChannel(context.currentChannelProvider);
  return Boolean(
    channel &&
    isDeliverableMessageChannel(channel) &&
    resolveImplicitMessageActionTarget(context, "send"),
  );
}

export async function resolveEffectiveCurrentChannelContextForRequest(
  options: MessageToolCurrentContextOptions | undefined,
  request?: MessageToolDeliveryRequest,
) {
  if (!request) {
    return resolveEffectiveCurrentChannelContext(options);
  }
  const route = parseSessionDeliveryRoute(options?.agentSessionKey);
  const channel = route && normalizeMessageChannel(route.channel);
  const peerId =
    route &&
    channel &&
    normalizeMessageChannel(options?.currentChannelProvider) === INTERNAL_MESSAGE_CHANNEL
      ? await recoverSessionCanonicalPeerId({
          request,
          channel,
          peerId: route.peerId,
          sessionKey: options?.agentSessionKey,
          sessionId: options?.sessionId,
        })
      : undefined;
  return projectCurrentChannelContext(
    options,
    inferDeliveryFromSessionKey(options?.agentSessionKey, peerId),
  );
}

function projectCurrentChannelContext(
  options: MessageToolCurrentContextOptions | undefined,
  inferred: InferredSessionDelivery | null,
) {
  const currentChannelProvider = options?.currentChannelProvider;
  const currentChannelId = options?.currentChannelId;
  const sessionDelivery =
    normalizeMessageChannel(currentChannelProvider) === INTERNAL_MESSAGE_CHANNEL &&
    currentChannelId !== options?.agentSessionKey
      ? inferred
      : null;

  if (!sessionDelivery?.to) {
    return {
      currentChannelProvider,
      currentChannelId,
      currentChatType: options?.currentChatType,
      currentMessagingTarget: options?.currentMessagingTarget,
    };
  }
  return {
    accountId: sessionDelivery.accountId,
    currentChannelProvider: sessionDelivery.channel,
    currentChannelId: sessionDelivery.to,
    currentChatType: sessionDelivery.chatType,
    currentMessagingTarget: sessionDelivery.to,
    currentThreadTs: sessionDelivery.threadId,
  };
}

function resolveDiscoveryAccountId(
  params: MessageToolDiscoveryParams,
  channel: string | undefined,
  contextualAccountId: ChannelMessageActionDiscoveryInput["accountId"],
): ChannelMessageActionDiscoveryInput["accountId"] {
  const scope = params.scheduledAccountScope;
  const normalizedChannel = normalizeMessageChannel(channel);
  return scope &&
    (scope.channels === undefined ||
      (normalizedChannel !== undefined &&
        scope.channels.some(
          (scopedChannel) => normalizeMessageChannel(scopedChannel) === normalizedChannel,
        )))
    ? scope.accountId
    : contextualAccountId;
}

function buildMessageActionDiscoveryInput(
  params: MessageToolDiscoveryParams,
  channel?: string,
): MessageActionDiscoveryInput {
  return {
    cfg: params.cfg,
    ...(channel ? { channel } : {}),
    chatType: params.currentChatType,
    currentChannelId: params.currentChannelId,
    currentThreadTs: params.currentThreadTs,
    currentMessageId: params.currentMessageId,
    accountId: resolveDiscoveryAccountId(params, channel, params.currentAccountId),
    sessionKey: params.sessionKey,
    sessionId: params.sessionId,
    agentId: params.agentId,
    requesterSenderId: params.requesterSenderId,
    senderIsOwner: params.senderIsOwner,
    preparedMessageToolCatalog: params.preparedMessageToolCatalog,
  };
}

function resolveMessageToolDiscoveryChannels(params: MessageToolDiscoveryParams) {
  const currentChannel = normalizeMessageChannel(params.currentChannelProvider);
  const boundChannels = new Set<string>();
  if (currentChannel && currentChannel !== INTERNAL_MESSAGE_CHANNEL) {
    boundChannels.add(currentChannel);
  }
  if (params.agentId) {
    for (const binding of listRouteBindings(params.cfg)) {
      const channel = normalizeRouteBindingChannelId(binding.match.channel);
      if (channel && normalizeAgentId(binding.agentId) === normalizeAgentId(params.agentId)) {
        boundChannels.add(channel);
      }
    }
  }
  return listMessageActionDiscoveryChannels(params.preparedMessageToolCatalog)
    .filter(
      (plugin) =>
        isAccountEnabled(params.cfg.channels?.[plugin.id]) &&
        (params.isScheduledRun || boundChannels.size === 0 || boundChannels.has(plugin.id)),
    )
    .toSorted((left, right) => left.id.localeCompare(right.id));
}

function acceptsThreadId(channel: ReturnType<typeof listMessageActionDiscoveryChannels>[number]) {
  return "capabilities" in channel
    ? acceptsDeliveryThreadId(channel)
    : channel.acceptsThreadId !== false;
}

function* hasConfiguredDeliverySteps(
  params: MessageToolDiscoveryParams,
  threadActions?: readonly string[],
): MessageActionDiscoverySteps<boolean> {
  const checkSender =
    !threadActions ||
    threadActions.some(
      (action) => resolveChannelMessageActionFacts(action)?.threadTarget === "delivery",
    );
  const pluginActions = threadActions
    ?.filter(isChannelMessageActionName)
    .filter((action) => !resolveChannelMessageActionFacts(action)?.threadTarget);
  for (const channel of listMessageActionDiscoveryChannels(params.preparedMessageToolCatalog)) {
    if (
      !isAccountEnabled(params.cfg.channels?.[channel.id]) ||
      (threadActions && !acceptsThreadId(channel))
    ) {
      continue;
    }
    const selected =
      channel.threading && channel.actions
        ? pluginActions?.filter(
            (action) => resolveActionThreadTarget(action, channel.threading).delivery,
          )
        : undefined;
    if (selected?.length) {
      const supported = yield* listCrossChannelSchemaSupportedMessageActionsSteps(
        buildMessageActionDiscoveryInput({ ...params, currentAccountId: undefined }, channel.id),
      );
      if (supported.some((action) => selected.includes(action))) {
        return true;
      }
    }
    if (!checkSender) {
      continue;
    }
    const outbound = resolveConfiguredOutboundMessageToolDiscoveryAdapter(
      channel.id,
      params.preparedMessageToolCatalog,
    );
    if (!outbound) {
      continue;
    }
    const configured = yield {
      pluginId: channel.id,
      actions: outbound,
      context: createMessageActionDiscoveryContext(
        buildMessageActionDiscoveryInput(params, channel.id),
      ),
      includeActions: true,
    };
    if (configured.actions.includes("send")) {
      return true;
    }
  }
  return false;
}

type MessageToolSchemaDiscovery = {
  actions: string[];
  available: boolean;
  channels: ReturnType<typeof resolveMessageToolDiscoveryChannels>;
  includeThreadId: boolean;
};

function* resolveMessageToolSchemaActionsSteps(
  params: MessageToolDiscoveryParams,
): MessageActionDiscoverySteps<MessageToolSchemaDiscovery> {
  const currentChannel = normalizeMessageChannel(params.currentChannelProvider);
  const actions = new Set<string>();
  const channels = resolveMessageToolDiscoveryChannels(params);
  const allowed = resolveAllowedMessageActions(params);
  const allowedAction = (action: string) => !allowed || allowed.includes(action);
  // A plugin can require IDs for topic controls while rejecting separate IDs on sends.
  const usesControlId = (action: string) =>
    isBoundThreadControl(action) &&
    resolveChannelMessageActionFacts(action)?.threadTarget !== "parent";
  const allowAcrossProviders =
    !currentChannel ||
    resolveEffectiveMessageToolsConfig(params)?.crossContext?.allowAcrossProviders !== false;
  let includeThreadId = channels.length === 0;
  let available =
    currentChannel === INTERNAL_MESSAGE_CHANNEL || params.supportsPromptReactions === true;
  if (currentChannel) {
    for (const action of yield* listChannelSupportedActionsSteps(
      buildMessageActionDiscoveryInput(params, currentChannel),
    )) {
      available = true;
      actions.add(action);
      includeThreadId ||= allowedAction(action) && usesControlId(action);
    }
  }
  for (const plugin of channels) {
    const threaded = acceptsThreadId(plugin);
    if (plugin.id === currentChannel) {
      includeThreadId ||= threaded;
      continue;
    }
    const input = buildMessageActionDiscoveryInput(params, plugin.id);
    const discovered = currentChannel
      ? yield* listCrossChannelSchemaSupportedMessageActionsSteps(input)
      : yield* listChannelSupportedActionsSteps(input);
    for (const action of discovered) {
      available = true;
      actions.add(action);
      includeThreadId ||=
        allowedAction(action) &&
        (threaded || usesControlId(action)) &&
        (allowAcrossProviders || !resolveChannelMessageActionFacts(action)?.crossContext);
    }
  }
  if (
    !actions.has("read") &&
    params.scheduledAccountScope?.discoverDiscordRead &&
    listMessageActionDiscoveryChannels(params.preparedMessageToolCatalog).some(
      (plugin) => plugin.id === "discord",
    )
  ) {
    const supported = yield* listChannelSupportedActionsSteps({
      ...buildMessageActionDiscoveryInput(params, "discord"),
      accountId: undefined,
    });
    if (supported.includes("read")) {
      actions.add("read");
      available = true;
    }
  }
  if (!available) {
    available = yield* hasConfiguredDeliverySteps(params);
  }
  actions.add("send");
  if (!currentChannel) {
    actions.add("broadcast");
  }
  if (params.supportsPromptReactions) {
    actions.add("react");
  }
  const filtered = Array.from(actions).filter(allowedAction);
  includeThreadId ||= filtered.includes("read");
  const advertised = filtered.length > 0 ? filtered : (allowed ?? []);
  if (!includeThreadId && allowAcrossProviders && advertised.length) {
    includeThreadId = yield* hasConfiguredDeliverySteps(params, advertised);
  }
  return { actions: sortUniqueStrings(advertised), available, channels, includeThreadId };
}

function* resolveIncludeCapabilitySteps(
  params: MessageToolDiscoveryParams,
  channels: MessageToolSchemaDiscovery["channels"],
  capability: ChannelMessageCapability,
): MessageActionDiscoverySteps<boolean> {
  const currentChannel = normalizeMessageChannel(params.currentChannelProvider);
  if (currentChannel) {
    const discovered = yield* resolveCurrentMessageActionDiscoverySteps(
      buildMessageActionDiscoveryInput(params, currentChannel),
      { includeCapabilities: true },
    );
    if (discovered?.capabilities.includes(capability)) {
      return true;
    }
  }
  for (const plugin of channels) {
    if (plugin.id === currentChannel) {
      continue;
    }
    const accountId = resolveDiscoveryAccountId(params, plugin.id, undefined);
    const discovered = yield {
      pluginId: plugin.id,
      actions: plugin.actions,
      context: { cfg: params.cfg, ...(accountId !== undefined ? { accountId } : {}) },
      includeCapabilities: true,
    };
    if (discovered.capabilities.includes(capability)) {
      return true;
    }
  }
  return false;
}

function resolveIncludeBestEffort(params: MessageToolDiscoveryParams): boolean {
  const currentChannel = normalizeMessageChannel(params.currentChannelProvider);
  if (!currentChannel || !isAccountEnabled(params.cfg.channels?.[currentChannel])) {
    return false;
  }
  const prepared = params.preparedMessageToolCatalog?.getChannel(currentChannel);
  if (params.preparedMessageToolCatalog) {
    return prepared?.reconcilesUnknownSend ?? false;
  }
  const adapter =
    getLoadedChannelPlugin(currentChannel as Parameters<typeof getLoadedChannelPlugin>[0])
      ?.message ??
    getChannelPlugin(currentChannel as Parameters<typeof getChannelPlugin>[0])?.message;
  return (
    adapter?.durableFinal?.capabilities?.reconcileUnknownSend === true &&
    typeof adapter.durableFinal.reconcileUnknownSend === "function"
  );
}

function* buildMessageToolSchemaSteps(
  params: MessageToolDiscoveryParams,
  { actions, channels, includeThreadId }: MessageToolSchemaDiscovery,
): MessageActionDiscoverySteps<ReturnType<typeof buildMessageToolSchemaFromActions>> {
  const includePresentation = yield* resolveIncludeCapabilitySteps(
    params,
    channels,
    "presentation",
  );
  const includeDeliveryPin = yield* resolveIncludeCapabilitySteps(params, channels, "delivery-pin");
  const includeBestEffort = resolveIncludeBestEffort(params);
  const schemaActions = actions.length > 0 ? actions : ["send"];
  const extraProperties = yield* resolveChannelMessageToolSchemaPropertiesSteps({
    channels,
    advertisedActions: schemaActions,
    ...buildMessageActionDiscoveryInput(
      params,
      normalizeMessageChannel(params.currentChannelProvider) ?? undefined,
    ),
    resolveAccountIdForChannel: params.scheduledAccountScope
      ? (channel, contextualAccountId) =>
          resolveDiscoveryAccountId(params, channel, contextualAccountId)
      : undefined,
  });
  return buildMessageToolSchemaFromActions(schemaActions, {
    includeThreadId,
    includeClawHub:
      normalizeMessageChannel(params.currentChannelProvider) === INTERNAL_MESSAGE_CHANNEL,
    includePresentation,
    includeDeliveryPin,
    includeBestEffort,
    extraProperties:
      params.supportsPromptReactions && actions.includes("react")
        ? {
            ...extraProperties,
            emoji: Type.Optional(
              Type.String({
                description:
                  "One Unicode emoji for the current WebChat prompt; explicit external channels validate their own emoji.",
              }),
            ),
          }
        : extraProperties,
  });
}

export function resolveMessageToolDiscovery(params: MessageToolDiscoveryParams) {
  return runMessageActionDiscovery(resolveMessageToolDiscoverySteps(params));
}

export function resolveMessageToolDiscoveryAsync(params: MessageToolDiscoveryParams) {
  return runMessageActionDiscoveryAsync(resolveMessageToolDiscoverySteps(params));
}

function* resolveMessageToolDiscoverySteps(
  params: MessageToolDiscoveryParams,
): MessageActionDiscoverySteps<{
  actions: string[];
  available: boolean;
  schema: ReturnType<typeof buildMessageToolSchemaFromActions>;
}> {
  const discovery = yield* resolveMessageToolSchemaActionsSteps(params);
  const schema = yield* buildMessageToolSchemaSteps(params, discovery);
  return { actions: discovery.actions, schema, available: discovery.available };
}

export function resolveAgentAccountId(value?: string): string | undefined {
  const trimmed = normalizeOptionalString(value);
  return trimmed ? normalizeAccountId(trimmed) : undefined;
}

export function buildMessageToolDescription(
  actions: string[] | undefined,
  includeThreadId = true,
): string {
  const baseDescription = "Send/manage channel messages.";
  if (actions && actions.length > 0) {
    const sortedActions = sortUniqueStrings(actions);
    const description = `${baseDescription} Supports actions: ${sortedActions.join(", ")}.`;
    return includeThreadId && sortedActions.includes("read")
      ? `${description} Missing thread context: action="read" + threadId.`
      : description;
  }
  return `${baseDescription} Action families (availability depends on the channel): sending/editing/unsend, reactions, polls, pins, threads, file upload/download, moderation (timeout/kick/ban), roles, channel + category management, profile/presence.`;
}
