import {
  normalizeOptionalString,
  normalizeOptionalStringifiedId,
} from "@openclaw/normalization-core/string-coerce";
import { normalizeUniqueStringEntries } from "@openclaw/normalization-core/string-normalization";
import { resolveAgentConfig } from "../../agents/agent-scope-config.js";
import { readToolStringParam } from "../../agents/tools/common.js";
import type { ConversationReadInvocationOrigin } from "../../channels/plugins/conversation-read-origin.js";
import { getChannelPlugin } from "../../channels/plugins/index.js";
import { resolveChannelMessageActionFacts } from "../../channels/plugins/message-action-names.js";
import { resolveChannelPluginRegistration } from "../../channels/plugins/registry.js";
import { resolveSessionConversation } from "../../channels/plugins/session-conversation.js";
import type {
  ChannelId,
  ChannelMessageActionName,
  ChannelThreadingToolContext,
} from "../../channels/plugins/types.public.js";
import type { InternalChannelThreadingToolContext } from "../../channels/threading-tool-context-internal.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { MessageToolsConfig } from "../../config/types.tools.js";
import type { MessagePresentation } from "../../interactive/payload.js";
import { readBooleanParam } from "../../plugin-sdk/boolean-param.js";
import { stripTargetProviderPrefix } from "./channel-target-prefix.js";
import { MessageActionDeniedError } from "./message-action-denial.js";
import { resolveActionDeliveryTargetAlias } from "./message-action-spec.js";
import { resolveAndApplyOutboundThreadId } from "./message-action-threading.js";
import { normalizeTargetForProvider } from "./target-normalization.js";
import { formatTargetDisplay, lookupDirectoryDisplay } from "./target-resolver.js";

export type CrossContextDecoration = {
  prefix: string;
  suffix: string;
  presentationBuilder?: (message: string) => MessagePresentation;
};

function normalizeTarget(channel: ChannelId, raw: string): string | undefined {
  return normalizeTargetForProvider(channel, raw) ?? raw.trim();
}

function isCrossContextTarget(params: {
  channel: ChannelId;
  target: string;
  toolContext?: ChannelThreadingToolContext;
}): boolean {
  if (
    params.toolContext &&
    getChannelPlugin(params.channel)?.threading?.matchesToolContextTarget?.({
      target: params.target,
      toolContext: params.toolContext,
    })
  ) {
    return false;
  }
  const currentTargets = [
    params.toolContext?.currentMessagingTarget?.trim(),
    params.toolContext?.currentChannelId?.trim(),
  ].filter((target): target is string => Boolean(target));
  if (currentTargets.length === 0) {
    return false;
  }
  const normalizedTarget = normalizeTarget(params.channel, params.target);
  if (!normalizedTarget) {
    return false;
  }
  return !currentTargets.some(
    (currentTarget) => normalizeTarget(params.channel, currentTarget) === normalizedTarget,
  );
}

/**
 * Names the current conversation as destinations are judged. A source may carry its thread apart
 * from its target (`/tools/invoke` binds a chat and a thread through separate headers), and the
 * channel's source-reply matcher then also accepts the bare parent chat, which a resolved
 * destination without that thread no longer is.
 */
function resolveJudgedSourceContext(
  channel: ChannelId,
  toolContext: ChannelThreadingToolContext,
): ChannelThreadingToolContext {
  const threadId = toolContext.currentThreadTs?.trim();
  const resolveCurrentChannelId = getChannelPlugin(channel)?.threading?.resolveCurrentChannelId;
  if (!threadId || !resolveCurrentChannelId) {
    return toolContext;
  }
  const withThread = (current: string | undefined) => {
    const to = current?.trim();
    return to ? (resolveCurrentChannelId({ to, threadId }) ?? to) : current;
  };
  return {
    ...toolContext,
    currentChannelId: withThread(toolContext.currentChannelId),
    currentMessagingTarget: withThread(toolContext.currentMessagingTarget),
  };
}

// Delivery sends these into the conversation their thread selects.
const THREAD_DELIVERY_ACTIONS: ReadonlySet<ChannelMessageActionName> = new Set([
  "send",
  "upload-file",
  "poll",
  "thread-reply",
]);
// These act through the base chat target and the conversation their thread names, so both must be
// current: Telegram renames the topic a thread id names and posts a sticker into it, ahead of the
// target's topic. Other actions' thread ids are ignored by their channels (#213048).
const THREAD_TARGET_ACTIONS: ReadonlySet<ChannelMessageActionName> = new Set([
  "topic-edit",
  "sticker",
]);
// A new topic is a sibling conversation in the parent chat, whatever topic the request names.
const PARENT_CONVERSATION_ACTIONS: ReadonlySet<ChannelMessageActionName> = new Set([
  "topic-create",
]);
// Renaming a topic changes the chat that holds it, so a turn bound to that chat may rename any of
// its topics; a turn inside a topic may still rename only that topic.
const CHAT_SCOPED_THREAD_ACTIONS: ReadonlySet<ChannelMessageActionName> = new Set(["topic-edit"]);
// Where the thread is carried apart from the target, an upload also posts into the thread it
// selects (Slack).
const SEPARATE_THREAD_DELIVERY_ACTIONS: ReadonlySet<ChannelMessageActionName> = new Set([
  ...THREAD_DELIVERY_ACTIONS,
  "upload-file",
]);
// These change an existing message named by id. Slack, Matrix and Telegram resolve that id across
// the whole channel, room or chat, so the target alone does not keep them in a thread.
const MESSAGE_WRITE_ACTIONS: ReadonlySet<ChannelMessageActionName> = new Set([
  "edit",
  "delete",
  "pin",
  "unpin",
  "react",
  "unsend",
  "poll-vote",
]);

/**
 * Returns the explicit or inherited thread delivery will apply, and the reply anchor delivery keeps
 * once the channel's reply transport has canonicalized it against that thread, read from a copy of
 * the params. Slack swaps an anchor that isn't a message timestamp for the thread it posts into.
 */
function resolveDeliveryThread(
  params: Parameters<typeof enforceCrossContextPolicy>[0],
  to: string,
): { threadId?: string; replyTo?: string } {
  const args = { ...params.args };
  const threading = getChannelPlugin(params.channel)?.threading;
  const threadId = resolveAndApplyOutboundThreadId(args, {
    cfg: params.cfg,
    to,
    accountId: readToolStringParam(params.args, "accountId"),
    toolContext: params.toolContext,
    resolveAutoThreadId: threading?.resolveAutoThreadId,
    resolveReplyTransport: threading?.resolveReplyTransport,
    replyToIsExplicit: readToolStringParam(params.args, "replyTo") !== undefined,
  });
  return { threadId, replyTo: readToolStringParam(args, "replyTo") };
}

/**
 * Reads the thread a binding names in its target alone (a Telegram `chat:topic:N` binding without
 * a separate thread id), so a topic-bound source is judged as inside that topic.
 */
function resolveBindingThreadId(
  channel: ChannelId,
  toolContext: ChannelThreadingToolContext | undefined,
): string | undefined {
  for (const binding of [toolContext?.currentChannelId, toolContext?.currentMessagingTarget]) {
    const rawId = binding?.trim();
    const threadId = rawId
      ? resolveSessionConversation({ channel, kind: "group", rawId })?.threadId
      : undefined;
    if (threadId) {
      return threadId;
    }
  }
  return undefined;
}

/**
 * Returns the first message a content send answers, by `replyTo`, a thread-reply's `messageId` or,
 * with `threadAnchors`, the message its thread id names, that is not one of `known`.
 */
function resolveOutsideReplyAnchor(
  params: Parameters<typeof enforceCrossContextPolicy>[0],
  known: ReadonlyArray<string | undefined>,
  threadAnchors: boolean,
): string | undefined {
  if (resolveChannelMessageActionFacts(params.action)?.crossContext !== "marker") {
    return undefined;
  }
  const anchors = [
    params.args.replyTo ?? params.args.reply_to,
    params.action === "thread-reply"
      ? (params.args.messageId ?? params.args.message_id)
      : undefined,
    threadAnchors ? params.args.threadId : undefined,
  ].map((raw) => (typeof raw === "number" ? String(raw) : normalizeOptionalString(raw)));
  return anchors.find((anchor) => anchor && !known.includes(anchor));
}

/**
 * Judges the thread an action reaches from a source inside a thread, where the target check sees
 * one conversation for every thread in a channel: a send on a channel that keeps threads apart
 * from its targets (no `resolveCurrentChannelId`, as on Slack or Matrix), or a write to a message
 * named by id; from any source, a reply whose anchor picks its conversation. Describes where an
 * action outside the source's own conversation would land; undefined when it stays there.
 */
function resolveDeniedThreadPlacement(
  params: Parameters<typeof enforceCrossContextPolicy>[0],
  to: string,
): string | undefined {
  const sourceThread =
    normalizeOptionalString(params.toolContext?.currentThreadTs) ??
    resolveBindingThreadId(params.channel, params.toolContext);
  const sourceMessage = normalizeOptionalStringifiedId(params.toolContext?.currentMessageId);
  const threading = getChannelPlugin(params.channel)?.threading;
  // A source at the channel level keeps the threads nested in its channel (#213048), including the
  // one a top-level turn opens under its own message. A source inside a thread keeps that thread.
  // A root whose thread is its own message is inside one when the channel says posting at the
  // channel would leave it (a Slack Agent View root), and at the channel level otherwise.
  if (
    !sourceThread ||
    (sourceThread === sourceMessage && params.toolContext?.sameChannelThreadRequired !== true)
  ) {
    // Where a reply posts into the conversation that holds its anchor (Feishu), the anchor also
    // picks the conversation, and the turn's own message is the only one known to be in this one.
    const outsideAnchor = threading?.replyFollowsAnchor
      ? resolveOutsideReplyAnchor(params, [sourceMessage], true)
      : undefined;
    return outsideAnchor ? `reply to message="${outsideAnchor}"` : undefined;
  }
  if (MESSAGE_WRITE_ACTIONS.has(params.action)) {
    // A bundled handler that confirms the message is in the current thread before acting owns this
    // check: Telegram's needs a provider-observed binding to the turn's account, chat and topic
    // (#112794) and refuses a message without one. It confirms only delegated calls and leaves a
    // direct operator's (`/tools/invoke` bound by its headers) unchecked, so those keep this rule.
    const registration = resolveChannelPluginRegistration(params.channel);
    if (
      params.conversationReadOrigin !== "direct-operator" &&
      registration?.origin === "bundled" &&
      registration.plugin.actions?.providerOwnedThreadMembership?.includes(params.action)
    ) {
      return undefined;
    }
    // Otherwise core cannot tell which thread holds a message without asking the provider, so a
    // thread turn may only change the messages it knows are in its thread: the root and its own.
    // Every reference a handler may act on must be known: Matrix and iMessage vote on `pollId`
    // ahead of `messageId`, so a vote naming both cannot pass on one and act on the other.
    const references = [
      params.action === "poll-vote" ? (params.args.pollId ?? params.args.poll_id) : undefined,
      params.args.messageId ?? params.args.message_id,
    ].map((raw) => (typeof raw === "number" ? String(raw) : normalizeOptionalString(raw)));
    const outside = references.find(
      (reference) => reference && reference !== sourceThread && reference !== sourceMessage,
    );
    return outside ? `message="${outside}"` : undefined;
  }
  const messageAddressed = threading?.threadAddressing === "message";
  // A content send that names a message to reply to can land where that message is (Feishu
  // replies to its anchor ahead of any thread id, and its thread-reply names the message to
  // thread under), so from a thread turn the anchor must be a message known to be in the
  // thread. Message-addressed channels judge `replyTo` with their own precedence below.
  const outsideAnchor = messageAddressed
    ? undefined
    : resolveOutsideReplyAnchor(params, [sourceThread, sourceMessage], false);
  if (outsideAnchor) {
    return `reply to message="${outsideAnchor}"`;
  }
  if (!SEPARATE_THREAD_DELIVERY_ACTIONS.has(params.action) || threading?.resolveCurrentChannelId) {
    return undefined;
  }
  // A message-addressed transport posts a reply into the replied message's thread. Slack's send
  // takes a usable replyTo ahead of threadId and its upload an explicit threadId ahead of replyTo.
  const delivery = resolveDeliveryThread(params, to);
  const replyTo = messageAddressed ? delivery.replyTo : undefined;
  const explicitThread = readToolStringParam(params.args, "threadId");
  const thread =
    params.action === "upload-file" && explicitThread
      ? explicitThread
      : (replyTo ?? delivery.threadId);
  if (thread === undefined) {
    // Those are all of a message-addressed send's thread selectors, and a channel that names the
    // thread a bare send inherits reports none only for a send it posts at the top level (a Teams
    // route with the top-level reply style). Elsewhere the channel may thread a bare send itself
    // (Feishu topics), but an explicit opt-out from the inherited thread asks for the top level.
    const placesBareSends = messageAddressed || threading?.resolveAutoThreadId !== undefined;
    const optsOut = params.args.topLevel === true || params.args.threadId === null;
    return placesBareSends || optsOut ? "at the top level" : undefined;
  }
  // Only the root names the thread: Slack takes a reply's ts as thread_ts too, and that post can
  // land outside the thread.
  if (thread !== sourceThread) {
    return `thread="${thread}"`;
  }
  // A Slack reply broadcast is also posted at the channel's top level.
  return readBooleanParam(params.args, "replyBroadcast") === true
    ? `thread="${thread}" and at the top level`
    : undefined;
}

function resolveBaseConversation(channel: ChannelId, target: string): string {
  const rawId = stripTargetProviderPrefix(target, channel);
  return resolveSessionConversation({ channel, kind: "group", rawId })?.baseConversationId ?? rawId;
}

/** Lists the conversations an action's effect can reach; each must be the current one. */
function resolveJudgedTargets(
  params: Parameters<typeof enforceCrossContextPolicy>[0],
  requestedTarget: string | undefined,
  currentTarget: string,
): string[] {
  const threading = getChannelPlugin(params.channel)?.threading;
  const delivers =
    THREAD_DELIVERY_ACTIONS.has(params.action) ||
    // Only channels with target-addressed threads rewrite sticker `to` via `threadId`;
    // side-band topic channels resolve sticker topics from provider-specific params.
    (params.action === "sticker" && Boolean(threading?.isThreadAddressedByTarget));
  if (!requestedTarget && !delivers) {
    return [];
  }
  if (requestedTarget && PARENT_CONVERSATION_ACTIONS.has(params.action)) {
    const parent =
      resolveSessionConversation({ channel: params.channel, kind: "group", rawId: requestedTarget })
        ?.baseConversationId ?? requestedTarget;
    return [parent, requestedTarget];
  }
  if (requestedTarget && !delivers && !THREAD_TARGET_ACTIONS.has(params.action)) {
    return [requestedTarget];
  }
  // Some transports address a thread as a separate conversation.
  const resolveCurrentChannelId = threading?.resolveCurrentChannelId;
  const to = requestedTarget ?? currentTarget;
  const threadId = resolveCurrentChannelId ? resolveDeliveryThread(params, to).threadId : undefined;
  const threadedTarget = threadId
    ? (resolveCurrentChannelId?.({ to, threadId }) ?? requestedTarget)
    : requestedTarget;
  // Telegram reads `messageThreadId` (or `message_thread_id`) ahead of `threadId`. A thread the
  // channel resolves inside the target's conversation can be that topic, so judge it as well;
  // Discord resolves a thread to its own channel and never reads the alias.
  const aliasTargets = resolveCurrentChannelId
    ? ["messageThreadId", "message_thread_id"].flatMap((key) => {
        const raw = params.args[key];
        const aliasThread =
          typeof raw === "number"
            ? Number.isSafeInteger(raw)
              ? String(raw)
              : undefined
            : normalizeOptionalString(raw);
        const aliasTarget = aliasThread
          ? resolveCurrentChannelId({ to, threadId: aliasThread })
          : undefined;
        return aliasTarget &&
          resolveBaseConversation(params.channel, aliasTarget) ===
            resolveBaseConversation(params.channel, to)
          ? [aliasTarget]
          : [];
      })
    : [];
  // A thread is not authority for an effect outside it: other actions must also request the
  // current conversation, and a thread they carry can only narrow that. A thread the channel
  // resolves to another conversation replaces the target, which only a delivery follows.
  const narrowsTarget =
    delivers ||
    !requestedTarget ||
    !threadedTarget ||
    resolveBaseConversation(params.channel, threadedTarget) ===
      resolveBaseConversation(params.channel, requestedTarget);
  const judged = delivers
    ? [threadedTarget, ...aliasTargets]
    : [requestedTarget, narrowsTarget ? threadedTarget : undefined, ...aliasTargets];
  return judged.filter((target): target is string => target !== undefined);
}

function mergeMessagePolicy<T extends object>(global: T | undefined, agent: T | undefined) {
  return global || agent ? { ...global, ...agent } : undefined;
}

export function resolveEffectiveMessageToolsConfig(params: {
  cfg: OpenClawConfig;
  agentId?: string | null;
}): MessageToolsConfig | undefined {
  const { cfg, agentId } = params;
  const trimmedAgentId = agentId?.trim();
  const globalConfig = cfg.tools?.message;
  if (!trimmedAgentId) {
    return globalConfig;
  }
  const agentConfig = resolveAgentConfig(cfg, trimmedAgentId)?.tools?.message;
  if (!agentConfig) {
    return globalConfig;
  }
  const crossContext = mergeMessagePolicy(globalConfig?.crossContext, agentConfig.crossContext);
  // A global confinement is a floor: an agent's list adds kinds and never clears one. An operator
  // who wants an agent unconfined sets confinement per agent instead of globally.
  const confineChatTypes = [
    ...new Set([
      ...(globalConfig?.crossContext?.confineChatTypes ?? []),
      ...(agentConfig.crossContext?.confineChatTypes ?? []),
    ]),
  ];
  return {
    ...globalConfig,
    ...agentConfig,
    crossContext: crossContext
      ? {
          ...crossContext,
          ...(confineChatTypes.length > 0 ? { confineChatTypes } : {}),
          marker: mergeMessagePolicy(
            globalConfig?.crossContext?.marker,
            agentConfig.crossContext?.marker,
          ),
        }
      : undefined,
    broadcast: mergeMessagePolicy(globalConfig?.broadcast, agentConfig.broadcast),
    actions: mergeMessagePolicy(globalConfig?.actions, agentConfig.actions),
  };
}

export function resolveAllowedMessageActions(params: {
  cfg: OpenClawConfig;
  agentId?: string | null;
}): string[] | undefined {
  const allow = resolveEffectiveMessageToolsConfig(params)?.actions?.allow;
  if (!allow) {
    return undefined;
  }
  const normalized = normalizeUniqueStringEntries(allow);
  return normalized.length > 0 ? normalized : undefined;
}

export function enforceMessageActionAllowlist(params: {
  cfg: OpenClawConfig;
  agentId?: string | null;
  action: ChannelMessageActionName;
}): void {
  const allowed = resolveAllowedMessageActions(params);
  if (!allowed || allowed.includes(params.action)) {
    return;
  }
  throw new MessageActionDeniedError(
    `Message action "${params.action}" is disabled for this agent.`,
    "message_action_disabled",
    "message-actions:allowlist",
  );
}

/** Reads the cross-context restrictions that bind a call from its source conversation. */
function resolveCrossContextRestriction(params: {
  toolContext?: InternalChannelThreadingToolContext;
  cfg: OpenClawConfig;
  agentId?: string | null;
}) {
  const crossContext = resolveEffectiveMessageToolsConfig(params)?.crossContext;
  // Confinement keys on the host-reported conversation kind; turns without one are not confined.
  // A header-bound call has no source kind, so it is routed by the kind its target reads as.
  const sourceChatType = params.toolContext?.currentChatType;
  const routing =
    sourceChatType === undefined ? params.toolContext?.inferredRoutingChatType : undefined;
  const chatType = sourceChatType ?? routing?.chatType;
  const confinedKinds = crossContext?.confineChatTypes ?? [];
  const confinedByKind = chatType !== undefined && confinedKinds.includes(chatType);
  // A header-bound call's kind read from its target can miss a DM addressed by its conversation
  // id (Slack `D...`, a Matrix DM room), so it is confined under any listed kind.
  const confinedUnconfirmed =
    !confinedByKind && confinedKinds.length > 0 && routing !== undefined && !routing.confirmed;
  const confined = confinedByKind || confinedUnconfirmed;
  const confinedReason = confinedByKind
    ? ` tools.message.crossContext.confineChatTypes keeps ${chatType} turns in their current conversation.`
    : confinedUnconfirmed
      ? ` tools.message.crossContext.confineChatTypes confines this call because the kind of the conversation its headers bind could not be confirmed (its target reads as ${chatType ?? "unknown"}).`
      : "";
  return {
    confinedReason,
    allowWithinProvider: !confined && crossContext?.allowWithinProvider !== false,
    allowAcrossProviders: !confined && crossContext?.allowAcrossProviders !== false,
  };
}

function resolveCurrentTarget(toolContext: ChannelThreadingToolContext | undefined) {
  return toolContext?.currentChannelId?.trim() ?? toolContext?.currentMessagingTarget?.trim();
}

/**
 * Says whether the same-provider check judges the thread a call reaches: a guarded action from a
 * bound conversation on the target's provider, under `allowWithinProvider: false` or a
 * confinement that covers the turn.
 */
export function crossContextPolicyJudgesThread(params: {
  channel: ChannelId;
  action: ChannelMessageActionName;
  toolContext?: InternalChannelThreadingToolContext;
  cfg: OpenClawConfig;
  agentId?: string | null;
}): boolean {
  const currentProvider = params.toolContext?.currentChannelProvider;
  return (
    Boolean(resolveChannelMessageActionFacts(params.action)?.crossContext) &&
    (!currentProvider || currentProvider === params.channel) &&
    !resolveCrossContextRestriction(params).allowWithinProvider &&
    Boolean(resolveCurrentTarget(params.toolContext))
  );
}

export function enforceCrossContextPolicy(params: {
  channel: ChannelId;
  action: ChannelMessageActionName;
  args: Record<string, unknown>;
  toolContext?: InternalChannelThreadingToolContext;
  cfg: OpenClawConfig;
  agentId?: string | null;
  conversationReadOrigin?: ConversationReadInvocationOrigin;
}): void {
  if (!resolveChannelMessageActionFacts(params.action)?.crossContext) {
    return;
  }

  const currentProvider = params.toolContext?.currentChannelProvider;
  const { confinedReason, allowWithinProvider, allowAcrossProviders } =
    resolveCrossContextRestriction(params);

  if (currentProvider && currentProvider !== params.channel) {
    if (!allowAcrossProviders) {
      throw new MessageActionDeniedError(
        `Cross-context messaging denied: action=${params.action} target provider "${params.channel}" while bound to "${currentProvider}".${confinedReason}`,
        "message_cross_context_denied",
        "message-cross-context:provider",
      );
    }
    return;
  }

  if (allowWithinProvider) {
    return;
  }

  const currentTarget = resolveCurrentTarget(params.toolContext);
  if (!currentTarget) {
    return;
  }

  const targetKeys =
    params.action === "thread-reply" || params.action === "thread-create"
      ? ["channelId", "to"]
      : ["to", "channelId"];
  let target: string | undefined;
  for (const key of targetKeys) {
    target = normalizeOptionalString(params.args[key]);
    if (target) {
      break;
    }
  }
  const sourceContext =
    params.toolContext && resolveJudgedSourceContext(params.channel, params.toolContext);
  // A plugin's native destination alias names the chat its handler acts on even next to
  // a target (Telegram topic chatId), so it must pass the same check on its own, unless it
  // names the conversation that holds the target, whose thread is judged with the target.
  const { target: _target, to: _to, ...aliasArgs } = params.args;
  const aliasSpec = getChannelPlugin(params.channel)?.actions?.messageActionTargetAliases?.[
    params.action
  ];
  const aliasTarget = aliasSpec
    ? resolveActionDeliveryTargetAlias(params.action, aliasArgs, {
        channel: params.channel,
        aliasSpec,
      })
    : undefined;
  const isOutsideTurn = (candidate: string) =>
    isCrossContextTarget({
      channel: params.channel,
      target: candidate,
      toolContext: sourceContext,
    });
  const judgedAliasTarget =
    aliasTarget &&
    target &&
    normalizeTarget(params.channel, aliasTarget) ===
      normalizeTarget(params.channel, resolveBaseConversation(params.channel, target))
      ? undefined
      : aliasTarget;
  const deniedTarget = [
    ...resolveJudgedTargets(params, target, currentTarget),
    judgedAliasTarget,
  ].find(
    (candidate): candidate is string =>
      candidate !== undefined &&
      isOutsideTurn(candidate) &&
      (!CHAT_SCOPED_THREAD_ACTIONS.has(params.action) ||
        isOutsideTurn(resolveBaseConversation(params.channel, candidate))),
  );
  const deniedPlacement = deniedTarget
    ? undefined
    : resolveDeniedThreadPlacement(params, target ?? currentTarget);
  if (!deniedTarget && !deniedPlacement) {
    return;
  }

  const boundTarget =
    sourceContext?.currentChannelId?.trim() ??
    sourceContext?.currentMessagingTarget?.trim() ??
    currentTarget;
  const sourceThread = deniedPlacement && params.toolContext?.currentThreadTs?.trim();
  const bound = `"${boundTarget}"${sourceThread ? ` thread="${sourceThread}"` : ""}`;
  const denied = deniedPlacement
    ? `target="${target ?? currentTarget}" ${deniedPlacement}`
    : `target="${deniedTarget}"`;
  throw new MessageActionDeniedError(
    `Cross-context messaging denied: action=${params.action} ${denied} while bound to ${bound} (channel=${params.channel}).${confinedReason}`,
    "message_cross_context_denied",
    "message-cross-context:target",
  );
}

export async function buildCrossContextDecoration(params: {
  cfg: OpenClawConfig;
  channel: ChannelId;
  target: string;
  toolContext?: ChannelThreadingToolContext;
  accountId?: string | null;
  agentId?: string | null;
}): Promise<CrossContextDecoration | null> {
  const currentTarget =
    params.toolContext?.currentChannelId ?? params.toolContext?.currentMessagingTarget;
  if (
    !currentTarget ||
    params.toolContext?.skipCrossContextDecoration ||
    !isCrossContextTarget(params)
  ) {
    return null;
  }

  const markerConfig = resolveEffectiveMessageToolsConfig(params)?.crossContext?.marker;
  if (markerConfig?.enabled === false) {
    return null;
  }

  const currentName =
    (await lookupDirectoryDisplay({
      cfg: params.cfg,
      channel: params.channel,
      targetId: currentTarget,
      accountId: params.accountId ?? undefined,
    })) ?? currentTarget;
  const originLabel = formatTargetDisplay({
    channel: params.channel,
    target: currentTarget,
    display: currentName,
  });
  const prefixTemplate = markerConfig?.prefix ?? "[from {channel}] ";
  const suffixTemplate = markerConfig?.suffix ?? "";
  const prefix = prefixTemplate.replaceAll("{channel}", originLabel);
  const suffix = suffixTemplate.replaceAll("{channel}", originLabel);

  const buildPresentation = getChannelPlugin(params.channel)?.messaging
    ?.buildCrossContextPresentation;
  const presentationBuilder = buildPresentation
    ? (message: string) =>
        buildPresentation({
          originLabel,
          message,
          cfg: params.cfg,
          accountId: params.accountId ?? undefined,
        })
    : undefined;

  return { prefix, suffix, presentationBuilder };
}

export function shouldApplyCrossContextMarker(action: ChannelMessageActionName): boolean {
  return resolveChannelMessageActionFacts(action)?.crossContext === "marker";
}

export function applyCrossContextDecoration(params: {
  message: string;
  decoration: CrossContextDecoration;
  preferPresentation: boolean;
}): {
  message: string;
  presentation?: MessagePresentation;
} {
  const buildPresentation = params.decoration.presentationBuilder;
  if (params.preferPresentation && buildPresentation) {
    return {
      message: params.message,
      presentation: buildPresentation(params.message),
    };
  }
  return { message: `${params.decoration.prefix}${params.message}${params.decoration.suffix}` };
}
