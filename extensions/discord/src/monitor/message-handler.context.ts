import {
  createCommandTurnContext,
  formatInboundEnvelope,
  formatInboundMediaUnavailableText,
  resolveEnvelopeFormatOptions,
  toHistoryMediaEntries,
  toInboundMediaFactsWithMetadata,
} from "openclaw/plugin-sdk/channel-inbound";
import { resolveChannelContextVisibilityMode } from "openclaw/plugin-sdk/context-visibility-runtime";
import { resolvePinnedMainDmOwnerFromAllowlist } from "openclaw/plugin-sdk/conversation-runtime";
import { isDangerousNameMatchingEnabled } from "openclaw/plugin-sdk/dangerous-name-runtime";
import { formatAudioTranscriptForAgent } from "openclaw/plugin-sdk/media-understanding-runtime";
import { parseDateStringTimestampMs } from "openclaw/plugin-sdk/number-runtime";
import {
  buildHistoryContextFromEntries,
  buildInboundHistoryFromEntries,
  createChannelHistoryWindow,
  normalizeHistoryMediaEntries,
} from "openclaw/plugin-sdk/reply-history";
import { resolveBatchedReplyThreadingPolicy } from "openclaw/plugin-sdk/reply-reference";
import { buildAgentSessionKey, resolveThreadSessionKeys } from "openclaw/plugin-sdk/routing";
import { danger, logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { evaluateSupplementalContextVisibility } from "openclaw/plugin-sdk/security-runtime";
import {
  getSessionEntryAsync,
  readSessionUpdatedAtAsync,
  resolveStorePath,
} from "openclaw/plugin-sdk/session-store-runtime";
import { resolveDiscordConversationIdentity } from "../conversation-identity.js";
import { resolveDiscordGroupToolPolicy } from "../group-policy.js";
import { ChannelType } from "../internal/discord.js";
import { normalizeDiscordAllowList, normalizeDiscordSlug } from "./allow-list.js";
import type { DiscordHistoryEditWindow } from "./history-edits.js";
import {
  buildDiscordInboundAccessContext,
  createDiscordSupplementalContextAccessChecker,
} from "./inbound-context.js";
import { resolveDiscordReferencedReplyMessageId } from "./message-forwarded.js";
import {
  createDiscordHistorySenderProvenance,
  filterDiscordHistoryEntriesForContext,
  resolveDiscordHistoryMediaIds,
  type DiscordHistoryEntry,
} from "./message-handler.history.js";
import type { DiscordMessagePreflightContext } from "./message-handler.preflight.types.js";
import { recoverDiscordChannelHistory } from "./message-handler.recent-history.js";
import { removeDiscordReplayHistoryEntry } from "./message-handler.retry.js";
import { resolveReferencedReplyMediaList } from "./message-media.js";
import type { DiscordMediaInfo } from "./message-media.js";
import { formatDiscordMessageHistoryText, resolveDiscordMessageText } from "./message-text.js";
import { buildDirectLabel, buildGuildLabel, resolveReplyContext } from "./reply-context.js";
import { buildDiscordRoutePeer } from "./route-resolution.js";
import { resolveDiscordAutoThreadReplyPlan, resolveDiscordThreadStarter } from "./threading.js";
import {
  DISCORD_ATTACHMENT_IDLE_TIMEOUT_MS,
  DISCORD_ATTACHMENT_TOTAL_TIMEOUT_MS,
} from "./timeouts.js";

function normalizeDiscordDmOwnerEntry(entry: string): string | undefined {
  const normalized = normalizeDiscordAllowList([entry], ["discord:", "user:", "pk:"]);
  const candidate = normalized?.ids.values().next().value;
  return typeof candidate === "string" && /^\d+$/.test(candidate) ? candidate : undefined;
}

export async function buildDiscordMessageProcessContext(params: {
  ctx: DiscordMessagePreflightContext;
  text: string;
  mediaList: DiscordMediaInfo[];
  historyEdits?: DiscordHistoryEditWindow;
}) {
  const { ctx, text, mediaList } = params;
  const {
    cfg,
    discordConfig,
    accountId,
    runtime,
    botUserId,
    mediaMaxBytes,
    discordRestFetch,
    abortSignal,
    guildHistories,
    historyLimit,
    replyToMode,
    message,
    author,
    sender,
    canonicalMessageId,
    data,
    client,
    channelInfo,
    channelName,
    messageChannelId,
    isGuildMessage,
    isDirectMessage,
    isGroupDm,
    baseText,
    commandSource,
    commandBody,
    preflightAudioTranscript,
    threadChannel,
    threadParentId,
    threadParentName,
    threadParentType,
    threadName,
    displayChannelSlug,
    guildInfo,
    guildSlug,
    memberRoleIds,
    channelConfig,
    baseSessionKey,
    boundSessionKey,
    route,
    commandAuthorized,
    hasControlCommand,
    resolveChannelIngress,
  } = ctx;
  if (abortSignal?.aborted || ctx.isPolicyCurrent?.() === false) {
    return null;
  }

  const fromLabel = isDirectMessage
    ? buildDirectLabel(author)
    : buildGuildLabel({
        guild: data.guild ?? undefined,
        channelName: channelName ?? messageChannelId,
        channelId: messageChannelId,
      });
  const senderLabel = sender.label;
  const isForumParent =
    threadParentType === ChannelType.GuildForum || threadParentType === ChannelType.GuildMedia;
  const forumParentSlug =
    isForumParent && threadParentName ? normalizeDiscordSlug(threadParentName) : "";
  const threadChannelId = threadChannel?.id;
  const threadParentInheritanceEnabled = discordConfig?.thread?.inheritParent ?? false;
  const isForumStarter =
    Boolean(threadChannelId && isForumParent && forumParentSlug) && message.id === threadChannelId;
  const forumContextLine = isForumStarter ? `[Forum parent: #${forumParentSlug}]` : null;
  const groupChannel = isGuildMessage && displayChannelSlug ? `#${displayChannelSlug}` : undefined;
  const senderName = sender.isPluralKit
    ? (sender.name ?? author.username)
    : (data.member?.nickname ?? author.globalName ?? author.username);
  const senderUsername = sender.isPluralKit
    ? (sender.tag ?? sender.name ?? author.username)
    : author.username;
  const { groupSystemPrompt, ownerAllowFrom, channelStructuredContext, toolPolicy } =
    buildDiscordInboundAccessContext({
      cfg,
      accountId,
      parentId: threadParentId,
      channelConfig,
      guildInfo,
      sender: { id: sender.id, name: sender.name, tag: sender.tag },
      senderName,
      senderUsername,
      allowNameMatching: isDangerousNameMatchingEnabled(discordConfig),
      isGuild: isGuildMessage,
      channelTopic: channelInfo?.topic,
    });
  const pinnedMainDmOwner = isDirectMessage
    ? resolvePinnedMainDmOwnerFromAllowlist({
        dmScope: cfg.session?.dmScope,
        allowFrom: channelConfig?.users ?? guildInfo?.users,
        normalizeEntry: normalizeDiscordDmOwnerEntry,
      })
    : null;
  const contextVisibilityMode = resolveChannelContextVisibilityMode({
    cfg,
    channel: "discord",
    accountId,
  });
  const allowNameMatching = isDangerousNameMatchingEnabled(discordConfig);
  const isSupplementalContextSenderAllowed = createDiscordSupplementalContextAccessChecker({
    channelConfig,
    guildInfo,
    allowNameMatching,
    isGuild: isGuildMessage,
  });
  const storePath = resolveStorePath(cfg.session?.store, {
    agentId: route.agentId,
  });
  const envelopeOptions = resolveEnvelopeFormatOptions(cfg);
  const routeSession = await getSessionEntryAsync({
    agentId: route.agentId,
    storePath,
    sessionKey: route.sessionKey,
    readConsistency: "latest",
  });
  const previousTimestamp = routeSession?.updatedAt;
  const shouldIncludeChannelHistory =
    !isDirectMessage &&
    (ctx.inboundEventKind === "room_event" ||
      !(isGuildMessage && channelConfig?.autoThread && !threadChannel));
  const recoversHistory = shouldIncludeChannelHistory && isGuildMessage && historyLimit > 0;
  const historySessionScope = {
    agentId: route.agentId,
    storePath,
    sessionKey: boundSessionKey ?? route.sessionKey,
    readConsistency: "latest" as const,
  };
  const historySession = recoversHistory
    ? historySessionScope.sessionKey === route.sessionKey
      ? routeSession
      : await getSessionEntryAsync(historySessionScope)
    : undefined;
  const isHistoryCurrent = () => !abortSignal?.aborted && ctx.isPolicyCurrent?.() !== false;
  const channelHistory = createChannelHistoryWindow({ historyMap: guildHistories });
  let visibleChannelHistory: DiscordHistoryEntry[] | undefined;
  let capturedHistory: ReturnType<typeof channelHistory.capture> = [];
  const unavailableMediaCount = mediaList.filter((media) => !media.path).length;
  const appendMediaUnavailableNotice = (body: string | undefined) =>
    unavailableMediaCount > 0
      ? formatInboundMediaUnavailableText({
          body,
          notice: `[discord ${unavailableMediaCount > 1 ? `${unavailableMediaCount} attachments` : "attachment"} unavailable]`,
        })
      : body;
  const bodyWithMediaNotice = appendMediaUnavailableNotice(text) ?? text;
  const agentFacingBody =
    preflightAudioTranscript !== undefined
      ? formatAudioTranscriptForAgent(preflightAudioTranscript)
      : text;
  let combinedBody = formatInboundEnvelope({
    channel: "Discord",
    from: fromLabel,
    timestamp: parseDateStringTimestampMs(message.timestamp),
    body: bodyWithMediaNotice,
    chatType: isDirectMessage ? "direct" : "channel",
    senderLabel,
    previousTimestamp,
    envelope: envelopeOptions,
  });
  if (shouldIncludeChannelHistory) {
    removeDiscordReplayHistoryEntry(guildHistories, messageChannelId, message.id);
    if (historyLimit > 0) {
      if (isGuildMessage) {
        const recoveredHistory =
          historySession?.updatedAt === 0
            ? { entries: [], capturedEntries: [] }
            : await recoverDiscordChannelHistory({
                ctx,
                sessionStartedAt: historySession?.sessionStartedAt,
                isCurrent: isHistoryCurrent,
                mode: contextVisibilityMode,
                isSenderAllowed: isSupplementalContextSenderAllowed,
                historyEdits: params.historyEdits,
              });
        visibleChannelHistory = recoveredHistory.entries;
        capturedHistory = recoveredHistory.capturedEntries;
      } else {
        visibleChannelHistory = filterDiscordHistoryEntriesForContext({
          entries: guildHistories.get(messageChannelId) ?? [],
          mode: contextVisibilityMode,
          isSenderAllowed: isSupplementalContextSenderAllowed,
        }).slice(-historyLimit);
        const selectedHistory = new Set(visibleChannelHistory);
        capturedHistory = channelHistory
          .capture({ historyKey: messageChannelId, limit: historyLimit })
          .filter((recording) => selectedHistory.has(recording.entry));
      }
      if (!isHistoryCurrent()) {
        return null;
      }
      combinedBody = buildHistoryContextFromEntries({
        entries: visibleChannelHistory,
        currentMessage: combinedBody,
        historyKind: isGuildMessage ? "recent" : "pending",
        formatEntry: (entry) =>
          formatInboundEnvelope({
            channel: "Discord",
            from: fromLabel,
            timestamp: entry.timestamp,
            body: `${entry.body} [id:${entry.messageId ?? "unknown"} channel:${messageChannelId}]`,
            chatType: "channel",
            senderLabel: entry.sender,
            envelope: envelopeOptions,
          }),
        excludeLast: false,
      });
    }
  }
  const replyContext = resolveReplyContext(message, resolveDiscordMessageText);
  const replySenderAllowed = replyContext
    ? isSupplementalContextSenderAllowed({
        id: replyContext.senderId,
        name: replyContext.senderName,
        tag: replyContext.senderTag,
        memberRoleIds: replyContext.memberRoleIds,
      })
    : true;
  if (forumContextLine) {
    combinedBody = `${combinedBody}\n${forumContextLine}`;
  }

  let threadStarterBody: string | undefined;
  let threadLabel: string | undefined;
  let parentSessionKey: string | undefined;
  let modelParentSessionKey: string | undefined;
  if (threadChannel) {
    const includeThreadStarter = channelConfig?.includeThreadStarter !== false;
    if (includeThreadStarter) {
      const starter = await resolveDiscordThreadStarter({
        channel: threadChannel,
        client,
        accountId,
        parentId: threadParentId,
        parentType: threadParentType,
        resolveTimestampMs: parseDateStringTimestampMs,
      });
      if (!isHistoryCurrent()) {
        return null;
      }
      if (starter?.text) {
        const starterVisibility = evaluateSupplementalContextVisibility({
          mode: contextVisibilityMode,
          kind: "thread",
          senderAllowed: isSupplementalContextSenderAllowed({
            id: starter.authorId,
            name: starter.authorName ?? starter.author,
            tag: starter.authorTag,
            memberRoleIds: starter.memberRoleIds,
          }),
        });
        if (starterVisibility.include) {
          threadStarterBody = starter.text;
        } else {
          logVerbose(`discord: drop thread starter context (mode=${contextVisibilityMode})`);
        }
      }
    }
    const parentName = threadParentName ?? "parent";
    threadLabel = threadName
      ? `Discord thread #${normalizeDiscordSlug(parentName)} › ${threadName}`
      : `Discord thread #${normalizeDiscordSlug(parentName)}`;
    if (threadParentId) {
      parentSessionKey = buildAgentSessionKey({
        agentId: route.agentId,
        mainKey: cfg.session?.mainKey,
        channel: route.channel,
        peer: { kind: "channel", id: threadParentId },
        groupScope: route.groupScope,
      });
      modelParentSessionKey = parentSessionKey === baseSessionKey ? undefined : parentSessionKey;
    }
    parentSessionKey = threadParentInheritanceEnabled ? modelParentSessionKey : undefined;
  }
  const preflightAudioIndex =
    preflightAudioTranscript === undefined
      ? -1
      : mediaList.findIndex(
          (media) => media.kind === "audio" || media.contentType?.startsWith("audio/"),
        );
  const threadKeys = resolveThreadSessionKeys({
    baseSessionKey,
    threadId: threadChannel ? messageChannelId : undefined,
    parentSessionKey,
    useSuffix: false,
  });
  if (!isHistoryCurrent()) {
    return null;
  }
  const batchMessageIds =
    ctx.sourceMessageIds && ctx.sourceMessageIds.length > 1 ? [...ctx.sourceMessageIds] : undefined;
  const replyThreading = resolveBatchedReplyThreadingPolicy(
    replyToMode,
    batchMessageIds !== undefined,
  );
  const replyPlan = await resolveDiscordAutoThreadReplyPlan({
    client,
    message,
    messageChannelId,
    isGuildMessage,
    channelConfig: ctx.inboundEventKind === "room_event" ? null : channelConfig,
    threadChannel,
    channelType: channelInfo?.type,
    channelName: channelInfo?.name,
    channelDescription: channelInfo?.topic,
    baseText: baseText ?? "",
    combinedBody,
    replyToMode: replyThreading?.implicitCurrentMessage === "deny" ? "off" : replyToMode,
    agentId: route.agentId,
    channel: route.channel,
    cfg,
    parentSessionKey: route.sessionKey,
    groupScope: route.groupScope,
    threadParentInheritanceEnabled,
  });
  if (!isHistoryCurrent()) {
    return null;
  }
  const { replyTarget, autoThreadContext } = replyPlan;
  const groupSpace = isGuildMessage
    ? (guildInfo?.id ?? data.guild?.id ?? data.guild_id ?? guildSlug) || undefined
    : undefined;
  // The thread moves this turn to its own id. Unless that thread has its own entry, carry
  // the policy of the channel the message was posted in, as later thread messages do.
  const conversationToolPolicy =
    toolPolicy ??
    (autoThreadContext && !guildInfo?.channels?.[autoThreadContext.createdThreadId]
      ? resolveDiscordGroupToolPolicy({
          cfg,
          accountId,
          groupId: messageChannelId,
          groupChannel,
          groupSpace,
          senderId: sender.id,
          senderName,
          senderUsername,
        })
      : undefined);
  const conversationParentId = threadChannel
    ? threadParentId
    : autoThreadContext
      ? messageChannelId
      : undefined;

  const effectiveFrom = isDirectMessage
    ? `discord:${author.id}`
    : (autoThreadContext?.From ?? `discord:channel:${messageChannelId}`);
  const dmConversationTarget = isDirectMessage
    ? resolveDiscordConversationIdentity({
        isDirectMessage,
        userId: author.id,
      })
    : undefined;
  const effectiveTo = autoThreadContext?.To ?? dmConversationTarget ?? replyTarget;
  if (!effectiveTo) {
    runtime.error(danger("discord: missing reply target"));
    return null;
  }
  const lastRouteTo = dmConversationTarget ?? effectiveTo;
  const inboundHistory = shouldIncludeChannelHistory
    ? buildInboundHistoryFromEntries({
        entries: visibleChannelHistory ?? [],
        limit: historyLimit,
      })
    : undefined;
  const originatingTo = autoThreadContext?.OriginatingTo ?? dmConversationTarget ?? replyTarget;
  const effectiveSessionKey =
    boundSessionKey ?? autoThreadContext?.SessionKey ?? threadKeys.sessionKey;
  const effectivePreviousTimestamp =
    effectiveSessionKey === route.sessionKey
      ? previousTimestamp
      : await readSessionUpdatedAtAsync({
          storePath,
          sessionKey: effectiveSessionKey,
        });

  const channelIngress = await resolveChannelIngress(
    {
      agentId: route.agentId,
      sessionKey: effectiveSessionKey,
      nativeChannelId: messageChannelId,
      messageId: canonicalMessageId ?? message.id,
      inboundEventKind: ctx.inboundEventKind,
    },
    {
      parentId: conversationParentId,
      threadId: threadChannel?.id ?? autoThreadContext?.createdThreadId ?? undefined,
    },
  );
  if (!isHistoryCurrent()) {
    return null;
  }

  const ctxPayload = await ctx.buildContext({
    channelIngress,
    channel: "discord",
    resolveSupplementalMedia: true,
    contextVisibility: contextVisibilityMode,
    accountId: route.accountId,
    messageId: canonicalMessageId ?? message.id,
    messageIdFull: canonicalMessageId && canonicalMessageId !== message.id ? message.id : undefined,
    timestamp: parseDateStringTimestampMs(message.timestamp),
    from: effectiveFrom,
    sender: {
      id: sender.id,
      name: senderName,
      username: senderUsername,
      tag: sender.tag,
      roles: memberRoleIds,
      displayLabel: senderLabel,
      isBot: author.bot && !sender.isPluralKit ? true : undefined,
    },
    conversation: {
      kind: isGroupDm ? "group" : isDirectMessage ? "direct" : "channel",
      id: messageChannelId,
      routePeer: buildDiscordRoutePeer({
        isDirectMessage,
        isGroupDm,
        directUserId: author.id,
        conversationId: messageChannelId,
      }),
      nativeChannelId: messageChannelId,
      avatar: ctx.conversationAvatar,
      label: fromLabel,
      spaceId: groupSpace,
      parentId: conversationParentId,
      threadId: threadChannel?.id ?? autoThreadContext?.createdThreadId ?? undefined,
    },
    route: {
      ...route,
      routeSessionKey: route.sessionKey,
      dispatchSessionKey: effectiveSessionKey,
      parentSessionKey: autoThreadContext?.ParentSessionKey ?? threadKeys.parentSessionKey,
      modelParentSessionKey:
        autoThreadContext?.ModelParentSessionKey ?? modelParentSessionKey ?? undefined,
    },
    reply: {
      to: effectiveTo,
      replyToId: resolveDiscordReferencedReplyMessageId(message) ?? undefined,
      ...(originatingTo !== effectiveTo ? { originatingTo } : {}),
    },
    message: {
      inboundEventKind: ctx.inboundEventKind,
      body: combinedBody,
      rawBody: baseText,
      bodyForAgent: appendMediaUnavailableNotice(agentFacingBody),
      commandBody,
      inboundHistory,
    },
    channelContext: { chat: { commandSource, commandInvocationText: baseText } },
    sessionTranscript: {
      historyLimit: shouldIncludeChannelHistory ? historyLimit : 0,
      historyKind: isGuildMessage ? "recent" : "pending",
    },
    access: {
      toolPolicy: conversationToolPolicy,
      mentions: {
        canDetectMention: ctx.canDetectMention,
        wasMentioned: ctx.effectiveWasMentioned,
        hasAnyMention: ctx.hasAnyMention,
        requireMention: ctx.shouldRequireMention,
        effectiveWasMentioned: ctx.effectiveWasMentioned,
      },
      commands: {
        authorized: commandAuthorized,
      },
    },
    commandTurn: createCommandTurnContext(hasControlCommand ? "text" : "message", {
      authorized: commandAuthorized,
      body: commandBody,
    }),
    media: await toInboundMediaFactsWithMetadata(mediaList, {
      transcribed: (_media, index) => index === preflightAudioIndex,
    }),
    supplemental: {
      quote: replyContext
        ? {
            id: replyContext.id,
            body: replyContext.body,
            sender: replyContext.sender,
            senderAllowed: replySenderAllowed,
            isSelf: Boolean(botUserId && replyContext.senderId === botUserId),
            media: async () => {
              const referencedReplyMediaList = await resolveReferencedReplyMediaList(
                message,
                mediaMaxBytes,
                {
                  fetchImpl: discordRestFetch,
                  ssrfPolicy: cfg.browser?.ssrfPolicy,
                  readIdleTimeoutMs: DISCORD_ATTACHMENT_IDLE_TIMEOUT_MS,
                  totalTimeoutMs: DISCORD_ATTACHMENT_TOTAL_TIMEOUT_MS,
                  abortSignal,
                },
              );
              return abortSignal?.aborted
                ? []
                : await toInboundMediaFactsWithMetadata(referencedReplyMediaList, {
                    messageId: replyContext.id,
                  });
            },
          }
        : undefined,
      thread: {
        starterBody: !effectivePreviousTimestamp ? threadStarterBody : undefined,
        label: threadLabel,
        senderAllowed: true,
      },
      groupSystemPrompt: isGuildMessage ? groupSystemPrompt : undefined,
    },
    extra: {
      MessageSids: batchMessageIds,
      MessageSidFirst: batchMessageIds?.[0],
      MessageSidLast: batchMessageIds?.at(-1),
      ReplyThreading: autoThreadContext ? { implicitCurrentMessage: "deny" } : replyThreading,
      GroupThread: ctx.groupThread,
      ...(preflightAudioTranscript !== undefined ? { Transcript: preflightAudioTranscript } : {}),
      GroupSubject: isDirectMessage ? undefined : groupChannel,
      GroupChannel: groupChannel,
      ...(isGuildMessage ? { GroupRequireMention: ctx.groupRequireMention } : {}),
      ChannelStructuredContext: channelStructuredContext,
      OwnerAllowFrom: ownerAllowFrom,
    },
  });
  if (!isHistoryCurrent()) {
    return null;
  }
  const persistedSessionKey = ctxPayload.SessionKey ?? route.sessionKey;
  if (ctx.inboundEventKind === "room_event" && shouldIncludeChannelHistory) {
    const historyText = formatDiscordMessageHistoryText(message, text);
    const roomEventEntry: DiscordHistoryEntry = {
      sender: senderName,
      body: historyText,
      timestamp: parseDateStringTimestampMs(message.timestamp),
      messageId: message.id,
      mediaIds: resolveDiscordHistoryMediaIds(message),
      senderProvenance: createDiscordHistorySenderProvenance({ sender, memberRoleIds }),
      media: normalizeHistoryMediaEntries({
        media: toHistoryMediaEntries(
          mediaList.filter((media) => media.messageId == null || media.messageId === message.id),
          { messageId: message.id },
        ),
        messageId: message.id,
      }),
    };
    channelHistory.record({
      historyKey: messageChannelId,
      limit: historyLimit,
      entry: roomEventEntry,
    });
    capturedHistory.push(
      ...channelHistory.capture({ historyKey: messageChannelId, limit: historyLimit }).slice(-1),
    );
  }

  return {
    ctxPayload,
    persistedSessionKey,
    capturedHistory,
    record: {
      updateLastRoute: {
        sessionKey: persistedSessionKey,
        channel: "discord",
        to: lastRouteTo,
        accountId: route.accountId,
        mainDmOwnerPin:
          isDirectMessage && persistedSessionKey === route.mainSessionKey && pinnedMainDmOwner
            ? {
                ownerRecipient: pinnedMainDmOwner,
                senderRecipient: author.id,
                onSkip: ({
                  ownerRecipient,
                  senderRecipient,
                }: {
                  ownerRecipient: string;
                  senderRecipient: string;
                }) => {
                  logVerbose(
                    `discord: skip main-session last route for ${senderRecipient} (pinned owner ${ownerRecipient})`,
                  );
                },
              }
            : undefined,
      },
      onRecordError: (err: unknown) => {
        logVerbose(`discord: failed updating session meta: ${String(err)}`);
      },
    },
    replyPlan,
  };
}
