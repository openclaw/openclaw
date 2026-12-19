import { formatInboundEnvelope } from "openclaw/plugin-sdk/channel-inbound";
import { runTasksWithConcurrency } from "openclaw/plugin-sdk/concurrency-runtime";
import type { ContextVisibilityMode, OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { formatChannelMediaLimitExceeded } from "openclaw/plugin-sdk/media-store";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import {
  filterSupplementalContextItems,
  shouldIncludeSupplementalContext,
} from "openclaw/plugin-sdk/security-runtime";
import {
  readSessionUpdatedAtAsync,
  resolveChannelResetConfig,
} from "openclaw/plugin-sdk/session-store-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import type { ResolvedSlackAccount } from "../../accounts.js";
import type { SlackMessageEvent } from "../../types.js";
import { resolveSlackUserAllowed } from "../allow-list.js";
import type { SlackMonitorContext } from "../context.js";
import type { SlackEventScope } from "../event-scope.js";
import type { SlackMediaResult } from "../media-types.js";
import { resolveSlackThreadHistory, type SlackThreadStarter } from "../thread.js";
import { formatSlackUnavailableMedia, resolveSlackUserMentions } from "./prepare-content.js";
import { createSlackHistoryMediaResolver } from "./prepare-room-history.js";
import { isSlackThreadAuthorCurrentBot } from "./prepare-thread-context-root.js";
import { watchSlackRoomHistory } from "./room-history-edits.js";
import { resolveSlackTimestampMs } from "./timestamp.js";

const loadSlackMediaModule = createLazyRuntimeModule(() => import("../media.js"));

const SLACK_THREAD_CONTEXT_USER_LOOKUP_CONCURRENCY = 4;

function formatSlackThreadLabelSnippet(text: string): string {
  return truncateUtf16Safe(text.replace(/\s+/g, " "), 80);
}

type SlackSessionResetFreshness =
  | {
      state: "missing";
      entry: undefined;
    }
  | {
      state: "fresh" | "stale";
      entry: {
        lastInteractionAt?: number;
        updatedAt?: number;
      };
    };

type SlackSessionFreshnessRuntime = {
  session?: {
    resolveEntryResetFreshnessAsync?: (params: {
      agentId: string;
      storePath?: string;
      sessionKey: string;
      sessionCfg?: OpenClawConfig["session"];
      resetType: "thread";
      resetOverride?: ReturnType<typeof resolveChannelResetConfig>;
    }) => Promise<SlackSessionResetFreshness>;
  };
};

export async function resolveSlackThreadContextData(params: {
  ctx: SlackMonitorContext;
  agentId: string;
  account: ResolvedSlackAccount;
  message: SlackMessageEvent;
  isGroupDm: boolean;
  isThreadReply: boolean;
  threadTs: string | undefined;
  threadStarter: SlackThreadStarter | null;
  roomLabel: string;
  storePath: string;
  sessionKey: string;
  forceInitialHistory?: boolean;
  sessionContext?: { initial: boolean; missing: boolean; outboundOnly: boolean };
  retainedHistory?: readonly SlackThreadStarter[];
  starterMediaContext?: Pick<
    Parameters<typeof formatSlackUnavailableMedia>[0],
    "files" | "unavailableMediaCount"
  >;
  allowFromLower: string[];
  allowNameMatching: boolean;
  contextVisibilityMode: ContextVisibilityMode;
  envelopeOptions: ReturnType<
    typeof import("openclaw/plugin-sdk/channel-inbound").resolveEnvelopeFormatOptions
  >;
  effectiveDirectMedia: SlackMediaResult[] | null;
  eventScope?: SlackEventScope;
  historyLimit?: number;
  excludedMessageIds?: ReadonlySet<string>;
  assertHistoryCurrent?: () => void;
  abortSignal?: AbortSignal;
}) {
  const botIdentity = {
    botUserId: params.ctx.botUserId,
    botId: params.ctx.botId,
  };
  const isCurrentBotAuthor = (author: { userId?: string; botId?: string }): boolean =>
    isSlackThreadAuthorCurrentBot({ identity: botIdentity, author });
  const resolveThreadUserMap = async (messages: SlackThreadStarter[]) => {
    const uniqueUserIds = new Set<string>();
    for (const message of messages) {
      if (message.userId && !isCurrentBotAuthor(message)) {
        uniqueUserIds.add(message.userId);
      }
    }
    const { results } = await runTasksWithConcurrency({
      tasks: Array.from(uniqueUserIds, (id) => async () => {
        const user = await params.ctx.resolveUserName(id, params.eventScope);
        return user ? ([id, user] as const) : null;
      }),
      limit: SLACK_THREAD_CONTEXT_USER_LOOKUP_CONCURRENCY,
    });
    return new Map(results.flatMap((result) => (result ? [result] : [])));
  };

  let shouldRefreshThreadStarter = false;
  let threadStarterBody: string | undefined;
  let threadHistoryBody: string | undefined;
  let threadHistoryBodyForReusedSession: string | undefined;
  const threadHistoryMedia: SlackMediaResult[] = [];
  let retainedHistory: SlackThreadStarter[] = [];
  let threadLabel: string | undefined;
  let threadStarterMedia: SlackMediaResult[] | null = null;
  let starterMediaContext = params.starterMediaContext;
  const threadSessionFreshness =
    !params.sessionContext && params.isThreadReply && params.threadTs
      ? await (
          params.ctx.channelRuntime as SlackSessionFreshnessRuntime | undefined
        )?.session?.resolveEntryResetFreshnessAsync?.({
          agentId: params.agentId,
          storePath: params.storePath,
          sessionKey: params.sessionKey,
          sessionCfg: params.ctx.cfg.session,
          resetType: "thread",
          resetOverride: resolveChannelResetConfig({
            sessionCfg: params.ctx.cfg.session,
            channel: "slack",
          }),
        })
      : undefined;
  params.assertHistoryCurrent?.();
  const threadSessionPreviousTimestamp =
    !params.sessionContext && params.isThreadReply && params.threadTs && !threadSessionFreshness
      ? await readSessionUpdatedAtAsync({
          storePath: params.storePath,
          sessionKey: params.sessionKey,
        })
      : undefined;
  const isMissingThreadSession =
    params.sessionContext?.missing ??
    (threadSessionFreshness
      ? threadSessionFreshness.state === "missing"
      : threadSessionPreviousTimestamp === undefined);
  const isOutboundOnlyThreadSession =
    params.sessionContext?.outboundOnly ??
    (threadSessionFreshness !== undefined &&
      threadSessionFreshness.state !== "missing" &&
      threadSessionFreshness.entry.lastInteractionAt === undefined &&
      threadSessionFreshness.entry.updatedAt !== 0);
  const shouldSeedInitialThreadContext =
    params.sessionContext?.initial ??
    Boolean(
      params.isThreadReply &&
      params.threadTs &&
      (threadSessionFreshness
        ? threadSessionFreshness.state !== "fresh" || isOutboundOnlyThreadSession
        : threadSessionPreviousTimestamp === undefined),
    );
  const shouldLoadInitialThreadHistory =
    shouldSeedInitialThreadContext || params.forceInitialHistory === true;

  const readThreadContextData = () => ({
    sessionContext: {
      initial: shouldSeedInitialThreadContext,
      missing: isMissingThreadSession,
      outboundOnly: isOutboundOnlyThreadSession,
    },
    shouldRefreshThreadStarter,
    threadStarterBody,
    threadHistoryBody,
    threadHistoryBodyForReusedSession,
    threadHistoryMedia,
    retainedHistory,
    shouldSeedInitialThreadContext,
    threadLabel,
    threadStarterMedia,
    starterMediaContext,
  });

  if (!params.isThreadReply || !params.threadTs) {
    return readThreadContextData();
  }

  const starter = params.threadStarter;
  const starterSenderName =
    params.allowNameMatching && params.allowFromLower.length > 0 && starter?.userId
      ? (await params.ctx.resolveUserName(starter.userId, params.eventScope))?.name
      : undefined;
  params.assertHistoryCurrent?.();
  const starterIsCurrentBot = Boolean(starter && isCurrentBotAuthor(starter));
  const starterAllowed =
    !starter ||
    (!starterIsCurrentBot &&
      resolveSlackUserAllowed({
        allowList: params.allowFromLower,
        teamId: params.eventScope?.teamId ?? params.ctx.teamId,
        allowNameMatching: params.allowNameMatching,
        userId: starter.userId ?? starter.botId,
        userName: starterSenderName,
      }));
  const includeStarterContext =
    !starter ||
    (!starterIsCurrentBot &&
      shouldIncludeSupplementalContext({
        mode: params.contextVisibilityMode,
        kind: "thread",
        senderAllowed: starterAllowed,
      }));

  shouldRefreshThreadStarter =
    includeStarterContext || (starterIsCurrentBot && shouldSeedInitialThreadContext);

  if (starter?.text && includeStarterContext) {
    threadStarterBody = starter.text;
    const snippet = formatSlackThreadLabelSnippet(starter.text);
    threadLabel = `Slack thread ${params.roomLabel}${snippet ? `: ${snippet}` : ""}`;
    if (
      shouldSeedInitialThreadContext &&
      !params.effectiveDirectMedia &&
      (starter.files?.length || starter.attachments?.length)
    ) {
      const { resolveSlackAttachmentContent } = await loadSlackMediaModule();
      params.assertHistoryCurrent?.();
      const attachmentContent = await resolveSlackAttachmentContent({
        files: starter.files,
        attachments: starter.attachments,
        client: params.eventScope?.client ?? params.ctx.app.client,
        token: params.ctx.botToken,
        maxBytes: params.ctx.mediaLimit.maxBytes,
        overLimitReason: formatChannelMediaLimitExceeded(params.ctx.mediaLimit),
        assertCurrent: params.assertHistoryCurrent,
        abortSignal: params.abortSignal,
      });
      params.assertHistoryCurrent?.();
      threadStarterMedia = attachmentContent?.media.length ? attachmentContent.media : null;
      starterMediaContext = attachmentContent ?? undefined;
    }
    if (starterMediaContext) {
      threadStarterBody = formatSlackUnavailableMedia({
        ...starterMediaContext,
        body: threadStarterBody,
        prependUnavailable: true,
      });
    }
  } else {
    threadLabel = `Slack thread ${params.roomLabel}`;
  }

  const includeBotStarterAsRootContext = Boolean(
    starter?.text && starterIsCurrentBot && shouldSeedInitialThreadContext,
  );

  if (starter?.text && starterIsCurrentBot && !includeBotStarterAsRootContext) {
    logVerbose("slack: omitted current-bot thread starter from context");
  } else if (starter?.text && !includeStarterContext && !starterIsCurrentBot) {
    logVerbose(
      `slack: omitted thread starter from context (mode=${params.contextVisibilityMode}, sender_allowed=${starterAllowed ? "yes" : "no"})`,
    );
  } else if (includeBotStarterAsRootContext) {
    const snippet = formatSlackThreadLabelSnippet(starter?.text ?? "").trim();
    threadLabel = `Slack thread ${params.roomLabel}${snippet ? ` (assistant root): ${snippet}` : ""}`;
  }

  const threadInitialHistoryLimit = Math.min(
    params.account.config?.thread?.initialHistoryLimit ?? 20,
    params.historyLimit ?? Number.POSITIVE_INFINITY,
  );

  const includeRoomBotRoot = params.historyLimit !== undefined && includeBotStarterAsRootContext;
  if (shouldLoadInitialThreadHistory && (threadInitialHistoryLimit > 0 || includeRoomBotRoot)) {
    using edits = watchSlackRoomHistory(
      params.ctx,
      params.message.channel,
      params.eventScope,
      params.abortSignal,
    );
    const currentBotRootTs = starter?.ts ?? params.threadTs;
    const retainCurrentBotHistory =
      params.isGroupDm && (isMissingThreadSession || isOutboundOnlyThreadSession);
    const includeHistoryAuthor = (entry: SlackThreadStarter) =>
      !isCurrentBotAuthor(entry) ||
      retainCurrentBotHistory ||
      (includeBotStarterAsRootContext && entry.ts === currentBotRootTs);
    const selectCandidates = (messages: readonly SlackThreadStarter[]) =>
      edits.select(
        [...(params.retainedHistory ?? []), ...messages]
          .filter(includeHistoryAuthor)
          .map(edits.entryFor),
      );
    const clearSelection = () => edits.select([]);
    params.assertHistoryCurrent?.();
    selectCandidates([]);
    let historyOmitted = false;
    let canRetainHistory = false;
    let threadHistory = await resolveSlackThreadHistory({
      channelId: params.message.channel,
      threadTs: params.threadTs,
      client: params.eventScope?.client ?? params.ctx.app.client,
      currentMessageTs: params.message.ts,
      limit: threadInitialHistoryLimit,
      excludedMessageIds: params.excludedMessageIds,
      assertCurrent: params.assertHistoryCurrent,
      onRetained: selectCandidates,
      onOmission: (reason, recoverable) => {
        clearSelection();
        historyOmitted = true;
        canRetainHistory = recoverable;
        params.ctx.logger.warn(
          {
            channelId: params.message.channel,
            threadTs: params.threadTs,
            teamId: params.eventScope?.teamId ?? params.ctx.teamId,
            accountId: params.account.accountId,
            reason,
          },
          "Slack automatic thread history omitted",
        );
      },
    });
    params.assertHistoryCurrent?.();
    if (canRetainHistory && params.retainedHistory) {
      threadHistory = params.retainedHistory.flatMap((entry) => {
        if (entry.ts !== currentBotRootTs) {
          return [entry];
        }
        return starter ? [{ ...starter, ts: currentBotRootTs }] : [];
      });
    }
    if (historyOmitted && !includeRoomBotRoot && threadHistory.length === 0) {
      return readThreadContextData();
    }

    const enrichedStarter = threadStarterBody && threadStarterBody !== starter?.text;
    const includeRoomStarter =
      params.historyLimit !== undefined &&
      threadStarterBody &&
      threadHistory.length > 0 &&
      !params.excludedMessageIds?.has(currentBotRootTs);
    const rootContext =
      starter && (includeBotStarterAsRootContext || enrichedStarter || includeRoomStarter)
        ? { ...starter, ts: currentBotRootTs }
        : null;
    const threadHistoryWithRoot =
      rootContext && !threadHistory.some((entry) => entry.ts === currentBotRootTs)
        ? [
            rootContext,
            ...(enrichedStarter && threadHistory.length >= threadInitialHistoryLimit
              ? threadHistory.slice(1)
              : threadHistory),
          ]
        : threadHistory;

    if (threadHistoryWithRoot.length > 0) {
      const threadHistoryWithoutCurrentBot = threadHistoryWithRoot.filter(includeHistoryAuthor);
      if (!historyOmitted) {
        selectCandidates(threadHistoryWithoutCurrentBot);
      }
      const omittedCurrentBotHistoryCount =
        threadHistoryWithRoot.length - threadHistoryWithoutCurrentBot.length;

      const userMapForFilter =
        params.contextVisibilityMode !== "all" &&
        params.allowNameMatching &&
        params.allowFromLower.length > 0
          ? await resolveThreadUserMap(threadHistoryWithoutCurrentBot)
          : undefined;
      params.assertHistoryCurrent?.();
      const { items: visibleThreadHistory, omitted: omittedHistoryCount } =
        params.contextVisibilityMode === "all"
          ? { items: threadHistoryWithoutCurrentBot, omitted: 0 }
          : filterSupplementalContextItems({
              items: threadHistoryWithoutCurrentBot,
              mode: params.contextVisibilityMode,
              kind: "thread",
              isSenderAllowed: (historyMsg) => {
                if (isCurrentBotAuthor(historyMsg)) {
                  return true;
                }
                const msgUser = historyMsg.userId ? userMapForFilter?.get(historyMsg.userId) : null;
                return resolveSlackUserAllowed({
                  allowList: params.allowFromLower,
                  teamId: params.eventScope?.teamId ?? params.ctx.teamId,
                  allowNameMatching: params.allowNameMatching,
                  userId: historyMsg.userId ?? historyMsg.botId,
                  userName: msgUser?.name,
                });
              },
            });
      if (!historyOmitted) {
        edits.select(visibleThreadHistory.map(edits.entryFor));
      }
      const historyBody = (entry: SlackThreadStarter) =>
        entry.ts === currentBotRootTs && threadStarterBody
          ? threadStarterBody
          : edits.snapshot(entry).text;
      const userMap = userMapForFilter ?? (await resolveThreadUserMap(visibleThreadHistory));
      params.assertHistoryCurrent?.();
      if (omittedHistoryCount > 0 || omittedCurrentBotHistoryCount > 0) {
        logVerbose(
          `slack: omitted ${omittedHistoryCount + omittedCurrentBotHistoryCount} thread message(s) from context (mode=${params.contextVisibilityMode})`,
        );
      }

      const resolveHistoryMedia =
        params.historyLimit !== undefined &&
        params.ctx.threadHistoryScope === "thread" &&
        !params.effectiveDirectMedia &&
        !threadStarterMedia
          ? createSlackHistoryMediaResolver({
              ctx: params.ctx,
              eventScope: params.eventScope,
              assertCurrent: params.assertHistoryCurrent,
              abortSignal: params.abortSignal,
            })
          : undefined;
      if (resolveHistoryMedia) {
        for (const historyMsg of visibleThreadHistory) {
          if (historyMsg.ts !== currentBotRootTs) {
            threadHistoryMedia.push(...(await resolveHistoryMedia(historyMsg)));
          }
        }
      }
      let remainingMessageIds: Set<string | undefined> | undefined;
      if (params.forceInitialHistory && visibleThreadHistory.length > 0) {
        const { filterAnsweredChannelHistory } =
          await import("openclaw/plugin-sdk/session-transcript-runtime");
        const history = [];
        const snapshot = visibleThreadHistory.map((entry) => ({ entry, body: historyBody(entry) }));
        for (const { entry, body } of snapshot) {
          const { render } = await resolveSlackUserMentions([body], (id) =>
            params.ctx.resolveUserName(id, params.eventScope),
          );
          history.push({
            sender: entry.userId ?? entry.botId ?? "",
            messageId: entry.ts,
            timestamp: resolveSlackTimestampMs(entry.ts),
            body: render(body),
          });
        }
        const remaining = await filterAnsweredChannelHistory({
          agentId: params.agentId,
          sessionKey: params.sessionKey,
          storePath: params.storePath,
          history,
        });
        remainingMessageIds = new Set(remaining.map((entry) => entry.messageId));
        for (const { entry, body } of snapshot) {
          if (historyBody(entry) !== body) {
            remainingMessageIds.add(entry.ts);
          }
        }
      }
      params.assertHistoryCurrent?.();
      retainedHistory = (
        canRetainHistory && params.retainedHistory ? params.retainedHistory : visibleThreadHistory
      ).map(edits.snapshot);
      const historyParts: string[] = [];
      const reusedHistoryParts: string[] = [];
      for (const historyMsg of visibleThreadHistory) {
        const msgUser = historyMsg.userId ? userMap.get(historyMsg.userId) : null;
        const isCurrentBot = isCurrentBotAuthor(historyMsg);
        const role = isCurrentBot || historyMsg.botId ? "assistant" : "user";
        const msgSenderName = isCurrentBot
          ? "Bot (this assistant)"
          : (msgUser?.name ?? (historyMsg.botId ? `Bot (${historyMsg.botId})` : "Unknown"));
        const msgWithId = `${historyBody(historyMsg)}\n[slack message id: ${historyMsg.ts ?? "unknown"} channel: ${params.message.channel}]`;
        const formatted = formatInboundEnvelope({
          channel: "Slack",
          from: `${msgSenderName} (${role})`,
          timestamp: resolveSlackTimestampMs(historyMsg.ts),
          body: msgWithId,
          chatType: "channel",
          envelope: params.envelopeOptions,
        });
        historyParts.push(formatted);
        if (
          historyMsg.files?.length ||
          historyMsg.attachments?.length ||
          remainingMessageIds?.has(historyMsg.ts)
        ) {
          reusedHistoryParts.push(formatted);
        }
      }
      if (historyParts.length > 0) {
        threadHistoryBody = historyParts.join("\n\n");
        if (remainingMessageIds && reusedHistoryParts.length < historyParts.length) {
          threadHistoryBodyForReusedSession = reusedHistoryParts.join("\n\n");
        }
      }
    }
  }

  return readThreadContextData();
}
