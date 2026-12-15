import {
  formatInboundEnvelope,
  formatInboundFromLabel,
  implicitMentionKindWhen,
  resolveInboundMentionDecision,
  resolveInboundSessionEnvelopeContextAsync,
  toInboundMediaFactsWithMetadata,
  type ChannelBotLoopProtectionFacts,
} from "openclaw/plugin-sdk/channel-inbound";
import { resolveChannelImplicitMentions } from "openclaw/plugin-sdk/channel-ingress-runtime";
import { resolveBotThreadMentionPolicy } from "openclaw/plugin-sdk/channel-mention-gating";
import {
  resolveChannelGroups,
  resolveChannelGroupsConfigPath,
} from "openclaw/plugin-sdk/channel-policy";
import { resolvePromptHistoryLimit } from "openclaw/plugin-sdk/number-runtime";
import { mergePairLoopGuardConfig } from "openclaw/plugin-sdk/pair-loop-guard-runtime";
import {
  createChannelHistoryEdits,
  type ChannelHistoryEdit,
} from "openclaw/plugin-sdk/reply-reference";
import { resolvePinnedMainDmOwnerFromAllowlist } from "openclaw/plugin-sdk/security-runtime";
import {
  normalizeOptionalString,
  normalizeTrimmedStringList,
  uniqueStrings,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { MattermostPostSchema } from "./client.js";
import { normalizeMattermostAllowEntry } from "./ingress-identity.js";
import {
  formatMattermostDirectMessageDropLog,
  resolveMattermostMonitorInboundAccess,
  shouldRetainMattermostSenderHistory,
} from "./monitor-auth.js";
import { resolveMattermostThreadSessionContext } from "./monitor-context.js";
import { buildMattermostEventPlan } from "./monitor-event-plan.js";
import {
  matchesMattermostBotMention,
  normalizeMention,
  shouldDropEmptyMattermostBody,
} from "./monitor-helpers.js";
import type { MattermostIngressLifecycle, MattermostIngressPost } from "./monitor-ingress.js";
import { resolveOncharPrefixes, stripOncharPrefix } from "./monitor-onchar.js";
import {
  formatMattermostInboundMediaText,
  formatMattermostPendingMediaText,
} from "./monitor-resources.js";
import { createMattermostThreadBackfill } from "./monitor-thread-backfill.js";
import { dispatchMattermostInboundTurn } from "./monitor-turn.js";
import type { MattermostMonitorContext } from "./monitor-types.js";
import type { MattermostEventPayload } from "./monitor-websocket.js";
import { createChannelHistoryWindow, logInboundDrop, type HistoryEntry } from "./runtime-api.js";
import { sendMessageMattermost } from "./send.js";
import { hasMattermostThreadParticipationWithPersistence } from "./thread-participation.js";

type MattermostHistoryEdit = ChannelHistoryEdit & { historyOnly: boolean };

export type MattermostBufferedPost = {
  post: MattermostIngressPost;
  payload: MattermostEventPayload;
  turnAdoptionLifecycle: MattermostIngressLifecycle;
  admission?: Promise<void>;
  failure?: Error;
  historyEdits?: Array<{ edit: MattermostHistoryEdit; lifecycle?: MattermostIngressLifecycle }>;
};

export function createMattermostPostHandler(
  monitor: MattermostMonitorContext,
  findBufferedPost?: (
    post: MattermostIngressPost,
    channelId: string,
  ) => MattermostBufferedPost | undefined,
) {
  const { account, botUserId, botUsername, cfg, core, groupPolicy, pairing, resources } = monitor;
  const groups = resolveChannelGroups(cfg, "mattermost", account.accountId);
  const groupsConfigPath = resolveChannelGroupsConfigPath({
    cfg,
    channel: "mattermost",
    accountId: account.accountId,
    groups,
  });
  const { resolveMattermostMedia, resolveUserInfo } = resources;
  const channelHistories = new Map<string, HistoryEntry[]>();
  const history = createChannelHistoryWindow({ historyMap: channelHistories });
  const edits = createChannelHistoryEdits(channelHistories);
  const historyLimit = resolvePromptHistoryLimit(
    account.config.historyLimit ?? cfg.messages?.groupChat?.historyLimit,
  );

  const recoverThread = createMattermostThreadBackfill({
    monitor,
    channelHistories,
    historyLimit,
    edits,
  });

  return async (
    post: MattermostIngressPost,
    payload: MattermostEventPayload,
    turnAdoptionLifecycle?: MattermostIngressLifecycle,
    batch?: {
      posts?: MattermostIngressPost[];
      edits: MattermostHistoryEdit[];
    },
  ): Promise<{ kind: "deferred" } | void> => {
    const channelId = post.channel_id ?? payload.data?.channel_id ?? payload.broadcast?.channel_id;
    if (!channelId) {
      monitor.logVerboseMessage("mattermost: drop post (missing channel id)");
      return;
    }
    if (!post.id) {
      monitor.logVerboseMessage("mattermost: drop post (missing message id)");
      return;
    }
    const allMessageIds = batch?.posts?.map((entry) => entry.id) ?? [post.id];
    const senderId = post.user_id;
    if (senderId === botUserId) {
      monitor.logVerboseMessage(`mattermost: drop post (self sender=${senderId})`);
      return;
    }
    if (post.type?.startsWith("system_")) {
      monitor.logVerboseMessage(`mattermost: drop post (system post type=${post.type})`);
      return;
    }

    const isEdit = payload.event === "post_edited";
    if (isEdit && (!historyLimit || typeof post.message !== "string" || post.delete_at)) {
      return;
    }
    const buffered = isEdit ? findBufferedPost?.(post, channelId) : undefined;
    const original = buffered?.payload.data;
    if (original?.channel_type?.trim().toUpperCase() === "D") {
      return;
    }
    let target =
      isEdit && !buffered
        ? edits.findTarget({ scope: channelId, senderId, messageId: post.id })
        : undefined;
    if (isEdit && !buffered && !target) {
      return;
    }
    const eventPlan = await buildMattermostEventPlan(monitor, {
      channelId,
      senderId,
      postId: post.id,
      threadRootId: normalizeOptionalString(post.root_id),
      channelTypeFallback: payload.data?.channel_type?.trim() || original?.channel_type,
      teamId: payload.data?.team_id ?? original?.team_id,
      channelName: payload.data?.channel_name,
      channelDisplay: payload.data?.channel_display_name,
      dropLabel: "post",
      retryChannelLookup: true,
    });
    if (!eventPlan) {
      return;
    }
    const { channelDisplay, kind, roomLabel, route, thread } = eventPlan;
    const isBotPost = post.props?.from_bot === "true";
    const channelBotConfig = kind === "direct" ? undefined : account.config.groups?.[channelId];
    const wildcardBotConfig = kind === "direct" ? undefined : account.config.groups?.["*"];
    const allowBots =
      channelBotConfig?.allowBots ??
      wildcardBotConfig?.allowBots ??
      account.config.allowBots ??
      true;
    if (isBotPost && allowBots === false) {
      monitor.logVerboseMessage(`mattermost: drop bot post (allowBots=false sender=${senderId})`);
      return;
    }
    const rawPostText = post.message ?? "";
    const rawText = normalizeOptionalString(rawPostText) ?? "";
    const fileIds = uniqueStrings(normalizeTrimmedStringList(post.file_ids ?? []));
    const nativeMedia = fileIds.map(() => ({}));
    const pendingBody = formatMattermostPendingMediaText({ body: rawText, media: nativeMedia });
    const senderName =
      normalizeOptionalString(payload.data?.sender_name) ??
      normalizeOptionalString((await resolveUserInfo(senderId))?.username) ??
      senderId;
    if (isEdit) {
      if (kind === "direct") {
        return;
      }
      const access = await resolveMattermostMonitorInboundAccess({
        account,
        cfg,
        senderId,
        senderName,
        channelId,
        threadId: thread.effectiveReplyToId,
        kind,
        groupPolicy,
        readStoreAllowFrom: pairing.readAllowFromStore,
        allowTextCommands: false,
        hasControlCommand: false,
        eventKind: "message",
        mayPair: false,
      });
      if (
        !shouldRetainMattermostSenderHistory({
          cfg,
          accountId: account.accountId,
          kind,
          ingress: access.ingress,
        })
      ) {
        return;
      }
      const edit = {
        historyOnly: access.ingress.decision !== "allow",
        historyKey: thread.sessionKey,
        senderId,
        scope: channelId,
        messageId: post.id,
        body: pendingBody,
        editedAt: typeof post.edit_at === "number" ? post.edit_at : undefined,
      };
      if (!thread.effectiveReplyToId) {
        const root = resolveMattermostThreadSessionContext({
          baseSessionKey: route.sessionKey,
          kind,
          threadRootId: post.id,
          replyToMode: "off",
        });
        edits.edit({ ...edit, historyKey: root.sessionKey });
      }
      if (buffered?.admission) {
        await buffered.admission;
        if (buffered.failure) {
          throw buffered.failure;
        }
        target = edits.findTarget(edit);
      } else if (buffered) {
        (buffered.historyEdits ??= []).push({ edit, lifecycle: turnAdoptionLifecycle });
        return { kind: "deferred" } as const;
      }
      if (target && target.messageId !== post.id && thread.effectiveReplyToId === post.id) {
        edit.historyKey = target.historyKey;
      }
      edits.edit(edit);
      return;
    }
    const commandBody = normalizeMention(rawText, botUsername).trim();
    const { effectiveReplyToId, sessionKey } = thread;
    const { envelopeOptions, previousTimestamp } = await resolveInboundSessionEnvelopeContextAsync({
      cfg,
      agentId: route.agentId,
      sessionKey,
    });
    const historyKey = kind === "direct" && !effectiveReplyToId ? null : sessionKey;
    const prepareHistory = (corrections = batch?.edits) => {
      const trimmed = pendingBody.trim();
      const entry = {
        sender: senderName,
        body: trimmed,
        timestamp: post.create_at ?? undefined,
        messageId: post.id,
      };
      return edits.prepare({
        historyKey: historyKey ?? "",
        senderId,
        scope: channelId,
        editedAt: typeof post.edit_at === "number" ? post.edit_at : undefined,
        parts: batch?.posts?.map((item) => ({
          messageId: item.id,
          body: item.message?.trim() ?? "",
          editedAt: typeof item.edit_at === "number" ? item.edit_at : undefined,
        })),
        entry,
        edits:
          batch?.posts && !post.root_id
            ? corrections?.map((edit) => ({ ...edit, historyKey: sessionKey }))
            : corrections,
      });
    };
    const recordPendingHistory = () => {
      if (historyKey && pendingBody.trim()) {
        history.record({ historyKey, limit: historyLimit, entry: prepareHistory() });
      }
    };
    const allowTextCommands = core.channel.commands.shouldHandleTextCommands({
      cfg,
      surface: "mattermost",
    });
    const isControlCommand =
      allowTextCommands && core.channel.commands.isControlCommandMessage(commandBody, cfg);
    const accessDecision = await resolveMattermostMonitorInboundAccess({
      account,
      cfg,
      senderId,
      senderName,
      channelId,
      threadId: effectiveReplyToId,
      kind,
      groupPolicy,
      readStoreAllowFrom: pairing.readAllowFromStore,
      allowTextCommands,
      hasControlCommand: isControlCommand,
      eventKind: "message",
      mayPair: true,
      contextBinding: {
        agentId: route.agentId,
        sessionKey,
        messageId: post.id,
        nativeChannelId: channelId,
        inboundEventKind: "user_request",
      },
    });
    const commandAuthorized = accessDecision.commandAccess.authorized;

    if (accessDecision.ingress.decision !== "allow") {
      if (kind === "direct") {
        if (accessDecision.ingress.reasonCode === "dm_policy_disabled") {
          monitor.logVerboseMessage(`mattermost: drop dm (dmPolicy=disabled sender=${senderId})`);
          return;
        }
        if (accessDecision.ingress.decision === "pairing") {
          const { code, created } = await pairing.upsertPairingRequest({
            id: senderId,
            meta: { name: senderName },
          });
          monitor.logVerboseMessage(
            `mattermost: pairing request sender=${senderId} created=${created}`,
          );
          if (created) {
            try {
              await sendMessageMattermost(
                `channel:${channelId}`,
                core.channel.pairing.buildPairingReply({
                  channel: "mattermost",
                  idLine: `Your Mattermost user id: ${senderId}`,
                  code,
                }),
                { cfg, accountId: account.accountId },
              );
              monitor.statusSink?.({ lastOutboundAt: Date.now() });
            } catch (err) {
              monitor.logVerboseMessage(
                `mattermost: pairing reply failed for ${senderId}: ${String(err)}`,
              );
            }
          }
          return;
        }
        monitor.logVerboseMessage(
          formatMattermostDirectMessageDropLog({
            senderId,
            dmPolicy: account.config.dmPolicy ?? "pairing",
            reasonCode: accessDecision.senderAccess.reasonCode,
          }),
        );
        return;
      }
      if (accessDecision.ingress.reasonCode === "group_policy_disabled") {
        monitor.logVerboseMessage("mattermost: drop group message (groupPolicy=disabled)");
        return;
      }
      if (accessDecision.ingress.reasonCode === "group_policy_empty_allowlist") {
        monitor.logVerboseMessage("mattermost: drop group message (no group allowlist)");
        return;
      }
      if (accessDecision.ingress.reasonCode === "group_policy_not_allowlisted") {
        if (
          shouldRetainMattermostSenderHistory({
            cfg,
            accountId: account.accountId,
            kind,
            ingress: accessDecision.ingress,
          })
        ) {
          recordPendingHistory();
        }
        monitor.logVerboseMessage(
          `mattermost: drop group sender=${senderId} (not in groupAllowFrom)`,
        );
        return;
      }
      monitor.logVerboseMessage(
        `mattermost: drop group message (groupPolicy=${groupPolicy} reason=${accessDecision.senderAccess.reasonCode})`,
      );
      return;
    }

    if (kind !== "direct" && accessDecision.commandAccess.shouldBlockControlCommand) {
      logInboundDrop({
        log: monitor.logVerboseMessage,
        channel: "mattermost",
        reason: "control command (unauthorized)",
        target: senderId,
      });
      return;
    }

    const mentionRegexes = core.channel.mentions.buildMentionRegexes(cfg, route.agentId);
    const wasMentioned =
      kind !== "direct" &&
      (matchesMattermostBotMention(rawText, botUsername) ||
        core.channel.mentions.matchesMentionPatterns(rawText, mentionRegexes));
    const oncharEnabled = account.chatmode === "onchar" && kind !== "direct";
    const oncharPrefixes = oncharEnabled ? resolveOncharPrefixes(account.oncharPrefixes) : [];
    const oncharResult = oncharEnabled
      ? stripOncharPrefix(rawText, oncharPrefixes)
      : { triggered: false, stripped: rawText };
    const oncharTriggered = oncharResult.triggered;
    const canDetectMention = Boolean(botUsername) || mentionRegexes.length > 0;
    const threadAlreadyEngaged =
      kind !== "direct" && effectiveReplyToId
        ? await hasMattermostThreadParticipationWithPersistence({
            accountId: account.accountId,
            channelId,
            threadRootId: effectiveReplyToId,
          })
        : false;
    const shouldRequireMention =
      kind !== "direct" &&
      core.channel.groups.resolveRequireMention({
        cfg,
        channel: "mattermost",
        accountId: account.accountId,
        groupId: channelId,
        requireMentionOverride: account.requireMention,
      });
    const requireMentionInBotThreads =
      groups?.[channelId]?.requireMentionInBotThreads ??
      groups?.["*"]?.requireMentionInBotThreads ??
      account.config.requireMentionInBotThreads;
    const nativeThreadRootId = normalizeOptionalString(post.root_id);
    let isBotOwnedThread = false;
    if (kind !== "direct" && nativeThreadRootId && requireMentionInBotThreads !== undefined) {
      try {
        const root = MattermostPostSchema.safeParse(
          await monitor.client.request<unknown>(`/posts/${encodeURIComponent(nativeThreadRootId)}`),
        );
        isBotOwnedThread =
          root.success &&
          root.data.id === nativeThreadRootId &&
          root.data.channel_id === channelId &&
          root.data.user_id === botUserId &&
          !root.data.delete_at &&
          !normalizeOptionalString(root.data.root_id);
      } catch (err) {
        monitor.logVerboseMessage(
          `mattermost: failed resolving thread owner channel=${channelId} root=${nativeThreadRootId}: ${String(err)}`,
        );
      }
    }
    const botThreadPolicy = resolveBotThreadMentionPolicy({
      isBotOwnedThread,
      requireMentionInBotThreads,
      requireMention: shouldRequireMention || oncharEnabled,
      implicitMentionKinds: implicitMentionKindWhen("bot_thread_participant", threadAlreadyEngaged),
    });
    const botThreadMentionRequired = isBotOwnedThread && requireMentionInBotThreads === true;
    const implicitMentions = resolveChannelImplicitMentions({
      cfg,
      channel: "mattermost",
      accountId: account.accountId,
    });
    const mentionDecision = resolveInboundMentionDecision({
      facts: {
        canDetectMention: canDetectMention || oncharEnabled || botThreadMentionRequired,
        wasMentioned: wasMentioned || oncharTriggered,
        implicitMentionKinds: botThreadPolicy.implicitMentionKinds,
      },
      policy: {
        isGroup: kind !== "direct",
        requireMention: botThreadPolicy.requireMention,
        implicitMentions,
        allowTextCommands,
        hasControlCommand: isControlCommand,
        commandAuthorized,
      },
    });
    const { shouldBypassMention } = mentionDecision;

    if (
      mentionDecision.shouldSkip &&
      oncharEnabled &&
      !oncharTriggered &&
      !wasMentioned &&
      !shouldBypassMention
    ) {
      monitor.logVerboseMessage(
        `mattermost: drop group message (onchar not triggered channel=${channelId} sender=${senderId})`,
      );
      recordPendingHistory();
      return;
    }
    if (mentionDecision.shouldSkip) {
      logInboundDrop({
        log: monitor.runtime.log,
        channel: "mattermost",
        reason: "no mention",
        target: channelId,
        onceKey: JSON.stringify([account.accountId, channelId]),
        hint: `Mention patterns can be derived from the agent identity name. Set ${groupsConfigPath}[${JSON.stringify(channelId)}].${botThreadMentionRequired ? "requireMentionInBotThreads" : "requireMention"}=false to process messages without a mention. Preserve existing groups entries; when adding the first groups map, include "*": {} to keep other chats admitted.`,
      });
      recordPendingHistory();
      return;
    }
    if (
      isBotPost &&
      allowBots === "mentions" &&
      kind !== "direct" &&
      !wasMentioned &&
      !oncharTriggered
    ) {
      monitor.logVerboseMessage(
        `mattermost: drop bot post (allowBots=mentions, missing mention channel=${channelId} sender=${senderId})`,
      );
      recordPendingHistory();
      return;
    }

    const mediaList = await resolveMattermostMedia(fileIds);
    const requestEdits = batch?.edits.filter((edit) => !edit.historyOnly);
    const modelText = requestEdits?.length ? prepareHistory(requestEdits).body : rawText;
    const bodySource = oncharTriggered
      ? stripOncharPrefix(modelText, oncharPrefixes).stripped
      : modelText;
    const formatBodyText = (body: string) =>
      normalizeMention(
        formatMattermostInboundMediaText({
          body,
          nativeMedia,
          materializedMedia: mediaList,
        }),
        botUsername,
      );
    const bodyText = formatBodyText(bodySource);
    if (
      mediaList.length === 0 &&
      shouldDropEmptyMattermostBody({ bodyText, rawText: rawPostText, botUsername })
    ) {
      monitor.logVerboseMessage(
        `mattermost: drop message (empty body after normalization channel=${channelId} sender=${senderId} wasMentioned=${wasMentioned})`,
      );
      return;
    }
    const bodyForAgent = bodyText || modelText;
    core.channel.activity.record({
      channel: "mattermost",
      accountId: account.accountId,
      direction: "inbound",
    });

    const fromLabel = formatInboundFromLabel({
      isGroup: kind !== "direct",
      groupLabel: channelDisplay || roomLabel,
      groupId: channelId,
      groupFallback: roomLabel || "Channel",
      directLabel: senderName,
      directId: senderId,
    });
    const textWithId = `${bodyText}\n[mattermost message id: ${post.id} channel: ${channelId}]`;
    const body = formatInboundEnvelope({
      channel: "Mattermost",
      from: fromLabel,
      timestamp: post.create_at ?? undefined,
      body: textWithId,
      chatType: kind,
      sender: { name: senderName, id: senderId },
      previousTimestamp,
      envelope: envelopeOptions,
    });
    const backfill =
      historyKey && effectiveReplyToId
        ? await recoverThread({
            historyKey,
            threadRootId: effectiveReplyToId,
            currentPostId: post.id,
            currentPostTimestamp: post.create_at ?? 0,
            agentId: route.agentId,
            channelId,
            kind,
          })
        : undefined;
    const turnHistories = new Map<string, HistoryEntry[]>(
      historyKey
        ? [
            [
              historyKey,
              (backfill?.history ?? channelHistories.get(historyKey) ?? [])
                .filter(
                  (entry) =>
                    !allMessageIds.includes(entry.messageId ?? "") &&
                    (entry.timestamp === undefined ||
                      post.create_at == null ||
                      entry.timestamp <= post.create_at),
                )
                .slice(-historyLimit),
            ],
          ]
        : [],
    );
    const selectedHistory = new Set(historyKey ? turnHistories.get(historyKey) : []);
    const capturedHistory = historyKey
      ? history
          .capture({ historyKey, limit: historyLimit })
          .filter((recording) => selectedHistory.has(recording.entry))
      : [];
    let combinedBody = body;
    if (historyKey) {
      const channelHistory = createChannelHistoryWindow({ historyMap: turnHistories });
      combinedBody = channelHistory.buildPendingContext({
        historyKey,
        limit: historyLimit,
        currentMessage: combinedBody,
        formatEntry: (entry) =>
          formatInboundEnvelope({
            channel: "Mattermost",
            from: fromLabel,
            timestamp: entry.timestamp,
            body: `${entry.body}${
              entry.messageId ? ` [id:${entry.messageId} channel:${channelId}]` : ""
            }`,
            chatType: kind,
            senderLabel: entry.sender,
            envelope: envelopeOptions,
          }),
      });
    }

    const inboundHistory =
      historyKey && historyLimit > 0
        ? createChannelHistoryWindow({ historyMap: turnHistories }).buildInboundHistory({
            historyKey,
            limit: historyLimit,
          })
        : undefined;
    const ctxPayload = eventPlan.buildContext({
      channelIngress: accessDecision,
      messageId: post.id,
      timestamp: post.create_at ?? undefined,
      sender: { name: senderName, isBot: isBotPost || undefined },
      label: fromLabel,
      message: {
        body: combinedBody,
        bodyForAgent,
        rawBody: commandBody,
        commandBody,
        inboundHistory,
      },
      commandAuthorized,
      media: await toInboundMediaFactsWithMetadata(mediaList),
      extra: {
        WasMentioned: kind !== "direct" ? mentionDecision.effectiveWasMentioned : undefined,
        MessageSids: allMessageIds.length > 1 ? allMessageIds : undefined,
        MessageSidFirst: allMessageIds.length > 1 ? allMessageIds[0] : undefined,
        MessageSidLast:
          allMessageIds.length > 1 ? allMessageIds[allMessageIds.length - 1] : undefined,
        CommandSource: commandAuthorized && isControlCommand ? ("text" as const) : undefined,
      },
    });
    const pinnedMainDmOwner =
      kind === "direct"
        ? resolvePinnedMainDmOwnerFromAllowlist({
            dmScope: cfg.session?.dmScope,
            allowFrom: account.config.allowFrom,
            normalizeEntry: normalizeMattermostAllowEntry,
          })
        : null;
    monitor.logVerboseMessage(
      `mattermost inbound: from=${ctxPayload.From} id=${post.id} len=${bodyText.length}`,
    );
    const botLoopProtection: ChannelBotLoopProtectionFacts | undefined = isBotPost
      ? {
          scopeId: account.accountId,
          conversationId: channelId,
          senderId,
          receiverId: botUserId,
          eventId: post.id,
          config: mergePairLoopGuardConfig(
            account.config.botLoopProtection,
            wildcardBotConfig?.botLoopProtection,
            channelBotConfig?.botLoopProtection,
          ),
          defaultsConfig: cfg.channels?.defaults?.botLoopProtection,
          defaultEnabled: true,
          nowMs: post.create_at ?? undefined,
        }
      : undefined;

    await dispatchMattermostInboundTurn(monitor, {
      post,
      rawText,
      ctxPayload,
      eventPlan,
      historyKey,
      historyLimit,
      channelHistories,
      capturedHistory,
      pendingGroupHistory:
        historyKey && kind !== "direct"
          ? edits.pendingGroupHistory(
              historyKey,
              historyLimit,
              inboundHistory,
              turnHistories.get(historyKey),
            )
          : undefined,
      pinnedMainDmOwner,
      botLoopProtection,
      turnAdoptionLifecycle,
      queuedMessage:
        kind === "direct" && allMessageIds.length === 1 && !isControlCommand
          ? {
              original: bodyForAgent.trim(),
              read: async (signal) => {
                try {
                  const result = MattermostPostSchema.safeParse(
                    await monitor.client.request<unknown>(`/posts/${encodeURIComponent(post.id)}`, {
                      signal,
                    }),
                  );
                  if (!result.success) {
                    return undefined;
                  }
                  const latest = result.data;
                  const latestFiles = uniqueStrings(
                    normalizeTrimmedStringList(latest.file_ids ?? []),
                  );
                  if (
                    latest.id !== post.id ||
                    latest.user_id !== senderId ||
                    latest.channel_id !== channelId ||
                    normalizeOptionalString(latest.root_id) !== nativeThreadRootId ||
                    normalizeOptionalString(latest.type) !== normalizeOptionalString(post.type) ||
                    Boolean(latest.delete_at) ||
                    typeof latest.message !== "string" ||
                    latestFiles.length !== fileIds.length ||
                    latestFiles.some((id, index) => id !== fileIds[index])
                  ) {
                    return undefined;
                  }
                  const text = latest.message.trim();
                  return formatBodyText(text).trim() || text;
                } catch {
                  return undefined;
                }
              },
            }
          : undefined,
    });
  };
}
