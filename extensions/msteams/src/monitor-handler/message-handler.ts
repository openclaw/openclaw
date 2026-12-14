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
import { createRuntimeConfigReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { resolveMSTeamsAccountConfig } from "../accounts.js";
import { formatUnknownError } from "../errors.js";
import {
  extractMSTeamsConversationMessageId,
  normalizeMSTeamsConversationId,
  parseMSTeamsActivityTimestamp,
} from "../inbound.js";
import type { MSTeamsMessageHandlerDeps } from "../monitor-handler.types.js";
import type { MSTeamsIngressLifecycle } from "../msteams-ingress.js";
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
    editable: true,
  });
  type DebounceEntry = MSTeamsDebounceEntry & {
    historyEdits?: Array<{
      edit: Parameters<typeof channelHistory.edit>[0];
      lifecycle?: MSTeamsIngressLifecycle;
    }>;
  };
  const readFullConfig = createRuntimeConfigReader(accountPolicyCfg);
  const readConfig = deps.readConfig ?? createMSTeamsHandlerConfigReader(deps);
  const resolveDebounceMs = () =>
    core.channel.debounce.resolveInboundDebounceMs({ cfg: readConfig(), channel: "msteams" });

  const handleTeamsMessageNow = async (
    params: DebounceEntry & { batch?: DebounceEntry[] },
  ): Promise<{ kind: "deferred" } | void> => {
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
        !historyLimit ||
        !messageId ||
        !conversationId ||
        typeof activity.text !== "string" ||
        (!isChannel && conversationType.toLowerCase() !== "groupchat")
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
      const key = buildDebounceKey(params);
      if (key) {
        if (!inboundDebouncer.flushMatching || !inboundDebouncer.updatePendingMatching) {
          throw new Error("Teams edits require matching inbound debounce support");
        }
        const matches = (pending: DebounceEntry) =>
          pending.context.activity.id === messageId && senderIdFor(pending) === senderId;
        if (
          inboundDebouncer.updatePendingMatching(key, matches, (pending) => {
            (pending.historyEdits ??= []).push({ edit, lifecycle: params.turnAdoptionLifecycle });
          })
        ) {
          return { kind: "deferred" } as const;
        }
        await inboundDebouncer.flushMatching(key, matches);
      }
      channelHistory.edit(edit);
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

    const threadRootId = conversationMessageId ?? context.activity.replyToId;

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

    const recordHistory = (target = channelHistory) => {
      const entry = {
        sender: senderName,
        body: historyBody,
        timestamp: timestamp?.getTime(),
        messageId: activity.id,
      };
      target.recordEditable({
        historyKey: facts.historyKey,
        limit: historyLimit,
        senderId,
        scope: editScope(),
        parts: params.batch?.map((item) => ({
          messageId: item.context.activity.id,
          body: item.text,
        })),
        entry,
      });
      for (const item of params.batch ?? [params]) {
        for (const { edit } of item.historyEdits ?? []) {
          target.edit(edit);
        }
      }
      return entry.body;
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
          recordHistory();
        }
        return;
      }
    }
    const correctedBody = (params.batch ?? [params]).some((entry) => entry.historyEdits?.length)
      ? recordHistory(
          createChannelHistoryWindow({
            historyMap: new Map<string, HistoryEntry[]>(),
            editable: true,
          }),
        )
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
        ? createChannelHistoryWindow({ historyMap: conversationHistories }).capture({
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

  const senderIdFor = (entry: MSTeamsDebounceEntry) =>
    entry.context.activity.from?.aadObjectId ?? entry.context.activity.from?.id ?? "";

  const buildDebounceKey = (entry: MSTeamsDebounceEntry) => {
    const activity = entry.context.activity;
    const rawConversationId = activity.conversation?.id ?? "";
    const conversationId = normalizeMSTeamsConversationId(rawConversationId);
    const threadId =
      activity.conversation?.conversationType === "channel"
        ? (extractMSTeamsConversationMessageId(rawConversationId) ?? activity.replyToId)
        : undefined;
    const senderId = senderIdFor(entry);
    if (!senderId || !conversationId) {
      return null;
    }
    return JSON.stringify(["msteams", appId, conversationId, threadId ?? null]);
  };

  const inboundDebouncer = core.channel.debounce.createInboundDebouncer<DebounceEntry>({
    debounceMs: resolveDebounceMs(),
    resolveDebounceMs,
    buildKey: buildDebounceKey,
    canAppend: (entry, pending) => {
      const last = pending.at(-1);
      return !last || senderIdFor(last) === senderIdFor(entry);
    },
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
  ) {
    const entry = await prepareMSTeamsDebounceEntry({
      context,
      accountId,
      turnAdoptionLifecycle,
    });
    if (context.activity.type === "messageUpdate") {
      return await handleTeamsMessageNow(entry);
    }
    await inboundDebouncer.enqueue(entry);
    if (turnAdoptionLifecycle) {
      return { kind: "deferred" } as const;
    }
    return undefined;
  };
}
