import {
  resolveAckReaction,
  shouldAckReaction as shouldAckReactionGate,
} from "openclaw/plugin-sdk/channel-feedback";
import {
  projectChannelCommandText,
  buildMentionRegexes,
  classifyChannelInboundEvent,
  formatInboundEnvelope,
  matchesMentionWithExplicit,
  resolveInboundMentionDecision,
  resolveGroupThreadMentionFacts,
  resolveGroupThreadConfig,
  isGroupThreadRouteExclusive,
  resolveEnvelopeFormatOptions,
  resolveUnmentionedGroupInboundPolicy,
  toInboundMediaFactsWithMetadata,
} from "openclaw/plugin-sdk/channel-inbound";
import { resolveChannelMessageSourceReplyDeliveryMode } from "openclaw/plugin-sdk/channel-outbound";
import { hasControlCommand } from "openclaw/plugin-sdk/command-detection";
import { isAbortRequestText } from "openclaw/plugin-sdk/command-primitives-runtime";
import {
  normalizeCommandBody,
  shouldHandleTextCommands,
} from "openclaw/plugin-sdk/command-surface";
import { resolveChannelContextVisibilityMode } from "openclaw/plugin-sdk/context-visibility-runtime";
import {
  ensureConfiguredBindingRouteReady,
  resolveConversationLabel,
} from "openclaw/plugin-sdk/conversation-runtime";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  buildHistoryContextFromEntries,
  buildInboundHistoryFromEntries,
  type HistoryEntry,
} from "openclaw/plugin-sdk/reply-history";
import type { FinalizedMsgContext } from "openclaw/plugin-sdk/reply-runtime";
import { resolveInboundLastRouteSessionKey } from "openclaw/plugin-sdk/routing";
import { logVerbose, shouldLogVerbose } from "openclaw/plugin-sdk/runtime-env";
import { resolvePinnedMainDmOwnerFromAllowlist } from "openclaw/plugin-sdk/security-runtime";
import { getSessionEntryAsync, resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import {
  asOptionalRecord as asRecord,
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { normalizeStringEntriesLower } from "openclaw/plugin-sdk/string-normalization-runtime";
import { enqueueRoutedSystemEvent } from "openclaw/plugin-sdk/system-event-runtime";
import type { ResolvedSlackAccount } from "../../accounts.js";
import { reactSlackMessage } from "../../actions.js";
import { normalizeSlackAppContextEntities, isSlackAppContext } from "../../agent-context.js";
import { createSlackLookupClient } from "../../client.js";
import { formatSlackError } from "../../errors.js";
import { sendMessageSlack } from "../../send.js";
import { formatSlackTarget } from "../../target-parsing.js";
import type { SlackFile, SlackMessageEvent } from "../../types.js";
import { normalizeSlackAllowOwnerEntry, resolveSlackUserAllowListForTeam } from "../allow-list.js";
import { readSlackAssistantThreadContext } from "../assistant-thread-context.js";
import {
  authorizeSlackBotRoomMessage,
  resolveSlackCommandIngress,
  resolveSlackEffectiveAllowFrom,
} from "../auth.js";
import { resolveSlackChannelConfig } from "../channel-config.js";
import { stripSlackMentionsForCommandDetection } from "../commands.js";
import {
  buildSlackAssistantThreadMetadata,
  normalizeSlackChannelType,
  resolveSlackChatType,
  type SlackAssistantThreadContext,
  type SlackMonitorContext,
} from "../context.js";
import { authorizeSlackDirectMessage } from "../dm-auth.js";
import type { SlackEventScope } from "../event-scope.js";
import { slackInboundLog } from "../inbound-log.js";
import { getOrCreateWeakOwnerMap } from "../lru-map-cache.js";
import type { SlackMediaResult } from "../media-types.js";
import { escapeSlackMrkdwn } from "../mrkdwn.js";
import { resolveSlackRoomContextHints } from "../room-context.js";
import { resolveSlackThreadStarter, type SlackThreadStarter } from "../thread.js";
import { qualifySlackRoutePeerId } from "../workspace-routing.js";
import {
  discardSlackPreflightMedia,
  findSlackPreflightAudioFile,
  formatSlackAudioTranscriptForAgent,
  resolveSlackPreflightAudioTranscript,
  sendSlackPreflightAudioTranscriptEcho,
} from "./preflight-audio.js";
import { resolveSlackMessageContent } from "./prepare-content.js";
import { resolveSlackDmHistoryContext, resolveSlackDmHistoryLimit } from "./prepare-dm-history.js";
import { resolveSlackRoomHistory } from "./prepare-room-history.js";
import { resolveSlackRoutingContext } from "./prepare-routing.js";
import { resolveSlackGroupSessionSubject } from "./prepare-session-presentation.js";
import { resolveSlackThreadContextData } from "./prepare-thread-context.js";
import { resolveSlackThreadMentionPolicy } from "./prepare-thread-mentions.js";
import {
  collectSlackMentionIds,
  isSlackSubteamMentionForBot,
  normalizeSlackId,
} from "./subteam-mentions.js";
import { resolveSlackTimestampMs } from "./timestamp.js";
import type { PreparedSlackMessage, SlackMessageSourceOptions } from "./types.js";

const mentionRegexCache = new WeakMap<SlackMonitorContext, Map<string, RegExp[]>>();
const SLACK_ANY_MENTION_RE = /<@[^>]+>|<!subteam\^[^>]+>/;
const SLACK_USER_MENTION_RE = /<@([^>|]+)(?:\|[^>]+)?>/g;
const SLACK_SUBTEAM_MENTION_RE = /<!subteam\^([^>|]+)(?:\|[^>]+)?>/g;
const SLACK_SUBTEAM_MENTION_MARKER = "<!subteam^";
const SLACK_CHANNEL_ACCESS_DOCS_URL =
  "https://docs.openclaw.ai/channels/slack#access-control-and-routing";

function hasSlackAssistantThreadMetadata(
  context: Omit<SlackAssistantThreadContext, "updatedAt"> | undefined,
): boolean {
  return Boolean(context?.channelId || context?.teamId || context?.enterpriseId !== undefined);
}

function resolveSlackMessageAssistantThreadContext(
  message: SlackMessageEvent,
): Omit<SlackAssistantThreadContext, "updatedAt"> | undefined {
  const thread = asRecord(message.assistant_thread);
  if (!thread) {
    return undefined;
  }
  const context = asRecord(thread.context);
  const assistantChannelId = normalizeOptionalString(thread.channel_id) ?? message.channel;
  const threadTs = normalizeOptionalString(thread.thread_ts) ?? message.thread_ts ?? message.ts;
  if (!assistantChannelId || !threadTs) {
    return undefined;
  }
  return {
    assistantChannelId,
    threadTs,
    channelId: normalizeOptionalString(context?.channel_id),
    teamId: normalizeOptionalString(context?.team_id),
    enterpriseId:
      context?.enterprise_id === null ? null : normalizeOptionalString(context?.enterprise_id),
  };
}

async function restoreSlackAssistantThreadContextFromMetadata(params: {
  ctx: SlackMonitorContext;
  message: SlackMessageEvent;
  eventScope?: SlackEventScope;
}): Promise<Omit<SlackAssistantThreadContext, "updatedAt"> | undefined> {
  const threadTs = params.message.thread_ts;
  const parentUserId = params.message.parent_user_id?.trim();
  if (
    !params.message.channel ||
    !threadTs ||
    !parentUserId ||
    (parentUserId !== params.ctx.botUserId && parentUserId !== params.ctx.botId)
  ) {
    return undefined;
  }
  try {
    return await readSlackAssistantThreadContext({
      client: params.eventScope?.client ?? params.ctx.app.client,
      channelId: params.message.channel,
      threadTs,
    });
  } catch (err) {
    logVerbose(
      `slack assistant context restore failed channel=${params.message.channel} ts=${threadTs}: ${formatErrorMessage(err)}`,
    );
  }
  return undefined;
}

function resolveCachedMentionRegexes(
  ctx: SlackMonitorContext,
  agentId: string | undefined,
  options?: Parameters<typeof buildMentionRegexes>[2],
): RegExp[] {
  const key = [
    normalizeOptionalString(agentId) ?? "__default__",
    normalizeOptionalString(options?.provider),
    normalizeOptionalString(options?.conversationId ?? undefined),
    options?.providerPolicy ? JSON.stringify(options.providerPolicy) : "",
  ].join("\u001f");
  const byAgent = getOrCreateWeakOwnerMap(mentionRegexCache, ctx);
  const cached = byAgent.get(key);
  if (cached) {
    return cached;
  }
  const built = buildMentionRegexes(ctx.cfg, agentId, options);
  byAgent.set(key, built);
  return built;
}

type SlackInboundDropReason =
  | "bot-disabled"
  | "missing-user"
  | "missing-sender"
  | "channel-not-allowed"
  | "dm-disabled"
  | "dm-unauthorized"
  | "configured-binding-unavailable"
  | "ambiguous-thread"
  | "unauthorized-sender"
  | "unauthorized-bot"
  | "control-command-unauthorized"
  | "bot-missing-mention"
  | "mention-detection-unavailable"
  | "other-mention"
  | "missing-mention"
  | "empty-content"
  | "final-route-denied";

export async function prepareSlackMessage(params: {
  ctx: SlackMonitorContext;
  account: ResolvedSlackAccount;
  message: SlackMessageEvent;
  opts: SlackMessageSourceOptions & {
    onVisibleDrop?: () => void;
    sourceMessageIds?: readonly string[];
    abortSignal?: AbortSignal;
    isRuntimePolicyCurrent?: () => boolean;
  };
}): Promise<PreparedSlackMessage | null> {
  const { ctx, account, message, opts } = params;
  const { eventScope, onVisibleDrop, abortSignal, isRuntimePolicyCurrent } = opts;
  const installationIdentity = ctx.installationIdentity;
  const teamId = eventScope?.teamId ?? ctx.teamId;
  const drop = (reason: SlackInboundDropReason, parentUserId?: string): null => {
    slackInboundLog.info(
      `Slack inbound dropped: reason=${reason} source=${opts.source} channel=${message.channel} ts=${message.ts}`,
      {
        accountId: account.accountId,
        teamId,
        channelId: message.channel,
        messageTs: message.ts,
        source: opts.source,
        reason,
        ...(parentUserId ? { parentUserId } : {}),
      },
    );
    return null;
  };
  const slackClient = eventScope?.client ?? ctx.app.client;
  const cfg = ctx.cfg;
  let channelInfo: Awaited<ReturnType<SlackMonitorContext["resolveChannelName"]>> = {};
  let resolvedChannelType = normalizeSlackChannelType(message.channel_type, message.channel);
  if (resolvedChannelType !== "im") {
    channelInfo = await ctx.resolveChannelName(message.channel, eventScope);
    resolvedChannelType = normalizeSlackChannelType(
      message.channel_type ??
        channelInfo.type ??
        ctx.recallSlackChannelType(message.channel, eventScope),
      message.channel,
    );
  }
  const channelName = channelInfo.name;
  const chatType = resolveSlackChatType(resolvedChannelType);
  const isDirectMessage = chatType === "direct";
  const isGroupDm = chatType === "group";
  const isRoom = chatType === "channel";
  const isRoomish = !isDirectMessage;
  const channelConfig = isRoom
    ? resolveSlackChannelConfig({
        teamId,
        allowUnscoped: ctx.installationIdentity?.kind !== "enterprise",
        channelId: message.channel,
        channelName,
        channels: ctx.channelsConfig,
        channelKeys: ctx.channelsConfigKeys,
        defaultRequireMention: ctx.defaultRequireMention,
        allowNameMatching: ctx.allowNameMatching,
      })
    : null;
  const allowBotsSetting =
    channelConfig?.allowBots ?? account.config?.allowBots ?? cfg.channels?.slack?.allowBots ?? true;

  const isBotMessage = Boolean(message.bot_id);
  const messageText = message.text ?? "";
  if (isBotMessage) {
    if (
      (ctx.botUserId && message.user === ctx.botUserId) ||
      (ctx.botId && message.bot_id === ctx.botId)
    ) {
      return null;
    }
    if (!allowBotsSetting) {
      return drop("bot-disabled");
    }
  }

  if (isDirectMessage && !message.user) {
    return drop("missing-user");
  }

  const senderId = message.user ?? message.bot_id;
  if (!senderId) {
    return drop("missing-sender");
  }
  const resolveUserName = (userId: string) => ctx.resolveUserName(userId, eventScope);

  const mentionedUserIds = collectSlackMentionIds(messageText, SLACK_USER_MENTION_RE);
  const normalizedBotUserId = normalizeSlackId(ctx.botUserId);
  const explicitBotMention =
    opts.source === "app_mention" ||
    Boolean(normalizedBotUserId && mentionedUserIds.includes(normalizedBotUserId));
  if (
    !ctx.isChannelAllowed({
      teamId,
      channelId: message.channel,
      channelName,
      channelType: resolvedChannelType,
    })
  ) {
    if (isRoom && ctx.groupPolicy === "allowlist" && explicitBotMention && !isBotMessage) {
      let subject = "This OpenClaw bot";
      if (ctx.botUserId) {
        try {
          const botIdentity = await resolveUserName(ctx.botUserId);
          const botName = normalizeOptionalString(botIdentity?.name);
          if (botName) {
            subject = escapeSlackMrkdwn(botName);
          }
        } catch (error) {
          logVerbose(`slack allowlist denial bot-name lookup failed: ${formatSlackError(error)}`);
        }
      }
      try {
        await slackClient.chat.postEphemeral({
          token: ctx.botToken,
          channel: message.channel,
          user: senderId,
          text: `${subject} can’t reply here because this channel isn’t in its OpenClaw channel allowlist. Ask the OpenClaw owner to allow this channel. <${SLACK_CHANNEL_ACCESS_DOCS_URL}|Learn how to configure Slack channel access.>`,
        });
        onVisibleDrop?.();
      } catch (error) {
        ctx.runtime.error?.(
          `slack allowlist denial notice failed for channel ${message.channel}: ${formatSlackError(error)}`,
        );
      }
    }
    return drop("channel-not-allowed");
  }

  const allowFromLower = await resolveSlackEffectiveAllowFrom(ctx, {
    includePairingStore: isDirectMessage,
    eventScope,
  });

  if (isDirectMessage) {
    let dropReason: SlackInboundDropReason = "dm-unauthorized";
    const allowed = await authorizeSlackDirectMessage({
      ctx,
      accountId: account.accountId,
      senderId,
      eventScope,
      allowFromLower,
      resolveSenderName: resolveUserName,
      sendPairingReply: async (text) => {
        await sendMessageSlack(message.channel, text, {
          cfg,
          token: ctx.botToken,
          client: slackClient,
          accountId: account.accountId,
          eventScope,
        });
      },
      onDisabled: () => {
        dropReason = "dm-disabled";
      },
      onUnauthorized: ({ allowMatchMeta }) => {
        logVerbose(
          `Blocked unauthorized slack sender ${message.user} (dmPolicy=${ctx.dmPolicy}, ${allowMatchMeta})`,
        );
      },
      log: logVerbose,
    });
    if (!allowed) {
      return drop(dropReason);
    }
  }

  let resolvedSenderName = normalizeOptionalString(message.username);
  const resolveSenderName = async (): Promise<string> => {
    if (!resolvedSenderName) {
      const sender = message.user ? await resolveUserName(message.user) : undefined;
      resolvedSenderName = normalizeOptionalString(sender?.name) ?? senderId;
    }
    return resolvedSenderName;
  };
  const senderNameForAuth = ctx.allowNameMatching ? await resolveSenderName() : undefined;
  const allowTextCommands = shouldHandleTextCommands({
    cfg,
    surface: "slack",
  });
  const textForCommandDetection = stripSlackMentionsForCommandDetection(messageText);
  const hasControlCommandInMessage = hasControlCommand(textForCommandDetection, cfg);
  const hasAbortRequest = isAbortRequestText(textForCommandDetection);
  const commandIngressParams = {
    ctx,
    teamId,
    senderId,
    senderAuthentication: message.user ? opts.senderAuthentication : undefined,
    senderName: senderNameForAuth,
    channelType: resolvedChannelType ?? "channel",
    channelId: message.channel,
    ownerAllowFromLower: allowFromLower,
    channelUsers: channelConfig?.users,
    allowTextCommands,
    hasControlCommand: hasControlCommandInMessage,
  };
  const { senderAccess, commandAccess } = await resolveSlackCommandIngress(commandIngressParams);
  if (isRoomish && senderAccess.gate?.allowed === false) {
    return drop("unauthorized-sender");
  }
  if (
    isRoom &&
    isBotMessage &&
    !(await authorizeSlackBotRoomMessage({
      ctx,
      channelId: message.channel,
      senderId,
      senderName: senderNameForAuth,
      channelUsers: channelConfig?.users,
      allowFromLower,
      eventScope,
    }))
  ) {
    return drop("unauthorized-bot");
  }

  const commandAuthorized = commandAccess.authorized;
  if (isRoomish && commandAccess.shouldBlockControlCommand) {
    return drop("control-command-unauthorized");
  }

  const mentionedSubteamIds = collectSlackMentionIds(messageText, SLACK_SUBTEAM_MENTION_RE);
  const hasAnyMention = SLACK_ANY_MENTION_RE.test(messageText);
  const messageAssistantThreadContext = resolveSlackMessageAssistantThreadContext(message);
  const assistantContextLookupChannelId =
    messageAssistantThreadContext?.assistantChannelId ?? message.channel;
  const assistantContextLookupThreadTs =
    messageAssistantThreadContext?.threadTs ?? message.thread_ts ?? message.ts;
  const cachedAssistantThreadContext = isDirectMessage
    ? ctx.getSlackAssistantThreadContext(
        assistantContextLookupChannelId,
        assistantContextLookupThreadTs,
        eventScope,
      )
    : undefined;
  const restoredAssistantThreadContextPromise =
    isDirectMessage &&
    !cachedAssistantThreadContext &&
    !hasSlackAssistantThreadMetadata(messageAssistantThreadContext)
      ? restoreSlackAssistantThreadContextFromMetadata({
          ctx,
          message,
          eventScope,
        })
      : Promise.resolve(undefined);
  const subteamToken = slackClient.token?.trim();
  const subteamLookupClient =
    ctx.botUserId &&
    messageText.includes(SLACK_SUBTEAM_MENTION_MARKER) &&
    !explicitBotMention &&
    subteamToken
      ? createSlackLookupClient(subteamToken, {
          fetch: ctx.app.webClientOptions?.fetch,
          slackApiUrl: slackClient.slackApiUrl,
          teamId,
        })
      : undefined;
  const explicitlyMentionedBotSubteam =
    subteamLookupClient !== undefined &&
    (await isSlackSubteamMentionForBot({
      client: subteamLookupClient,
      cacheOwner: slackClient,
      text: messageText,
      botUserId: ctx.botUserId,
      teamId,
      signal: abortSignal,
      log: logVerbose,
    }));
  const explicitlyMentioned = explicitBotMention || explicitlyMentionedBotSubteam;
  const restoredAssistantThreadContext = await restoredAssistantThreadContextPromise;
  const primary = messageAssistantThreadContext;
  const fallback = cachedAssistantThreadContext ?? restoredAssistantThreadContext;
  const assistantThreadContext =
    primary && fallback
      ? {
          ...primary,
          channelId: primary.channelId ?? fallback.channelId,
          teamId: primary.teamId ?? fallback.teamId,
          enterpriseId:
            primary.enterpriseId !== undefined ? primary.enterpriseId : fallback.enterpriseId,
        }
      : (primary ?? fallback);
  if (assistantThreadContext && (primary || restoredAssistantThreadContext)) {
    ctx.saveSlackAssistantThreadContext(assistantThreadContext, eventScope);
  }
  const canUseManagedView = isDirectMessage && !eventScope && !assistantThreadContext;
  const hasAgentViewMessageSignal = canUseManagedView && isSlackAppContext(message.app_context);
  if (hasAgentViewMessageSignal) {
    await ctx.recordSlackAgentView();
  }
  const managedViewThreadTs = message.thread_ts;
  const isManagedViewRoot =
    canUseManagedView &&
    !message.parent_user_id &&
    managedViewThreadTs &&
    managedViewThreadTs === message.ts;
  if (isManagedViewRoot) {
    await ctx.recordSlackManagedViewThread(message.channel, managedViewThreadTs);
  }
  const isAgentViewMessage =
    canUseManagedView &&
    (hasAgentViewMessageSignal ||
      isManagedViewRoot ||
      (managedViewThreadTs &&
        (await ctx.isSlackManagedViewThread(message.channel, managedViewThreadTs))) ||
      (await ctx.isSlackAgentView()));
  const agentViewThreadTs = isAgentViewMessage ? (message.thread_ts ?? message.ts) : undefined;
  const seedTopLevelRoomThreadBySource =
    opts.wasMentioned === true ||
    explicitlyMentioned ||
    (isRoom && !(channelConfig?.requireMention ?? ctx.defaultRequireMention));
  const resolveMessageRouting = (seedTopLevelRoomThread: boolean) =>
    resolveSlackRoutingContext({
      ctx,
      account,
      message,
      chatType,
      channelConfig,
      seedTopLevelRoomThread,
      assistantThreadTs: assistantThreadContext?.threadTs,
      agentViewThreadTs,
      eventScope,
    });
  let routing = await resolveMessageRouting(seedTopLevelRoomThreadBySource);

  const routePeerId = qualifySlackRoutePeerId({
    id: isDirectMessage ? senderId : message.channel,
    kind: isDirectMessage ? "user" : "channel",
    eventScope,
  });
  const groupThreadPeerId = isDirectMessage ? routePeerId : message.channel;
  const groupThreadConfigured =
    !isGroupThreadRouteExclusive({
      sessionKey: routing.sessionKey,
      acpBinding: Boolean(routing.configuredBinding),
    }) &&
    resolveGroupThreadConfig({ cfg, channel: "slack", peerId: groupThreadPeerId })?.qualified ===
      true;
  let groupThread: ReturnType<typeof resolveGroupThreadMentionFacts>;
  let preflightAudioTranscript: string | undefined;
  const resolveWasMentioned = (mentionRegexes: RegExp[]) =>
    Boolean(groupThread?.mentionedAgentIds.length) ||
    (opts.wasMentioned ??
      (!isDirectMessage &&
        matchesMentionWithExplicit({
          text: messageText,
          mentionRegexes,
          explicit: {
            hasAnyMention,
            isExplicitlyMentioned: explicitlyMentioned,
            canResolveExplicit: Boolean(ctx.botUserId),
          },
          transcript: preflightAudioTranscript,
        })));
  const buildPolicyMentionRegexes = (agentId: string | undefined) =>
    resolveCachedMentionRegexes(ctx, agentId, {
      provider: "slack",
      conversationId: formatSlackTarget({
        teamId: eventScope?.teamId,
        kind: "channel",
        id: message.channel,
      }),
      providerPolicy: account.config.mentionPatterns,
    });
  let mentionRegexes = buildPolicyMentionRegexes(routing.route.agentId);
  let wasMentioned = resolveWasMentioned(mentionRegexes);
  const hasBoundSession = Boolean(
    routing.runtimeBoundSessionKey || routing.configuredBindingSessionKey,
  );
  const forcedReplyThreadTs =
    agentViewThreadTs ??
    (routing.isThreadReply ||
    (isDirectMessage && messageAssistantThreadContext) ||
    routing.replyToMode !== "off"
      ? assistantThreadContext?.threadTs
      : undefined);
  const useRoomHistory = isRoomish && ctx.historyLimit > 0;
  let threadStarterPromise: Promise<SlackThreadStarter | null> | undefined;
  const getThreadStarter = () => {
    threadStarterPromise ??=
      routing.isThreadReply && routing.threadTs
        ? resolveSlackThreadStarter({
            channelId: message.channel,
            threadTs: routing.threadTs,
            client: slackClient,
            workspaceScope: { accountId: account.accountId, teamId },
            refresh: useRoomHistory,
            signal: abortSignal,
          })
        : Promise.resolve(null);
    return threadStarterPromise;
  };
  const resolveMessageContent = (
    contentMessage: SlackMessageEvent,
    threadStarter: SlackThreadStarter | null,
    preloadedMedia?: ReadonlyMap<SlackFile, SlackMediaResult>,
  ) =>
    resolveSlackMessageContent({
      message: contentMessage,
      isThreadReply: routing.isThreadReply,
      threadStarter,
      isBotMessage,
      botToken: ctx.botToken,
      client: slackClient,
      mediaLimit: ctx.mediaLimit,
      resolveUserName,
      preloadedMedia,
    });
  let preloadedDirectMedia: ReadonlyMap<SlackFile, SlackMediaResult> | undefined;

  const {
    requireMention: shouldRequireMention,
    implicitMentionKinds,
    implicitMentions,
  } = await resolveSlackThreadMentionPolicy({
    ctx,
    account,
    message,
    conversation: { isRoom, isDirectMessage, channelConfig },
    thread: routing,
    wasMentioned,
    teamId: eventScope?.teamId,
    getThreadStarter,
  });
  abortSignal?.throwIfAborted();
  if (isRuntimePolicyCurrent?.() === false) {
    return drop("final-route-denied");
  }
  if (message["_ambiguousThreadReply"]) {
    return drop("ambiguous-thread", message.parent_user_id);
  }
  let canDetectMention =
    groupThreadConfigured || Boolean(ctx.botUserId) || mentionRegexes.length > 0;
  const mentionFacts = () => ({
    canDetectMention,
    wasMentioned,
    hasAnyMention,
    implicitMentionKinds,
  });
  const activation = { requireMention: shouldRequireMention, allowTextCommands, implicitMentions };
  const threadContextAllowFromLower = isDirectMessage
    ? allowFromLower
    : normalizeStringEntriesLower(channelConfig?.users);
  const contextVisibilityMode = resolveChannelContextVisibilityMode({
    cfg,
    channel: "slack",
    accountId: account.accountId,
  });
  const replyTargetScope = { teamId: eventScope?.teamId, explicitKind: true };
  const sourceChannelTarget = formatSlackTarget({
    ...replyTargetScope,
    kind: "channel",
    id: message.channel,
  });
  const replyRouteTarget = isDirectMessage
    ? formatSlackTarget({ ...replyTargetScope, kind: "user", id: senderId })
    : sourceChannelTarget;

  const canSeedMentionedRoomThread =
    !seedTopLevelRoomThreadBySource && isRoom && !routing.isThreadReply && !hasBoundSession;
  let seededMentionRouting: typeof routing | undefined;
  const getSeededMentionRouting = async () => {
    seededMentionRouting ??= await resolveMessageRouting(true);
    return seededMentionRouting;
  };

  const resolveMentionDecision = () =>
    resolveInboundMentionDecision({
      facts: mentionFacts(),
      policy: {
        ...activation,
        isGroup: isRoom,
        hasControlCommand: hasControlCommandInMessage,
        commandAuthorized,
      },
    });

  let preflightAudioMedia: SlackMediaResult | undefined;
  const preflightAudioFile = findSlackPreflightAudioFile(message, {
    allowCaptioned: groupThreadConfigured,
  });
  if (
    preflightAudioFile &&
    !isBotMessage &&
    cfg.tools?.media?.audio?.enabled !== false &&
    (groupThreadConfigured || (mentionRegexes.length > 0 && resolveMentionDecision().shouldSkip))
  ) {
    const preflightRouting = canSeedMentionedRoomThread ? await getSeededMentionRouting() : routing;
    const preflightContent = await resolveMessageContent(
      { ...message, files: [preflightAudioFile], attachments: undefined, blocks: undefined },
      await getThreadStarter(),
    );
    const preflightMedia = preflightContent?.effectiveDirectMedia;
    const downloadedAudioMedia = preflightMedia?.[0];
    if (downloadedAudioMedia) {
      preloadedDirectMedia = new Map([[preflightAudioFile, downloadedAudioMedia]]);
    }
    const preflightResult = preflightMedia
      ? await resolveSlackPreflightAudioTranscript({
          media: preflightMedia,
          cfg,
          chatType,
          accountId: account.accountId,
          originatingTo: sourceChannelTarget,
          sessionKey: preflightRouting.sessionKey,
          messageThreadId: preflightRouting.threadContext.messageThreadId,
        })
      : null;
    if (preflightResult) {
      preflightAudioTranscript = preflightResult.transcript;
      preflightAudioMedia = preflightMedia?.[preflightResult.mediaIndex];
    }
    if (!preflightAudioTranscript) {
      await discardSlackPreflightMedia(preflightMedia);
      preloadedDirectMedia = undefined;
    }
  }

  groupThread = resolveGroupThreadMentionFacts({
    cfg,
    channel: "slack",
    peerId: groupThreadPeerId,
    text: [messageText, preflightAudioTranscript].filter(Boolean).join("\n"),
    sessionKey: routing.sessionKey,
    acpBinding: Boolean(routing.configuredBinding),
  });
  wasMentioned = resolveWasMentioned(mentionRegexes);

  if (canSeedMentionedRoomThread && wasMentioned) {
    routing = await getSeededMentionRouting();
    if (
      isGroupThreadRouteExclusive({
        sessionKey: routing.sessionKey,
        acpBinding: Boolean(routing.configuredBinding),
      })
    ) {
      groupThread = undefined;
    }
    mentionRegexes = buildPolicyMentionRegexes(routing.route.agentId);
    wasMentioned = resolveWasMentioned(mentionRegexes);
    canDetectMention = Boolean(groupThread) || Boolean(ctx.botUserId) || mentionRegexes.length > 0;
  }
  if (preflightAudioTranscript && !wasMentioned) {
    await discardSlackPreflightMedia(
      preloadedDirectMedia ? [...preloadedDirectMedia.values()] : undefined,
    );
    preloadedDirectMedia = undefined;
    preflightAudioTranscript = undefined;
    preflightAudioMedia = undefined;
  }
  const {
    route,
    runtimeBinding,
    configuredBinding,
    threadContext,
    threadTs,
    isThreadReply,
    threadKeys,
    sessionKey,
  } = routing;
  const replyToMode = forcedReplyThreadTs ? "off" : routing.replyToMode;
  const directThreadRoutedToDmSession =
    !assistantThreadContext &&
    !agentViewThreadTs &&
    isDirectMessage &&
    isThreadReply &&
    threadTs &&
    runtimeBinding?.conversation.conversationId !== threadTs;

  const { effectiveWasMentioned, shouldBypassMention, matchedImplicitMentionKinds, shouldSkip } =
    resolveMentionDecision();
  const mentionSource: NonNullable<FinalizedMsgContext["MentionSource"]> = explicitBotMention
    ? "explicit_bot"
    : explicitlyMentionedBotSubteam
      ? "subteam"
      : shouldBypassMention
        ? "command_bypass"
        : wasMentioned
          ? "mention_pattern"
          : matchedImplicitMentionKinds.length > 0
            ? "implicit_thread"
            : "none";

  if (isBotMessage && allowBotsSetting === "mentions" && isRoomish && !effectiveWasMentioned) {
    return drop("bot-missing-mention");
  }

  if (shouldRequireMention && !canDetectMention && !effectiveWasMentioned) {
    return drop("mention-detection-unavailable");
  }

  if (channelConfig?.ignoreOtherMentions && ctx.botUserId && hasAnyMention && !wasMentioned) {
    return drop("other-mention");
  }

  if (shouldSkip) {
    return drop("missing-mention");
  }

  if (configuredBinding) {
    const ensured = await ensureConfiguredBindingRouteReady({
      cfg,
      bindingResolution: configuredBinding,
    });
    if (!ensured.ok) {
      if (shouldLogVerbose()) {
        logVerbose(
          `slack: configured ACP binding unavailable for ${configuredBinding.record.conversation.conversationId}: ${ensured.error}`,
        );
      }
      return drop("configured-binding-unavailable");
    }
  }

  const inboundEventKind = classifyChannelInboundEvent({
    conversation: { kind: chatType },
    unmentionedGroupPolicy: resolveUnmentionedGroupInboundPolicy({
      cfg,
      agentId: route.agentId,
    }),
    wasMentioned: effectiveWasMentioned,
    hasControlCommand: hasControlCommandInMessage,
    hasAbortRequest,
  });
  const threadStarter = await getThreadStarter();
  const resolvedMessageContent = await resolveMessageContent(
    message,
    threadStarter,
    preloadedDirectMedia,
  );
  abortSignal?.throwIfAborted();
  if (isRuntimePolicyCurrent?.() === false) {
    return drop("final-route-denied");
  }
  if (!resolvedMessageContent) {
    return drop("empty-content");
  }
  const { rawBody, effectiveDirectMedia, commandSourceText, commandSource, mentionStripPatterns } =
    resolvedMessageContent;
  const bodyForAgent = preflightAudioTranscript
    ? formatSlackAudioTranscriptForAgent({
        transcript: preflightAudioTranscript,
        rawBody,
      })
    : rawBody;
  const ackReactionValue =
    resolveAckReaction(cfg, route.agentId, {
      channel: "slack",
      accountId: account.accountId,
    }) ?? "";
  const sourceRepliesAreToolOnly =
    resolveChannelMessageSourceReplyDeliveryMode({
      cfg,
      ctx: { ChatType: chatType, InboundEventKind: inboundEventKind },
    }) === "message_tool_only";
  const isRoomEvent = inboundEventKind === "room_event";
  const ackReactionMessageTs = message.ts;
  let ackReactionPromise: Promise<boolean> | null = null;
  if (
    ackReactionMessageTs &&
    ackReactionValue &&
    (!sourceRepliesAreToolOnly || effectiveWasMentioned || isRoomEvent) &&
    shouldAckReactionGate({
      scope: cfg.messages?.ackReactionScope,
      inboundEventKind,
      isDirect: isDirectMessage,
      isGroup: isRoomish,
      isMentionableGroup: isRoom,
      canDetectMention,
      effectiveWasMentioned,
      shouldBypassMention,
    })
  ) {
    ackReactionPromise =
      !isRoomEvent && cfg.messages?.statusReactions?.enabled === true
        ? Promise.resolve(true)
        : reactSlackMessage(message.channel, ackReactionMessageTs, ackReactionValue, {
            token: ctx.botToken,
            client: slackClient,
          }).then(
            () => true,
            (err: unknown) => {
              logVerbose(
                `slack react failed for channel ${message.channel}: ${formatSlackError(err)}`,
              );
              return false;
            },
          );
  }

  const roomLabel = `#${channelName || message.channel}`;
  const workspaceId = eventScope?.teamId || ctx.teamId;
  const groupSessionSubject = isRoomish
    ? resolveSlackGroupSessionSubject({
        channelId: message.channel,
        channelName,
        workspaceId,
        installationIdentity: ctx.installationIdentity,
      })
    : undefined;
  const senderName = await resolveSenderName();
  const conversationAvatar = isDirectMessage
    ? ctx.resolveUserAvatar(senderId, eventScope)
    : undefined;
  const inboundLabel = isDirectMessage
    ? `Slack DM from ${senderName}`
    : `Slack message in ${roomLabel} from ${senderName}`;
  const slackFrom = isDirectMessage ? `slack:${senderId}` : `slack:${chatType}:${message.channel}`;

  enqueueRoutedSystemEvent(
    inboundLabel,
    { ...route, sessionKey },
    {
      contextKey: `slack:message:${message.channel}:${message.ts ?? "unknown"}`,
    },
  );

  const envelopeFrom =
    resolveConversationLabel({
      ChatType: chatType,
      SenderName: senderName,
      GroupSubject: isRoomish ? roomLabel : undefined,
      From: slackFrom,
    }) ?? (isDirectMessage ? senderName : roomLabel);
  const threadInfo =
    isThreadReply && threadTs
      ? ` thread_ts: ${threadTs}${message.parent_user_id ? ` parent_user_id: ${message.parent_user_id}` : ""}`
      : "";
  const textWithId = `${bodyForAgent}\n[slack message id: ${message.ts} channel: ${message.channel}${threadInfo}]`;
  const storePath = resolveStorePath(cfg.session?.store, {
    agentId: route.agentId,
  });
  const envelopeOptions = resolveEnvelopeFormatOptions(cfg);
  const effectiveMessageThreadId =
    assistantThreadContext?.threadTs ?? agentViewThreadTs ?? threadContext.messageThreadId;
  const boundMessageThreadId = directThreadRoutedToDmSession ? undefined : effectiveMessageThreadId;
  const messageIngress = await resolveSlackCommandIngress({
    ...commandIngressParams,
    threadId: boundMessageThreadId,
    mentionFacts: mentionFacts(),
    activation,
    contextBinding: {
      agentId: route.agentId,
      sessionKey,
      nativeChannelId: message.channel,
      messageId: threadContext.messageTs,
      inboundEventKind,
    },
  });
  if (messageIngress.ingress.admission !== "dispatch") {
    return drop("final-route-denied");
  }
  const sessionEntry = await getSessionEntryAsync({
    storePath,
    sessionKey,
  });
  const previousTimestamp = sessionEntry?.updatedAt;
  const excludedMessageIds = new Set(opts.sourceMessageIds);
  if (message.ts) {
    excludedMessageIds.add(message.ts);
  }
  const assertHistoryCurrent = () => {
    abortSignal?.throwIfAborted();
    if (isRuntimePolicyCurrent?.() === false) {
      throw new Error("Slack history policy changed during recovery");
    }
  };
  const dmHistoryLimit = isDirectMessage
    ? resolveSlackDmHistoryLimit({
        account,
        userId: senderId,
        defaultLimit: ctx.dmHistoryLimit,
      })
    : 0;
  const timestamp = resolveSlackTimestampMs(message.ts);
  const body = formatInboundEnvelope({
    channel: "Slack",
    from: envelopeFrom,
    timestamp,
    body: textWithId,
    chatType,
    sender: { name: senderName, id: senderId },
    previousTimestamp,
    envelope: envelopeOptions,
  });

  let combinedBody = body;
  const readDmHistory = async (
    retainedContext?: Awaited<ReturnType<typeof resolveSlackDmHistoryContext>>,
    assertCurrent?: () => void,
  ) =>
    !assistantThreadContext &&
    !agentViewThreadTs &&
    !isThreadReply &&
    dmHistoryLimit > 0 &&
    !previousTimestamp
      ? await resolveSlackDmHistoryContext({
          ctx,
          channelId: message.channel,
          currentMessageTs: [...excludedMessageIds].toSorted((a, b) => Number(a) - Number(b))[0],
          limit: dmHistoryLimit,
          envelopeOptions,
          eventScope,
          retainedContext,
          assertCurrent,
        })
      : { body: undefined, inboundHistory: undefined };
  let dmHistoryContext = await readDmHistory();
  if (dmHistoryContext.body) {
    combinedBody = `${dmHistoryContext.body}\n\n${combinedBody}`;
  }

  const { channelMetadata, groupSystemPrompt } = resolveSlackRoomContextHints({
    isRoomish,
    channelInfo,
    channelConfig,
  });

  const readThreadContext = (
    starter: SlackThreadStarter | null,
    prepared?: Awaited<ReturnType<typeof resolveSlackThreadContextData>>,
    assertCurrent = assertHistoryCurrent,
  ) =>
    resolveSlackThreadContextData({
      ctx,
      agentId: route.agentId,
      account,
      message,
      isGroupDm,
      isThreadReply,
      threadTs,
      threadStarter: starter,
      sessionContext: prepared?.sessionContext,
      retainedHistory: prepared?.retainedHistory,
      starterMediaContext: prepared?.starterMediaContext,
      roomLabel,
      storePath,
      sessionKey,
      forceInitialHistory: Boolean(directThreadRoutedToDmSession),
      allowFromLower: threadContextAllowFromLower,
      allowNameMatching: ctx.allowNameMatching,
      contextVisibilityMode,
      envelopeOptions,
      effectiveDirectMedia: prepared ? (effectiveDirectMedia ?? []) : effectiveDirectMedia,
      eventScope,
      historyLimit: isRoomish ? ctx.historyLimit : undefined,
      excludedMessageIds,
      assertHistoryCurrent: assertCurrent,
      abortSignal,
    });
  const threadContextData = await readThreadContext(threadStarter);
  const {
    threadLabel,
    threadStarterMedia,
    threadStarterBody,
    threadHistoryBody,
    threadHistoryBodyForReusedSession,
    shouldSeedInitialThreadContext,
  } = threadContextData;
  const threadScopedHistory = isThreadReply && ctx.threadHistoryScope === "thread";
  const readRoomHistory = async (
    retainedHistory?: readonly HistoryEntry[],
    assertCurrent = assertHistoryCurrent,
  ): Promise<HistoryEntry[]> => {
    if (
      useRoomHistory &&
      (!threadScopedHistory || !shouldSeedInitialThreadContext) &&
      sessionEntry?.updatedAt !== 0
    ) {
      return await resolveSlackRoomHistory({
        retainedHistory,
        ctx,
        message,
        threadTs: threadScopedHistory ? threadTs : undefined,
        oldest: sessionEntry?.sessionStartedAt
          ? (sessionEntry.sessionStartedAt / 1_000).toFixed(6)
          : undefined,
        excludedMessageIds,
        allowFromLower: threadContextAllowFromLower,
        contextVisibilityMode,
        eventScope,
        assertCurrent,
        abortSignal,
      });
    }

    return [];
  };
  let roomHistory = await readRoomHistory();

  const effectiveMedia =
    effectiveDirectMedia ?? threadStarterMedia ?? threadContextData.threadHistoryMedia;
  const inboundMedia = await toInboundMediaFactsWithMetadata(effectiveMedia, {
    transcribed: (entry) =>
      effectiveMedia === effectiveDirectMedia && entry === preflightAudioMedia,
  });
  abortSignal?.throwIfAborted();
  if (isRuntimePolicyCurrent?.() === false) {
    return drop("final-route-denied");
  }
  combinedBody = buildHistoryContextFromEntries({
    entries: roomHistory,
    currentMessage: combinedBody,
    historyKind: "recent",
    excludeLast: false,
    formatEntry: (entry) =>
      formatInboundEnvelope({
        channel: "Slack",
        from: roomLabel,
        timestamp: entry.timestamp,
        body: `${entry.body} [id:${entry.messageId} channel:${message.channel}]`,
        chatType: "channel",
        senderLabel: entry.sender,
        envelope: envelopeOptions,
      }),
  });
  const inboundHistory = useRoomHistory
    ? buildInboundHistoryFromEntries({
        entries: roomHistory,
        limit: ctx.historyLimit,
      })
    : dmHistoryContext.inboundHistory;
  const executableText = stripSlackMentionsForCommandDetection(
    projectChannelCommandText(commandSource),
  );
  const commandBody = executableText.startsWith("/")
    ? normalizeCommandBody(executableText, { preserveArguments: true })
    : executableText;
  const supplementalThreadHistoryBody =
    directThreadRoutedToDmSession && !threadHistoryBody ? threadStarterBody : threadHistoryBody;
  const agentContextEntities = isAgentViewMessage
    ? normalizeSlackAppContextEntities(message.app_context)
    : [];

  const ctxPayload = ctx.buildContext({
    channelIngress: messageIngress,
    channel: "slack",
    accountId: route.accountId,
    messageId: threadContext.messageTs,
    timestamp,
    from: slackFrom,
    sender: {
      id: senderId,
      name: senderName,
      displayLabel: senderName,
      isBot: isBotMessage || undefined,
    },
    conversation: {
      kind: chatType,
      id: message.channel,
      routePeer: {
        kind: chatType,
        id: routePeerId,
      },
      label: envelopeFrom,
      spaceId: workspaceId || undefined,
      threadId: boundMessageThreadId,
      nativeChannelId: message.channel,
      avatar: conversationAvatar,
    },
    route: {
      ...route,
      routeSessionKey: route.sessionKey,
      dispatchSessionKey: sessionKey,
      parentSessionKey: threadKeys.parentSessionKey,
    },
    reply: {
      to: replyRouteTarget,
      deliveryTarget: isDirectMessage ? sourceChannelTarget : undefined,
      replyToId: threadContext.replyToId,
      messageThreadId: boundMessageThreadId,
      nativeChannelId: message.channel,
    },
    message: {
      inboundEventKind,
      body: combinedBody,
      bodyForAgent,
      rawBody,
      commandBody,
      inboundHistory,
    },
    sessionTranscript: {
      historyLimit: isRoomish ? ctx.historyLimit : dmHistoryLimit,
      historyKind: isRoomish ? "recent" : "pending",
    },
    access: {
      mentions: {
        canDetectMention: isRoomish,
        wasMentioned: effectiveWasMentioned,
        hasAnyMention: explicitlyMentioned || mentionedSubteamIds.length > 0,
        implicitMentionKinds: matchedImplicitMentionKinds,
        requireMention: shouldRequireMention,
        effectiveWasMentioned,
      },
      commands: {
        authorized: commandAuthorized,
      },
    },
    media: inboundMedia,
    supplemental: {
      thread: {
        starterBody:
          !directThreadRoutedToDmSession && (isRoomish || shouldSeedInitialThreadContext)
            ? threadStarterBody
            : undefined,
        historyBody: supplementalThreadHistoryBody,
        label: directThreadRoutedToDmSession ? undefined : threadLabel,
      },
      groupSystemPrompt,
    },
    channelContext: {
      chat: {
        commandSourceText,
        commandSource,
        commandInvocationText: textForCommandDetection.trim(),
        mentionStripPatterns,
      },
    },
    extra: {
      ...(threadHistoryBodyForReusedSession === undefined
        ? {}
        : {
            ThreadHistoryBodyForReusedSession: {
              sessionKey,
              body: threadHistoryBodyForReusedSession,
            },
          }),
      GroupThread: groupThread,
      GroupSubject: groupSessionSubject,
      ChannelPromptContext: channelMetadata ? [channelMetadata] : undefined,
      ChannelStructuredContext:
        agentContextEntities.length > 0
          ? [
              {
                label: "Slack active context",
                source: "slack",
                type: "active_view",
                payload: { entities: agentContextEntities },
              },
            ]
          : undefined,
      TransportThreadId: directThreadRoutedToDmSession ? threadContext.messageThreadId : undefined,
      ReplyThreading: isThreadReply ? { implicitCurrentMessage: "deny" } : undefined,
      SlackAssistantThread: assistantThreadContext ? true : undefined,
      SlackAgentThread: agentViewThreadTs ? true : undefined,
      SlackAssistantThreadContextChannelId: assistantThreadContext?.channelId,
      SlackAssistantThreadContextTeamId: assistantThreadContext?.teamId,
      SlackAssistantThreadContextEnterpriseId: assistantThreadContext?.enterpriseId ?? undefined,
      Transcript: preflightAudioTranscript,
      IsFirstThreadTurn:
        isThreadReply &&
        threadTs &&
        !directThreadRoutedToDmSession &&
        shouldSeedInitialThreadContext
          ? true
          : undefined,
      ...(isRoomish
        ? {
            WasMentioned: effectiveWasMentioned,
            ExplicitlyMentionedBot: explicitlyMentioned,
            MentionedUserIds: mentionedUserIds.length > 0 ? mentionedUserIds : undefined,
            MentionedSubteamIds: mentionedSubteamIds.length > 0 ? mentionedSubteamIds : undefined,
            ImplicitMentionKinds:
              matchedImplicitMentionKinds.length > 0 ? [...matchedImplicitMentionKinds] : undefined,
            MentionSource: mentionSource,
          }
        : {}),
    },
  }) satisfies FinalizedMsgContext;
  ctxPayload.ReplyToMode = replyToMode;

  const pinnedMainDmOwner = isDirectMessage
    ? resolvePinnedMainDmOwnerFromAllowlist({
        dmScope: cfg.session?.dmScope,
        allowFrom: resolveSlackUserAllowListForTeam({ allowList: ctx.allowFrom, teamId }),
        normalizeEntry: normalizeSlackAllowOwnerEntry,
      })
    : null;

  const replyTarget = `channel:${message.channel}`;

  if (preflightAudioTranscript) {
    await sendSlackPreflightAudioTranscriptEcho({
      transcript: preflightAudioTranscript,
      cfg,
      accountId: account.accountId,
      originatingTo: sourceChannelTarget,
      messageThreadId: threadContext.messageThreadId,
    });
  }

  const updateLastRouteSessionKey = resolveInboundLastRouteSessionKey({ route, sessionKey });
  slackInboundLog.info(
    `Slack inbound admitted: source=${opts.source} channel=${message.channel} ts=${message.ts} chat=${chatType} mention=${mentionSource}`,
  );

  return {
    ctx,
    account,
    message,
    ...(opts.relayIdentity ? { relayIdentity: opts.relayIdentity } : {}),
    eventScope,
    route,
    channelConfig,
    replyTarget,
    ctxPayload,
    readSupplementalContext: async ({ assertCurrent }) => {
      const assertDeferredHistoryCurrent = () => {
        abortSignal?.throwIfAborted();
        assertCurrent();
        if (ctx.installationIdentity !== installationIdentity) {
          throw new Error("Slack installation changed during history recovery");
        }
      };
      assertDeferredHistoryCurrent();
      const currentThread = await readThreadContext(
        threadContextData.shouldRefreshThreadStarter && threadTs
          ? await resolveSlackThreadStarter({
              channelId: message.channel,
              threadTs,
              client: slackClient,
              workspaceScope: { accountId: account.accountId, teamId },
              refresh: true,
              required: true,
              signal: abortSignal,
            })
          : threadStarter,
        threadContextData,
        assertDeferredHistoryCurrent,
      );
      const currentHistory = await readRoomHistory(roomHistory, assertDeferredHistoryCurrent);
      const currentDm = await readDmHistory(dmHistoryContext, assertDeferredHistoryCurrent);
      assertDeferredHistoryCurrent();
      threadContextData.retainedHistory = currentThread.retainedHistory;
      roomHistory = currentHistory;
      dmHistoryContext = currentDm;
      return {
        InboundHistory: useRoomHistory
          ? buildInboundHistoryFromEntries({ entries: currentHistory, limit: ctx.historyLimit })
          : currentDm.inboundHistory,
        ThreadLabel: directThreadRoutedToDmSession ? undefined : currentThread.threadLabel,
        ThreadStarterBody:
          !directThreadRoutedToDmSession && (isRoomish || shouldSeedInitialThreadContext)
            ? currentThread.threadStarterBody
            : undefined,
        ThreadHistoryBody:
          directThreadRoutedToDmSession && !currentThread.threadHistoryBody
            ? currentThread.threadStarterBody
            : currentThread.threadHistoryBody,
        ThreadHistoryBodyForReusedSession:
          currentThread.threadHistoryBodyForReusedSession === undefined
            ? undefined
            : { sessionKey, body: currentThread.threadHistoryBodyForReusedSession },
      };
    },
    sessionDisplayName: sessionEntry?.displayName,
    turn: {
      record: {
        updateLastRoute:
          isDirectMessage || eventScope
            ? {
                sessionKey: updateLastRouteSessionKey,
                channel: "slack",
                to: replyRouteTarget,
                accountId: route.accountId,
                threadId: effectiveMessageThreadId,
                mainDmOwnerPin:
                  pinnedMainDmOwner && updateLastRouteSessionKey === route.mainSessionKey
                    ? {
                        ownerRecipient: pinnedMainDmOwner,
                        senderRecipient: normalizeLowercaseStringOrEmpty(senderId),
                        onSkip: ({ ownerRecipient, senderRecipient }) => {
                          logVerbose(
                            `slack: skip main-session last route for ${senderRecipient} (pinned owner ${ownerRecipient})`,
                          );
                        },
                      }
                    : undefined,
              }
            : undefined,
        onRecordError: (err: unknown) => {
          ctx.logger.warn(
            {
              error: formatErrorMessage(err),
              storePath,
              sessionKey,
            },
            "failed updating session meta",
          );
        },
      },
    },
    replyToMode,
    ...(forcedReplyThreadTs ? { forcedReplyThreadTs } : {}),
    ...(assistantThreadContext
      ? { slackMessageMetadata: buildSlackAssistantThreadMetadata(assistantThreadContext) }
      : {}),
    isDirectMessage,
    isRoomish,
    ackReactionMessageTs,
    ackReactionValue,
    ackReactionPromise,
  };
}
