import { WebClient } from "@slack/web-api";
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
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
import type { ResolvedSlackAccount } from "../../accounts.js";
import { resolveSlackLookupClientOptions, SLACK_READ_TIMEOUT_MS } from "../../client-options.js";
import type { SlackMessageEvent } from "../../types.js";
import { resolveSlackUserAllowed } from "../allow-list.js";
import type { SlackMonitorContext } from "../context.js";
import type { SlackEventScope } from "../event-scope.js";
import type { SlackMediaResult } from "../media-types.js";
import { resolveSlackThreadHistory, type SlackThreadStarter } from "../thread.js";
import { formatSlackUnavailableMedia, resolveSlackUserMentions } from "./prepare-content.js";
import { createSlackHistoryMediaResolver } from "./prepare-room-history.js";
import { isSlackThreadAuthorCurrentBot } from "./prepare-thread-context-root.js";
import { resolveSlackTimestampMs } from "./timestamp.js";

const loadSlackMediaModule = createLazyRuntimeModule(() => import("../media.js"));

const SLACK_THREAD_CONTEXT_USER_LOOKUP_CONCURRENCY = 4;

function formatSlackThreadLabelSnippet(text: string): string {
  return truncateUtf16Safe(text.replace(/\s+/g, " "), 80);
}

export function formatSlackThreadLabel(roomLabel: string, body: string) {
  const snippet = formatSlackThreadLabelSnippet(body);
  return `Slack thread ${roomLabel}${snippet ? `: ${snippet}` : ""}`;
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
  sessionStartedAt?: number;
  forceInitialHistory?: boolean;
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

  let threadStarterBody: string | undefined;
  let threadHistoryBody: string | undefined;
  let threadHistoryBodyForReusedSession: string | undefined;
  let renderQueuedHistory:
    | ((starter: string | null | undefined, signal: AbortSignal) => Promise<string | null>)
    | undefined;
  const threadHistoryMedia: SlackMediaResult[] = [];
  let threadLabel: string | undefined;
  let threadStarterMedia: SlackMediaResult[] | null = null;
  const threadSessionFreshness =
    params.isThreadReply && params.threadTs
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
    params.isThreadReply && params.threadTs && !threadSessionFreshness
      ? await readSessionUpdatedAtAsync({
          storePath: params.storePath,
          sessionKey: params.sessionKey,
        })
      : undefined;
  const isMissingThreadSession = threadSessionFreshness
    ? threadSessionFreshness.state === "missing"
    : threadSessionPreviousTimestamp === undefined;
  const isOutboundOnlyThreadSession =
    threadSessionFreshness !== undefined &&
    threadSessionFreshness.state !== "missing" &&
    threadSessionFreshness.entry.lastInteractionAt === undefined &&
    threadSessionFreshness.entry.updatedAt !== 0;
  const shouldSeedInitialThreadContext = Boolean(
    params.isThreadReply &&
    params.threadTs &&
    (threadSessionFreshness
      ? threadSessionFreshness.state !== "fresh" || isOutboundOnlyThreadSession
      : threadSessionPreviousTimestamp === undefined),
  );
  const shouldLoadInitialThreadHistory =
    shouldSeedInitialThreadContext || params.forceInitialHistory === true;

  const readThreadContextData = () => ({
    threadStarterBody,
    threadHistoryBody,
    threadHistoryBodyForReusedSession,
    renderQueuedHistory,
    threadHistoryMedia,
    shouldSeedInitialThreadContext,
    threadLabel,
    threadStarterMedia,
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

  if (starter?.text && includeStarterContext) {
    threadStarterBody = starter.text;
    threadLabel = formatSlackThreadLabel(params.roomLabel, starter.text);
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
      if (attachmentContent) {
        threadStarterBody = formatSlackUnavailableMedia({
          body: threadStarterBody,
          files: attachmentContent.files,
          unavailableMediaCount: attachmentContent.unavailableMediaCount,
          prependUnavailable: true,
        });
      }
    }
  } else {
    threadLabel = `Slack thread ${params.roomLabel}`;
  }

  const includeBotStarterAsRootContext = Boolean(
    starter?.text && starterIsCurrentBot && shouldLoadInitialThreadHistory,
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
    const threadTs = params.threadTs;
    const currentBotRootTs = starter?.ts ?? params.threadTs;
    let historyOmitted = false;
    const threadClient = params.eventScope?.client ?? params.ctx.app.client;
    const readThreadHistory = (
      assertCurrent = params.assertHistoryCurrent,
      client = threadClient,
    ) =>
      resolveSlackThreadHistory({
        channelId: params.message.channel,
        threadTs,
        client,
        currentMessageTs: params.message.ts,
        limit: threadInitialHistoryLimit,
        excludedMessageIds: params.excludedMessageIds,
        assertCurrent,
        onOmission: (reason) => {
          historyOmitted = true;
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
    const threadHistory = await readThreadHistory();
    if (historyOmitted && !includeRoomBotRoot) {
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
      const retainCurrentBotHistory =
        params.isGroupDm && (isMissingThreadSession || isOutboundOnlyThreadSession);
      const threadHistoryWithoutCurrentBot = threadHistoryWithRoot.filter(
        (entry) =>
          !isCurrentBotAuthor(entry) ||
          retainCurrentBotHistory ||
          (includeBotStarterAsRootContext && entry.ts === currentBotRootTs),
      );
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
      const historyBody = (entry: SlackThreadStarter) =>
        entry.ts === currentBotRootTs && threadStarterBody ? threadStarterBody : entry.text;
      const filterAnsweredHistory = async (
        entries: SlackThreadStarter[],
        readBody: (entry: SlackThreadStarter) => string,
        lookupMode?: "cache-only",
        previousBody?: (entry: SlackThreadStarter) => string,
        client?: WebClient,
        signal?: AbortSignal,
      ) => {
        const { filterAnsweredChannelHistory } =
          await import("openclaw/plugin-sdk/session-transcript-runtime");
        const history = [];
        const current = [];
        for (const entry of entries) {
          const body = readBody(entry);
          const versions = [...new Set([body, ...(previousBody ? [previousBody(entry)] : [])])];
          for (const version of versions) {
            signal?.throwIfAborted();
            const { render } = await resolveSlackUserMentions([version], async (id) => {
              signal?.throwIfAborted();
              return params.ctx.resolveUserName(id, params.eventScope, lookupMode, client);
            });
            signal?.throwIfAborted();
            const candidate = {
              sender: entry.userId ?? entry.botId ?? "",
              messageId: entry.ts,
              timestamp: resolveSlackTimestampMs(entry.ts),
              body: render(version),
            };
            history.push(candidate);
            if (version === body) {
              current.push(candidate);
            }
          }
        }
        const remaining = new Set(
          await filterAnsweredChannelHistory({
            agentId: params.agentId,
            sessionKey: params.sessionKey,
            storePath: params.storePath,
            history,
          }),
        );
        signal?.throwIfAborted();
        return current.filter((entry) => remaining.has(entry));
      };
      let remainingMessageIds: Set<string | undefined> | undefined;
      let excludedBotRootTs: string | undefined;
      if (params.forceInitialHistory && visibleThreadHistory.length > 0) {
        const { shouldRecoverSessionContextRecord } =
          await import("openclaw/plugin-sdk/session-transcript-runtime");
        const botRoot = visibleThreadHistory.find(
          (entry) => entry.ts === currentBotRootTs && isCurrentBotAuthor(entry),
        );
        const remaining = await filterAnsweredHistory(
          visibleThreadHistory.filter((entry) => entry !== botRoot),
          historyBody,
        );
        remainingMessageIds = new Set(remaining.map((entry) => entry.messageId));
        if (botRoot) {
          const rootTimestamp = resolveSlackTimestampMs(botRoot.ts);
          if (
            rootTimestamp !== undefined &&
            params.sessionStartedAt !== undefined &&
            rootTimestamp < params.sessionStartedAt &&
            (await shouldRecoverSessionContextRecord({
              agentId: params.agentId,
              sessionKey: params.sessionKey,
              storePath: params.storePath,
              record: `[slack message id: ${botRoot.ts} channel: ${params.message.channel}]`,
              timestamp: rootTimestamp,
              cfg: params.ctx.cfg,
              accountId: params.account.accountId,
              signal: params.abortSignal,
            }))
          ) {
            remainingMessageIds.add(botRoot.ts);
          } else {
            excludedBotRootTs = botRoot.ts;
          }
        }
      }
      const userMap = userMapForFilter ?? (await resolveThreadUserMap(visibleThreadHistory));
      params.assertHistoryCurrent?.();
      if (omittedHistoryCount > 0 || omittedCurrentBotHistoryCount > 0) {
        logVerbose(
          `slack: omitted ${omittedHistoryCount + omittedCurrentBotHistoryCount} thread message(s) from context (mode=${params.contextVisibilityMode})`,
        );
      }

      const historyParts: Array<{
        body: string;
        entry: SlackThreadStarter;
        format: (body: string) => string;
        retained: boolean;
        hasMedia: boolean;
      }> = [];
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
      for (const historyMsg of visibleThreadHistory) {
        const msgUser = historyMsg.userId ? userMap.get(historyMsg.userId) : null;
        const isCurrentBot = isCurrentBotAuthor(historyMsg);
        const role = isCurrentBot || historyMsg.botId ? "assistant" : "user";
        const msgSenderName = isCurrentBot
          ? "Bot (this assistant)"
          : (msgUser?.name ?? (historyMsg.botId ? `Bot (${historyMsg.botId})` : "Unknown"));
        if (resolveHistoryMedia && historyMsg.ts !== currentBotRootTs) {
          threadHistoryMedia.push(...(await resolveHistoryMedia(historyMsg)));
        }
        const format = (body: string) =>
          formatInboundEnvelope({
            channel: "Slack",
            from: `${msgSenderName} (${role})`,
            timestamp: resolveSlackTimestampMs(historyMsg.ts),
            body: `${body}\n[slack message id: ${historyMsg.ts ?? "unknown"} channel: ${params.message.channel}]`,
            chatType: "channel",
            envelope: params.envelopeOptions,
          });
        const formatted = format(historyBody(historyMsg));
        const hasMedia = Boolean(
          historyMsg.files?.length ||
          historyMsg.attachments?.some((attachment) => attachment.is_share === true),
        );
        const excluded = excludedBotRootTs !== undefined && historyMsg.ts === excludedBotRootTs;
        const retained = !excluded && Boolean(hasMedia || remainingMessageIds?.has(historyMsg.ts));
        historyParts.push({ body: formatted, entry: historyMsg, format, retained, hasMedia });
      }
      if (historyParts.length > 0) {
        threadHistoryBody = historyParts.map((part) => part.body).join("\n\n");
        const reusedHistoryParts = historyParts.filter((part) => part.retained);
        if (remainingMessageIds && reusedHistoryParts.length < historyParts.length) {
          threadHistoryBodyForReusedSession = reusedHistoryParts
            .map((part) => part.body)
            .join("\n\n");
        }
        if (params.forceInitialHistory) {
          renderQueuedHistory = async (text, signal) => {
            const refreshSignal = AbortSignal.any([
              signal,
              AbortSignal.timeout(SLACK_READ_TIMEOUT_MS),
            ]);
            let client: WebClient | undefined;
            const token = threadClient.token?.trim();
            if (token) {
              const options = resolveSlackLookupClientOptions({
                fetch: params.ctx.app.webClientOptions?.fetch,
                slackApiUrl: threadClient.slackApiUrl,
                teamId: params.eventScope?.teamId ?? params.ctx.teamId,
              });
              const slackFetch = options.fetch;
              if (slackFetch) {
                client = new WebClient(token, {
                  ...options,
                  fetch: (input, init) =>
                    slackFetch(input, {
                      ...init,
                      signal: init?.signal
                        ? AbortSignal.any([refreshSignal, init.signal])
                        : refreshSignal,
                    }),
                });
              }
            }
            const latestHistory =
              client && visibleThreadHistory.some((entry) => entry.ts !== params.threadTs)
                ? await racePromiseWithAbortSignal(
                    () => readThreadHistory(() => refreshSignal.throwIfAborted(), client),
                    refreshSignal,
                  ).catch(() => [])
                : [];
            signal.throwIfAborted();
            const latestById = new Map(latestHistory.map((entry) => [entry.ts, entry]));
            const readBody = (entry: SlackThreadStarter) => {
              if (entry.ts === params.threadTs) {
                return typeof text === "string" ? text : historyBody(entry);
              }
              const latest = latestById.get(entry.ts);
              return latest && latest.userId === entry.userId && latest.botId === entry.botId
                ? latest.text
                : historyBody(entry);
            };
            let remaining = await racePromiseWithAbortSignal(
              () =>
                filterAnsweredHistory(
                  visibleThreadHistory,
                  readBody,
                  client ? undefined : "cache-only",
                  historyBody,
                  client,
                  refreshSignal,
                ),
              refreshSignal,
            ).catch(() => undefined);
            signal.throwIfAborted();
            if (refreshSignal.aborted) {
              latestById.clear();
              remaining = await filterAnsweredHistory(
                visibleThreadHistory,
                readBody,
                "cache-only",
                historyBody,
              ).catch(() => undefined);
            }
            signal.throwIfAborted();
            const remainingIds = remaining && new Set(remaining.map((entry) => entry.messageId));
            return (
              historyParts
                .flatMap((part) => {
                  const isStarter = part.entry.ts === params.threadTs;
                  const body = readBody(part.entry);
                  const edited = isStarter
                    ? typeof text === "string" && text !== starter?.text
                    : body !== historyBody(part.entry);
                  if (
                    (excludedBotRootTs !== undefined && part.entry.ts === excludedBotRootTs) ||
                    (isStarter && text === null) ||
                    (!part.retained && !edited) ||
                    (!part.hasMedia && remainingIds?.has(part.entry.ts) === false)
                  ) {
                    return [];
                  }
                  return [edited ? part.format(body) : part.body];
                })
                .join("\n\n") || null
            );
          };
        }
      }
    }
  }

  return readThreadContextData();
}
