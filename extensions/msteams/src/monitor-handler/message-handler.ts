import { resolveAllowlistMatchSimple } from "openclaw/plugin-sdk/allow-from";
import {
  joinChannelCommandSources,
  projectChannelCommandText,
  createChannelInboundEnvelopeBuilderAsync,
  formatMediaPlaceholderText,
  resolveInboundMentionDecision,
  resolveInboundSupplementalSenderAllowed,
  toInboundMediaFactsWithMetadata,
} from "openclaw/plugin-sdk/channel-inbound";
import { fanInChannelIngressLifecycles } from "openclaw/plugin-sdk/channel-ingress-runtime";
import { resolveBotThreadMentionPolicy } from "openclaw/plugin-sdk/channel-mention-gating";
import { bindIngressLifecycleToReplyOptions } from "openclaw/plugin-sdk/channel-outbound";
import { normalizeCommandBody } from "openclaw/plugin-sdk/command-surface";
import { resolveChannelContextVisibilityMode } from "openclaw/plugin-sdk/context-visibility-runtime";
import { resolvePromptHistoryLimit } from "openclaw/plugin-sdk/number-runtime";
import { createChannelHistoryWindow, type HistoryEntry } from "openclaw/plugin-sdk/reply-history";
import {
  createChannelHistoryEdits,
  type ChannelHistoryEdit,
} from "openclaw/plugin-sdk/reply-reference";
import { createRuntimeConfigReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { resolveMSTeamsAccountConfig } from "../accounts.js";
import { formatUnknownError } from "../errors.js";
import {
  normalizeMSTeamsCommandSource,
  parseMSTeamsActivityTimestamp,
  resolveMSTeamsConversation,
  teamsHistoryKey,
} from "../inbound.js";
import type { MSTeamsMessageHandlerDeps } from "../monitor-handler.types.js";
import {
  parseClaimedActivity,
  type MSTeamsIngressDispatchResult,
  type MSTeamsIngressLifecycle,
} from "../msteams-ingress.js";
import { resolveMSTeamsReplyPolicy, resolveMSTeamsRouteConfig } from "../policy.js";
import { extractMSTeamsPollVote } from "../polls.js";
import { createMSTeamsReplyDispatcher } from "../reply-dispatcher.js";
import type { MSTeamsRequestDeadline } from "../request-timeout.js";
import { getMSTeamsRuntime } from "../runtime.js";
import type { MSTeamsTurnContext } from "../sdk-types.js";
import {
  recordMSTeamsSentMessage,
  wasMSTeamsMessageSentWithPersistence,
} from "../sent-message-cache.js";
import { resolveTeamGroupId } from "../team-identity.js";
import { admitMSTeamsMessage, resolveMSTeamsSenderAccess } from "./access.js";
import { createMSTeamsHandlerConfigReader } from "./config.js";
import { prepareMSTeamsInboundContent } from "./inbound-content.js";
import {
  assembleMSTeamsInboundFacts,
  prepareMSTeamsDebounceEntry,
  type MSTeamsDebounceEntry,
} from "./inbound-facts.js";
import { resolveMSTeamsThreadContext } from "./thread-context.js";
import { resolveMSTeamsRouteSessionKey } from "./thread-session.js";

export function createMSTeamsMessageHandler(deps: MSTeamsMessageHandlerDeps) {
  const {
    cfg,
    accountPolicyCfg = cfg,
    accountId,
    runtime,
    appId,
    app,
    tokenProvider,
    textLimit,
    mediaMaxBytes,
    conversationStore,
    pollStore,
    log,
  } = deps;
  const core = getMSTeamsRuntime();
  const logVerboseMessage = (message: string) => {
    if (core.logging.shouldLogVerbose()) {
      log.debug?.(message);
    }
  };
  const msteamsCfg = cfg.channels?.msteams
    ? resolveMSTeamsAccountConfig(cfg, accountId)
    : undefined;
  const contextVisibilityMode = resolveChannelContextVisibilityMode({
    cfg,
    channel: "msteams",
    accountId,
  });
  const historyLimit = resolvePromptHistoryLimit(
    msteamsCfg?.historyLimit ?? cfg.messages?.groupChat?.historyLimit,
  );
  const conversationHistories = new Map<string, HistoryEntry[]>();
  const channelHistory = createChannelHistoryWindow({
    historyMap: conversationHistories,
  });
  const edits = createChannelHistoryEdits(conversationHistories);
  type DebounceEntry = MSTeamsDebounceEntry & {
    historyEdits?: Array<{
      edit: ChannelHistoryEdit;
      lifecycle?: MSTeamsIngressLifecycle;
    }>;
  };
  const pending = new Set<DebounceEntry>();
  const supportsEdits = (activity: MSTeamsTurnContext["activity"]) => {
    const kind = activity.conversation?.conversationType?.trim().toLowerCase();
    return historyLimit > 0 && (kind === "channel" || kind === "groupchat");
  };
  const readFullConfig = createRuntimeConfigReader(accountPolicyCfg);
  const readConfig = deps.readConfig ?? createMSTeamsHandlerConfigReader(deps);
  const resolveDebounceMs = () =>
    core.channel.debounce.resolveInboundDebounceMs({ cfg: readConfig(), channel: "msteams" });

  type Message = DebounceEntry & { batch?: DebounceEntry[] };
  const handleTeamsMessageNow = async (
    params: Message,
  ): Promise<MSTeamsIngressDispatchResult | void> => {
    const facts = assembleMSTeamsInboundFacts(params);
    const {
      context,
      activity,
      text,
      commandSource,
      advertisedMedia,
      rawBody,
      quoteInfo,
      from,
      htmlSummary,
      conversationId,
      conversationMessageId,
      conversationType,
      isChannel,
      teamId,
      graphChannelId,
      conversationRef,
    } = facts;
    const historyBody = [text, formatMediaPlaceholderText(advertisedMedia)]
      .filter(Boolean)
      .join("\n");
    if (!from?.id) {
      log.debug?.("skipping message without from.id");
      return;
    }

    let currentCfg = readConfig();
    let isBotOwnedThread = false;
    if (
      activity.type !== "messageUpdate" &&
      isChannel &&
      facts.threadId &&
      activity.recipient?.id
    ) {
      const channelConfig = currentCfg.channels?.msteams;
      const routeConfig = resolveMSTeamsRouteConfig({
        cfg: channelConfig,
        teamId,
        teamName: activity.channelData?.team?.name,
        conversationId,
        channelName: activity.channelData?.channel?.name,
        allowNameMatching: channelConfig?.dangerouslyAllowNameMatching === true,
      });
      const policy = resolveMSTeamsReplyPolicy({
        isDirectMessage: false,
        globalConfig: channelConfig,
        ...routeConfig,
      });
      if (policy.requireMentionInBotThreads !== undefined) {
        isBotOwnedThread = await wasMSTeamsMessageSentWithPersistence({
          conversationId,
          messageId: facts.threadId,
          botId: activity.recipient.id,
          accountId,
        });
        currentCfg = readConfig();
      }
    }
    const currentMSTeamsCfg = currentCfg.channels?.msteams;
    if (
      currentMSTeamsCfg?.enabled === false ||
      (currentMSTeamsCfg?.appId && currentMSTeamsCfg.appId !== appId)
    ) {
      return;
    }

    const timestamp = parseMSTeamsActivityTimestamp(activity.timestamp);
    const editScope = () => JSON.stringify([conversationRef.tenantId, conversationType]);
    if (activity.type === "messageUpdate") {
      const messageId = activity.id;
      if (
        !supportsEdits(activity) ||
        !messageId ||
        !conversationId ||
        typeof activity.text !== "string"
      ) {
        return;
      }
      const { senderId, senderAccess, channelGate } = await resolveMSTeamsSenderAccess({
        cfg: currentCfg,
        accountId,
        activity,
      });
      if (!senderAccess.allowed || (channelGate.allowlistConfigured && !channelGate.allowed)) {
        return;
      }
      const edit = {
        historyKey: facts.historyKey,
        scope: editScope(),
        senderId,
        messageId,
        body: historyBody,
        editedAt: timestamp?.getTime(),
      };
      if (
        params.turnAdoptionLifecycle?.isBatchOpen &&
        !params.turnAdoptionLifecycle.isBatchOpen()
      ) {
        return { kind: "pending" };
      }
      for (const item of pending) {
        if (
          item.context.activity.id === messageId &&
          buildDebounceKey(item) === buildDebounceKey(params)
        ) {
          (item.historyEdits ??= []).push({ edit, lifecycle: params.turnAdoptionLifecycle });
          return { kind: "deferred" };
        }
      }
      edits.edit(edit);
      if (isChannel && !facts.threadId) {
        edits.edit({ ...edit, historyKey: teamsHistoryKey(conversationId, messageId) });
      }
      return;
    }

    const admission = await admitMSTeamsMessage({
      cfg: currentCfg,
      accountId,
      activity,
      text: projectChannelCommandText(commandSource),
      conversationId,
      conversationRef,
      isChannel,
      conversationStore,
      log,
      logVerboseMessage,
    });
    if (!admission) {
      return;
    }
    const {
      senderId,
      senderName,
      isDirectMessage,
      channelGate,
      allowNameMatching,
      groupPolicy,
      commandAuthorized,
      effectiveGroupAllowFrom,
      allowTextCommands,
      isControlCommand,
      msteamsCfg: admittedMSTeamsCfg,
    } = admission;

    const pollVote = extractMSTeamsPollVote(activity);
    if (pollVote) {
      try {
        const poll = await pollStore.recordVote({
          pollId: pollVote.pollId,
          voterId: senderId,
          selections: pollVote.selections,
        });
        if (!poll) {
          log.debug?.("poll vote ignored (poll not found)", {
            pollId: pollVote.pollId,
          });
        }
      } catch (err) {
        log.error("failed to record poll vote", {
          pollId: pollVote.pollId,
          error: formatUnknownError(err),
        });
      }
      return;
    }

    const routingCore = getMSTeamsRuntime();
    const route = routingCore.channel.routing.resolveAgentRoute({
      cfg: currentCfg,
      channel: "msteams",
      accountId,
      teamId,
      peer: {
        kind: isDirectMessage ? "direct" : isChannel ? "channel" : "group",
        id: isDirectMessage ? senderId : conversationId,
      },
    });
    route.sessionKey = resolveMSTeamsRouteSessionKey({
      baseSessionKey: route.sessionKey,
      isChannel,
      conversationMessageId,
      replyToId: context.activity.replyToId,
    });

    let resolvedTeamAadGroupId =
      context.activity.channelData?.team?.aadGroupId?.trim() || undefined;
    const conversationTeamId = isChannel ? teamId : undefined;
    let teamGroupIdPromise: Promise<string | undefined> | undefined;
    const resolveTeamAadGroupId = async (
      deadline: MSTeamsRequestDeadline,
    ): Promise<string | undefined> => {
      if (!conversationTeamId) {
        return undefined;
      }
      teamGroupIdPromise ??= resolveTeamGroupId({
        conversationTeamId,
        aadGroupId: resolvedTeamAadGroupId,
        getTeamDetails: context.getTeamDetails,
        deadline,
      }).catch((err: unknown) => {
        log.debug?.("failed to resolve Teams AAD group ID", {
          teamId: conversationTeamId,
          error: formatUnknownError(err),
        });
        return undefined;
      });
      resolvedTeamAadGroupId = await teamGroupIdPromise;
      return resolvedTeamAadGroupId;
    };

    const threadRootId = facts.threadId;
    if (threadRootId && conversationHistories.get(conversationId)?.length) {
      const channel = { historyKey: conversationId, limit: historyLimit };
      const root = channelHistory
        .capture(channel)
        .find(({ entry }) => entry.messageId === threadRootId);
      if (root) {
        channelHistory.clear({ ...channel, capturedEntries: [root] });
        channelHistory.record({
          historyKey: facts.historyKey,
          limit: historyLimit,
          entry: root.entry,
        });
      }
    }

    const inboundLabel = isDirectMessage
      ? `Teams DM from ${senderName}`
      : `Teams message in ${conversationType} from ${senderName}`;

    const enqueuePrimaryMessageSystemEvent = () =>
      core.system.enqueueSystemEvent(inboundLabel, {
        sessionKey: route.sessionKey,
        contextKey: `msteams:message:${conversationId}:${activity.id ?? "unknown"}`,
      });

    const channelId = conversationId;
    const { teamConfig, channelConfig } = channelGate;
    const replyPolicy = resolveMSTeamsReplyPolicy({
      isDirectMessage,
      globalConfig: currentMSTeamsCfg,
      teamConfig,
      channelConfig,
    });
    const { requireMention, implicitMentionKinds } = resolveBotThreadMentionPolicy({
      isBotOwnedThread,
      requireMention: replyPolicy.requireMention,
      requireMentionInBotThreads: replyPolicy.requireMentionInBotThreads,
      implicitMentionKinds: params.implicitMentionKinds,
    });
    const { replyStyle } = replyPolicy;
    const mentionDecision = resolveInboundMentionDecision({
      facts: {
        canDetectMention: true,
        wasMentioned: params.wasMentioned,
        implicitMentionKinds,
      },
      policy: {
        isGroup: !isDirectMessage,
        requireMention,
        allowTextCommands,
        hasControlCommand: isControlCommand,
        commandAuthorized: commandAuthorized === true,
      },
    });

    const prepareHistory = (row: Message = params) => {
      const source = row.context.activity;
      const entry = {
        sender: senderName,
        body: row === params ? historyBody : row.text,
        timestamp: parseMSTeamsActivityTimestamp(source.timestamp)?.getTime(),
        messageId: source.id,
      };
      return edits.prepare({
        historyKey: facts.historyKey,
        senderId,
        scope: editScope(),
        parts: row.batch?.map((item) => ({
          messageId: item.context.activity.id,
          body: item.text,
        })),
        entry,
        edits: (row.batch ?? [row]).flatMap(
          (item) => item.historyEdits?.map(({ edit }) => edit) ?? [],
        ),
      });
    };

    if (!isDirectMessage) {
      const mentioned = mentionDecision.effectiveWasMentioned;
      if (requireMention && mentionDecision.shouldSkip) {
        log.debug?.("skipping message (mention required)", {
          teamId,
          channelId,
          requireMention,
          mentioned,
        });
        if (historyBody) {
          enqueuePrimaryMessageSystemEvent();
          const roots = isChannel && !threadRootId ? params.batch : undefined;
          for (const row of roots ?? [params]) {
            channelHistory.record({
              historyKey: facts.historyKey,
              limit: historyLimit,
              entry: prepareHistory(row),
            });
          }
        }
        return;
      }
    }
    const correctedBody = (params.batch ?? [params]).some((entry) => entry.historyEdits?.length)
      ? prepareHistory().body
      : rawBody;
    const content = await prepareMSTeamsInboundContent({
      entry: params,
      rawBody: correctedBody,
      advertisedMedia,
      htmlSummary,
      conversationType,
      conversationId,
      conversationMessageId,
      teamAadGroupId: resolvedTeamAadGroupId,
      resolveTeamAadGroupId,
      mediaMaxBytes,
      tokenProvider,
      mediaAllowHosts: currentMSTeamsCfg?.mediaAllowHosts,
      mediaAuthAllowHosts: currentMSTeamsCfg?.mediaAuthAllowHosts,
      graphMediaFallback: currentMSTeamsCfg?.graphMediaFallback,
      log,
    });
    if (!content) {
      return;
    }
    enqueuePrimaryMessageSystemEvent();

    const thread = await resolveMSTeamsThreadContext({
      route,
      threadRootId,
      hasLocalMessage: (id) =>
        params.batch?.some((item) => item.context.activity.id === id) ||
        edits.hasMessage(facts.historyKey, id),
      resolveTeamAadGroupId,
      context,
      tokenProvider,
      quoteInfo,
      isDirectMessage,
      isChannel,
      conversationId,
      contextVisibilityMode,
      groupPolicy,
      effectiveGroupAllowFrom,
      allowNameMatching,
      log,
    });

    const dispatchAccountPolicyCfg = readFullConfig();
    const dispatchCore = getMSTeamsRuntime();
    const { agentBody, inboundMedia } = content;
    const { teamAadGroupId, quoteBodyFull, quoteSenderId, quoteSenderName, threadContext } = thread;
    const teamsFrom = isDirectMessage
      ? `msteams:${senderId}`
      : isChannel
        ? `msteams:channel:${conversationId}`
        : `msteams:group:${conversationId}`;
    const teamsTo = isDirectMessage ? `user:${senderId}` : `conversation:${conversationId}`;
    const envelopeFrom = isDirectMessage ? senderName : conversationType;
    const buildEnvelope = await createChannelInboundEnvelopeBuilderAsync({
      cfg: currentCfg,
      route,
    });
    const body = buildEnvelope({
      channel: "Teams",
      from: envelopeFrom,
      timestamp,
      body: agentBody,
    });
    let combinedBody = body;
    const isRoomish = !isDirectMessage;
    const historyKey = isRoomish ? facts.historyKey : undefined;
    const capturedHistory =
      isRoomish && historyKey && historyLimit > 0
        ? channelHistory.capture({
            historyKey,
            limit: historyLimit,
          })
        : [];
    if (isRoomish && historyKey) {
      combinedBody = channelHistory.buildPendingContext({
        historyKey,
        limit: historyLimit,
        currentMessage: combinedBody,
        formatEntry: (entry) =>
          buildEnvelope({
            channel: "Teams",
            from: conversationType,
            timestamp: entry.timestamp,
            previousTimestamp: null,
            body: `${entry.sender}: ${entry.body}${entry.messageId ? ` [id:${entry.messageId}]` : ""}`,
          }),
      });
    }

    const inboundHistory =
      isRoomish && historyKey && historyLimit > 0
        ? channelHistory.buildInboundHistory({
            historyKey,
            limit: historyLimit,
          })
        : undefined;
    const includesSender = (ids: readonly string[]) =>
      ids.some(
        (id) =>
          contextVisibilityMode === "all" ||
          groupPolicy !== "allowlist" ||
          resolveAllowlistMatchSimple({ allowFrom: effectiveGroupAllowFrom, senderId: id }).allowed,
      );
    const pendingGroupHistory = historyKey
      ? edits.pendingGroupHistory(
          historyKey,
          historyLimit,
          inboundHistory,
          conversationHistories.get(historyKey),
          threadRootId ? includesSender : undefined,
        )
      : undefined;
    const commandBody = normalizeCommandBody(projectChannelCommandText(commandSource), {
      preserveArguments: true,
    });
    const quoteSenderAllowed =
      quoteInfo && quoteInfo.sender
        ? resolveInboundSupplementalSenderAllowed({
            isGroup: !isDirectMessage,
            groupPolicy,
            allowFrom: effectiveGroupAllowFrom,
            isSenderAllowed: (allowFrom) =>
              resolveAllowlistMatchSimple({
                allowFrom,
                senderId: quoteSenderId ?? "",
                senderName: quoteSenderName,
                allowNameMatching,
              }).allowed,
          })
        : true;
    const nativeChannelId =
      isChannel && teamAadGroupId ? `${teamAadGroupId}/${graphChannelId}` : undefined;
    const senderAccessCfg = route.accountId === accountId ? readConfig() : dispatchAccountPolicyCfg;
    const boundIngress = await resolveMSTeamsSenderAccess({
      cfg: senderAccessCfg,
      accountId: route.accountId,
      activity,
      hasControlCommand: admission.isControlCommand,
      conversationThreadId: facts.threadId,
      contextBinding: {
        agentId: route.agentId,
        sessionKey: route.sessionKey,
        ...(activity.id ? { messageId: activity.id } : {}),
        ...(nativeChannelId ? { nativeChannelId } : {}),
        inboundEventKind: "user_request",
      },
    });
    if (
      !boundIngress.senderAccess.allowed ||
      boundIngress.hasConflictingConversationScope ||
      boundIngress.msteamsCfg?.enabled === false ||
      boundIngress.commandAccess.shouldBlockControlCommand
    ) {
      log.info("dropping message (dispatch-time account authorization changed)");
      return;
    }
    const ctxPayload = dispatchCore.channel.inbound.buildContext({
      channelIngress: boundIngress.channelIngress,
      channel: "msteams",
      contextVisibility: contextVisibilityMode,
      supplemental: {
        channelStructuredContext: threadContext.length
          ? [
              {
                label: "Thread history",
                source: "msteams",
                type: "chat_window",
                sessionTranscriptMode: "preserve",
                payload: { order: "chronological", messages: threadContext },
              },
            ]
          : undefined,
        quote: quoteInfo
          ? {
              id: quoteInfo.id ?? activity.replyToId,
              body: quoteBodyFull ?? quoteInfo.body,
              sender: quoteInfo.sender,
              senderAllowed: quoteSenderAllowed,
              isQuote: true,
            }
          : undefined,
      },
      media: await toInboundMediaFactsWithMetadata(inboundMedia),
      messageId: activity.id,
      timestamp: timestamp?.getTime() ?? Date.now(),
      from: teamsFrom,
      sender: {
        id: senderId,
        name: senderName,
      },
      conversation: {
        kind: isDirectMessage ? "direct" : isChannel ? "channel" : "group",
        id: conversationId,
        label: envelopeFrom,
        spaceId: teamId,
        nativeChannelId,
      },
      route: {
        agentId: route.agentId,
        dmScope: route.dmScope,
        accountId: route.accountId,
        routeSessionKey: route.sessionKey,
      },
      reply: {
        to: teamsTo,
        originatingTo: `conversation:${conversationId}`,
        messageThreadId: facts.threadId,
        replyToId: activity.replyToId,
        nativeChannelId,
      },
      message: {
        body: combinedBody,
        bodyForAgent: agentBody,
        inboundHistory,
        rawBody,
        commandBody,
      },
      channelContext: { chat: { commandSource, commandInvocationText: text } },
      sessionTranscript: { historyLimit: isRoomish ? historyLimit : 0 },
      access: {
        mentions: {
          canDetectMention: !isDirectMessage,
          wasMentioned: isDirectMessage || mentionDecision.effectiveWasMentioned,
        },
        commands: {
          authorized: commandAuthorized === true,
        },
      },
      extra: {
        SenderTimeZone: isDirectMessage ? undefined : conversationRef.timezone,
        GroupSubject: !isDirectMessage ? conversationType : undefined,
        ReplyToIsQuote: quoteInfo ? true : undefined,
      },
    });

    const { dispatcherOptions, delivery, replyOptions } = createMSTeamsReplyDispatcher({
      cfg: currentCfg,
      agentId: route.agentId,
      sessionKey: route.sessionKey,
      accountId: route.accountId,
      log,
      app,
      conversationRef,
      context,
      replyStyle,
      textLimit,
      onSentMessageIds: (ids) => {
        for (const id of ids) {
          recordMSTeamsSentMessage(conversationId, id, { accountId: route.accountId });
        }
      },
      tokenProvider,
      sharePointSiteId: admittedMSTeamsCfg?.sharePointSiteId,
    });

    try {
      await dispatchCore.channel.inbound.run({
        channel: "msteams",
        accountId: route.accountId,
        raw: context,
        adapter: {
          ingest: () => ({
            id: activity.id ?? `${teamsFrom}:${Date.now()}`,
            timestamp: timestamp?.getTime(),
            rawText: rawBody,
            textForAgent: agentBody,
            textForCommands: commandBody,
            raw: activity,
          }),
          resolveTurn: () => ({
            cfg: currentCfg,
            channel: "msteams",
            accountId: route.accountId,
            route: { agentId: route.agentId, sessionKey: route.sessionKey },
            ctxPayload,
            record: {
              onRecordError: (err) => {
                logVerboseMessage(
                  `msteams: failed updating session meta: ${formatUnknownError(err)}`,
                );
              },
            },
            history: {
              isGroup: isRoomish,
              historyKey,
              historyMap: conversationHistories,
              capturedEntries: capturedHistory,
              limit: historyLimit,
            },
            dispatcherOptions,
            delivery,
            replyOptions: {
              ...replyOptions,
              pendingGroupHistory,
              ...(facts.turnAdoptionLifecycle
                ? bindIngressLifecycleToReplyOptions(facts.turnAdoptionLifecycle)
                : {}),
            },
          }),
        },
      });
    } catch (err) {
      runtime.error(`msteams dispatch failed: ${formatUnknownError(err)}`);
      if (facts.turnAdoptionLifecycle) {
        throw err;
      }
      try {
        await context.sendActivity("⚠️ Something went wrong. Please try again.");
      } catch {}
    }
  };

  const activityKey = (activity: MSTeamsTurnContext["activity"]) => {
    const { conversationId, threadId, conversationType } = resolveMSTeamsConversation(activity);
    const senderId = activity.from?.aadObjectId ?? activity.from?.id;
    if (!senderId || !conversationId) {
      return null;
    }
    return JSON.stringify([
      "msteams",
      appId,
      conversationId,
      threadId ?? null,
      senderId,
      activity.channelData?.tenant?.id ?? activity.conversation?.tenantId,
      conversationType,
    ]);
  };

  const buildDebounceKey = (entry: MSTeamsDebounceEntry) => activityKey(entry.context.activity);
  const inboundDebouncer = core.channel.debounce.createInboundDebouncer<DebounceEntry>({
    debounceMs: resolveDebounceMs(),
    resolveDebounceMs,
    buildKey: buildDebounceKey,
    shouldDebounce: (entry) => {
      if (!entry.text.trim()) {
        return false;
      }
      if (entry.attachments.length > 0) {
        return false;
      }
      return !core.channel.commands.isControlCommandMessage(
        projectChannelCommandText(entry.commandSource),
        cfg,
      );
    },
    onFlush: (entries, createFlush) => {
      for (const entry of entries) {
        pending.delete(entry);
      }
      const last = entries.at(-1);
      const { lifecycle, settle, cancel } = fanInChannelIngressLifecycles(
        entries.flatMap((entry) => [
          entry.turnAdoptionLifecycle,
          ...(entry.historyEdits?.map((edit) => edit.lifecycle) ?? []),
        ]),
      );
      return createFlush({
        lifecycle,
        dispatch: async (admissionLifecycle) => {
          if (admissionLifecycle.abortSignal.aborted) {
            await cancel();
            return;
          }
          if (!last) {
            return;
          }
          try {
            if (entries.length === 1) {
              await handleTeamsMessageNow({ ...last, turnAdoptionLifecycle: admissionLifecycle });
            } else {
              const combinedCommandSource = joinChannelCommandSources(
                entries.map((entry) => entry.commandSource).filter((source) => source.text),
                "\n",
              );
              const combinedText = combinedCommandSource.text;
              if (combinedText.trim()) {
                const combinedRawText = entries
                  .map((entry) => entry.rawText)
                  .filter(Boolean)
                  .join("\n");
                const wasMentioned = entries.some((entry) => entry.wasMentioned);
                const implicitMentionKinds = entries.flatMap((entry) => entry.implicitMentionKinds);
                await handleTeamsMessageNow({
                  context: last.context,
                  batch: entries,
                  rawText: combinedRawText,
                  text: combinedText,
                  commandSource: combinedCommandSource,
                  attachments: [],
                  wasMentioned,
                  implicitMentionKinds,
                  turnAdoptionLifecycle: admissionLifecycle,
                });
              }
            }
            await settle();
          } catch (err) {
            await admissionLifecycle.onAbandoned();
            throw err;
          }
        },
      });
    },
    onError: (err) => {
      runtime.error(`msteams debounce flush failed: ${formatUnknownError(err)}`);
    },
  });

  return async function handleTeamsMessage(
    context: MSTeamsTurnContext,
    turnAdoptionLifecycle?: MSTeamsIngressLifecycle,
  ): Promise<MSTeamsIngressDispatchResult | void> {
    const entry = await prepareMSTeamsDebounceEntry({
      context,
      accountId,
      turnAdoptionLifecycle,
    });
    if (context.activity.type === "messageUpdate") {
      return await handleTeamsMessageNow(entry);
    }
    if (
      turnAdoptionLifecycle?.isBatchOpen &&
      (!turnAdoptionLifecycle.isBatchOpen() || !inboundDebouncer.shouldBuffer(entry))
    ) {
      return { kind: "pending" };
    }
    pending.add(entry);
    try {
      await inboundDebouncer.enqueue(entry);
    } catch (error) {
      pending.delete(entry);
      throw error;
    }
    if (!turnAdoptionLifecycle) {
      return;
    }
    if (
      !turnAdoptionLifecycle.isBatchOpen &&
      !context.activity.value &&
      supportsEdits(context.activity)
    ) {
      turnAdoptionLifecycle.onDeferred((candidate, next) => {
        try {
          const activity = parseClaimedActivity(candidate.payload);
          if (activity.type === "messageUpdate" && activity.id) {
            const scope = resolveMSTeamsConversation(activity);
            return (
              (next && pending.has(entry)) ||
              edits.hasMessage(scope.historyKey, activity.id) ||
              (scope.isChannel &&
                !scope.threadId &&
                edits.hasMessage(
                  teamsHistoryKey(scope.conversationId, activity.id),
                  activity.id,
                )) ||
              Array.from(pending).some(
                (item) =>
                  item.context.activity.id === activity.id &&
                  buildDebounceKey(item) === activityKey(activity),
              )
            );
          }
          if (
            !pending.has(entry) ||
            !next ||
            activity.type !== "message" ||
            activity.value ||
            activity.attachments?.length ||
            !activity.text?.trim() ||
            activityKey(activity) !== buildDebounceKey(entry) ||
            resolveDebounceMs() <= 0
          ) {
            return false;
          }
          const command = normalizeMSTeamsCommandSource(activity.text.trim(), activity);
          return (
            Boolean(command.text.trim()) &&
            !core.channel.commands.isControlCommandMessage(projectChannelCommandText(command), cfg)
          );
        } catch {
          return false;
        }
      });
    }
    return { kind: "deferred" };
  };
}
