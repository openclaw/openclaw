import { resolveAgentConfig, resolveHumanDelayConfig } from "openclaw/plugin-sdk/agent-runtime";
import { CHANNEL_APPROVAL_NATIVE_RUNTIME_CONTEXT_CAPABILITY } from "openclaw/plugin-sdk/approval-handler-runtime";
import type { PluginRuntime } from "openclaw/plugin-sdk/channel-core";
import { logTypingFailure } from "openclaw/plugin-sdk/channel-feedback";
import {
  createChannelInboundDebouncer,
  resolveInboundDebounceMs,
  formatInboundMediaUnavailableText,
  resolveEnvelopeFormatOptions,
  runChannelInboundEvent,
  shouldDebounceTextInbound,
  type ChannelInboundTurnPlan,
  type ChannelInboundMediaInput,
} from "openclaw/plugin-sdk/channel-inbound";
import { fanInChannelIngressLifecycles } from "openclaw/plugin-sdk/channel-ingress-runtime";
import {
  bindIngressLifecycleToReplyOptions,
  createChannelMessageReplyPipeline,
  resolveChannelStreamingBlockEnabled,
} from "openclaw/plugin-sdk/channel-outbound";
import { createChannelPairingChallengeIssuer } from "openclaw/plugin-sdk/channel-pairing";
import {
  resolveChannelGroups,
  resolveChannelGroupsConfigPath,
} from "openclaw/plugin-sdk/channel-policy";
import { registerChannelRuntimeContext } from "openclaw/plugin-sdk/channel-runtime-context";
import {
  ensureConfiguredBindingRouteReady,
  readChannelAllowFromStore,
  upsertChannelPairingRequest,
} from "openclaw/plugin-sdk/conversation-runtime";
import { createDedupeCache } from "openclaw/plugin-sdk/dedupe-runtime";
import { channelReadyPatch } from "openclaw/plugin-sdk/gateway-runtime";
import { redactIdentifier } from "openclaw/plugin-sdk/logging-core";
import { isInboundPathAllowed, kindFromMime } from "openclaw/plugin-sdk/media-runtime";
import { resolvePromptHistoryLimit } from "openclaw/plugin-sdk/number-runtime";
import { resolveTextChunkLimit, type GetReplyOptions } from "openclaw/plugin-sdk/reply-runtime";
import { resolveInboundLastRouteSessionKey } from "openclaw/plugin-sdk/routing";
import {
  createRuntimeConfigReader,
  captureRuntimeConfigAsyncReader,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import {
  createNonExitingRuntime,
  danger,
  logVerbose,
  sleepWithAbort,
  warn,
} from "openclaw/plugin-sdk/runtime-env";
import {
  resolveOpenProviderRuntimeGroupPolicy,
  resolveDefaultGroupPolicy,
  warnMissingProviderGroupPolicyFallbackOnce,
} from "openclaw/plugin-sdk/runtime-group-policy";
import { resolvePinnedMainDmOwnerFromAllowlist } from "openclaw/plugin-sdk/security-runtime";
import {
  getSessionEntryAsync,
  readSessionUpdatedAtAsync,
  resolveSendPolicy,
  resolveStorePath,
} from "openclaw/plugin-sdk/session-store-runtime";
import { normalizeStringEntries } from "openclaw/plugin-sdk/string-coerce-runtime";
import { waitForTransportReady } from "openclaw/plugin-sdk/transport-ready-runtime";
import { resolveIMessageAccount } from "../accounts.js";
import type { IMessageApprovalGatewayRuntime } from "../approval-gateway-types.js";
import { maybeResolveIMessageApprovalPollVote } from "../approval-polls.js";
import { pollPendingIMessageApprovalReactions } from "../approval-reaction-poller.js";
import { handleIMessageApprovalReaction } from "../approval-reactions.js";
import { resolveIMessageDirectChatService } from "../chat-context.js";
import { resolveIMessageStartupRowidWatermark } from "../chat-db.js";
import { markIMessageChatRead, sendIMessageTyping } from "../chat.js";
import { resolveIMessageChatDbLookupPath } from "../cli-path.js";
import { createIMessageRpcClient, type IMessageRpcClient } from "../client.js";
import { DEFAULT_IMESSAGE_PROBE_TIMEOUT_MS } from "../constants.js";
import {
  resolveIMessageAttachmentRoots,
  resolveIMessageRemoteAttachmentRoots,
} from "../media-contract.js";
import { imessageRpcSupportsMethod } from "../private-api-status.js";
import { probeIMessage, probeIMessagePrivateApi } from "../probe.js";
import { resolveIMessageRemoteHost } from "../remote-host.js";
import { sendMessageIMessage } from "../send.js";
import { normalizeIMessageHandle } from "../targets.js";
import { attachIMessageMonitorAbortHandler } from "./abort-handler.js";
import { runIMessageCatchup } from "./catchup-bridge.js";
import { advanceIMessageCatchupCursor, resolveCatchupConfig } from "./catchup.js";
import { combineIMessagePayloads } from "./coalesce.js";
import { repairIMessageConversationAnchor } from "./conversation-repair.js";
import { createIMessageEchoCachingSend, deliverIMessageReply } from "./deliver.js";
import { resolveIMessageDmHistoryContext, resolveIMessageDmHistoryLimit } from "./dm-history.js";
import { createSentMessageCache } from "./echo-cache.js";
import {
  warnGroupAllowlistDropPerChatOnce,
  warnGroupAllowlistMisconfigOnce,
} from "./group-allowlist-warnings.js";
import { createIMessageGroupHistory } from "./group-history.js";
import {
  IMESSAGE_RECOVERY_MAX_AGE_MS,
  IMESSAGE_RECOVERY_MAX_ROWS,
  IMESSAGE_STALE_INBOUND_THRESHOLD_MS,
  isStaleIMessageBacklog,
} from "./inbound-dedupe.js";
import {
  buildIMessageInboundContext,
  mergeIMessageGroupAllowFromWithLegacyChatTargets,
  rememberIMessageSkippedFromMeForSelfChatDedupe,
  resolveIMessageInboundDecision,
} from "./inbound-processing.js";
import { createIMessageDurableIngress, type IMessageIngressLifecycle } from "./ingress.js";
import { createLoopRateLimiter } from "./loop-rate-limiter.js";
import { createIMessageAttachmentMediaFact, stageIMessageAttachments } from "./media-staging.js";
import { createPollCommentFolder } from "./poll-comment.js";
import { renderIMessagePollBody } from "./poll-render.js";
import { resolveIMessageReactionContext } from "./reaction-context.js";
import { enqueueIMessageReactionSystemEvent } from "./reaction-system-event.js";
import {
  advanceIMessageRecoveryCursor,
  loadIMessageRecoveryCursor,
  resolveIMessageRecoveryCursorDbIdentity,
} from "./recovery-cursor.js";
import { SelfChatCache } from "./self-chat-cache.js";
import type { IMessagePayload, MonitorIMessageOpts } from "./types.js";
import { sanitizeIMessageWatchErrorPayload } from "./watch-error-log.js";

const WATCH_SUBSCRIBE_MAX_ATTEMPTS = 3;
const WATCH_SUBSCRIBE_RETRY_DELAY_MS = 1_000;
const CHANNEL_APPROVAL_GATEWAY_RUNTIME_CONTEXT_CAPABILITY = "approval.gateway";
const APPROVAL_REACTION_POLL_INTERVAL_MS = 2_000;
const APPROVAL_REACTION_DISCOVERY_INTERVAL_MS = 60_000;
const IMESSAGE_TYPING_KEEPALIVE_INTERVAL_MS = 8_000;
const IMESSAGE_TYPING_KEEPALIVE_MAX_DURATION_MS = 10 * 60_000;
type IMessageTypingController = Parameters<NonNullable<GetReplyOptions["onTypingController"]>>[0];

function isIMessagePluginPayloadAttachment(attachment: {
  original_path?: string | null;
  transfer_name?: string | null;
  uti?: string | null;
}): boolean {
  const attachmentPath = attachment.original_path?.trim().toLowerCase() ?? "";
  const transferName = attachment.transfer_name?.trim().toLowerCase() ?? "";
  const uti = attachment.uti?.trim().toLowerCase() ?? "";
  return (
    attachmentPath.endsWith(".pluginpayloadattachment") ||
    transferName.endsWith(".pluginpayloadattachment") ||
    uti === "com.apple.messages.pluginpayloadattachment"
  );
}

const warnIfImsgUpgradeNeeded = (() => {
  let fired = false;
  return {
    fireOnce: (
      rpcMethods: readonly string[],
      runtime: { log?: (msg: string) => void; error?: (msg: string) => void },
    ) => {
      if (fired) {
        return;
      }
      fired = true;
      const detail =
        rpcMethods.length === 0
          ? "imsg build pre-dates the rpc_methods capability list"
          : `imsg rpc_methods=[${rpcMethods.join(", ")}] does not include typing/read`;
      runtime.log?.(
        warn(
          `imessage: typing indicators / read receipts gated off (${detail}). ` +
            `Upgrade imsg (current bridge needs typing+read in rpc_methods).`,
        ),
      );
    },
  };
})();

function isRetriableWatchSubscribeStartupError(error: unknown): boolean {
  return /imsg rpc timeout \(watch\.subscribe\)|imsg rpc (closed|exited|not running)/i.test(
    String(error),
  );
}

const IMESSAGE_DIAGNOSTIC_DROP_REASONS = new Set([
  "agent echo in self-chat",
  "echo",
  "from me",
  "no mention",
  "reflected assistant content",
  "self-chat echo",
]);
const IMESSAGE_THROTTLED_DIAGNOSTIC_DROP_REASONS = new Set(["from me", "no mention"]);

export async function monitorIMessageProvider(opts: MonitorIMessageOpts): Promise<void> {
  const { scheduler } = opts;
  const runtime = opts.runtime ?? createNonExitingRuntime();
  const cfg = opts.config ?? (await captureRuntimeConfigAsyncReader()());
  const readConfig = createRuntimeConfigReader(cfg);
  const accountInfo = resolveIMessageAccount({
    cfg,
    accountId: opts.accountId,
  });
  const groupsConfigPath = resolveChannelGroupsConfigPath({
    cfg,
    channel: "imessage",
    accountId: accountInfo.accountId,
    groups: resolveChannelGroups(cfg, "imessage", accountInfo.accountId),
  });
  const approvalGatewayRuntime =
    opts.channelRuntime?.runtimeContexts.get<IMessageApprovalGatewayRuntime>({
      channelId: "imessage",
      accountId: accountInfo.accountId,
      capability: CHANNEL_APPROVAL_GATEWAY_RUNTIME_CONTEXT_CAPABILITY,
    });
  const imessageCfg = accountInfo.config;
  const historyLimit = resolvePromptHistoryLimit(
    imessageCfg.historyLimit ?? cfg.messages?.groupChat?.historyLimit,
  );
  const groupHistory = createIMessageGroupHistory();
  const groupHistories = groupHistory.histories;
  const sentMessageCache = createSentMessageCache();
  const selfChatCache = new SelfChatCache();
  const loopRateLimiter = createLoopRateLimiter();
  const textLimit = resolveTextChunkLimit(cfg, "imessage", accountInfo.accountId);
  const allowFrom = normalizeStringEntries(imessageCfg.allowFrom);
  const configuredGroupAllowFrom = imessageCfg.groupAllowFrom;
  const groupAllowFrom = normalizeStringEntries(configuredGroupAllowFrom ?? imessageCfg.allowFrom);
  const allowLegacyConversationAllowFromForGroup = configuredGroupAllowFrom == null;
  const defaultGroupPolicy = resolveDefaultGroupPolicy(cfg);
  const { groupPolicy, providerMissingFallbackApplied } = resolveOpenProviderRuntimeGroupPolicy({
    providerConfigPresent: cfg.channels?.imessage !== undefined,
    groupPolicy: imessageCfg.groupPolicy,
    defaultGroupPolicy,
  });
  warnMissingProviderGroupPolicyFallbackOnce({
    providerMissingFallbackApplied,
    providerKey: "imessage",
    accountId: accountInfo.accountId,
    log: (message) => runtime.log?.(warn(message)),
  });
  const effectiveGroupAllowFrom = mergeIMessageGroupAllowFromWithLegacyChatTargets({
    groupAllowFrom,
    allowFrom,
    allowLegacyConversationTargets: allowLegacyConversationAllowFromForGroup,
  });
  warnGroupAllowlistMisconfigOnce({
    groupPolicy,
    hasGroupAllowFrom: effectiveGroupAllowFrom.length > 0,
    accountId: accountInfo.accountId,
    log: (message) => runtime.log?.(warn(message)),
  });
  const dmPolicy = imessageCfg.dmPolicy ?? "pairing";
  const catchupCfg = resolveCatchupConfig(imessageCfg.catchup);
  const includeAttachments = imessageCfg.includeAttachments ?? false;
  const mediaMaxBytes = (imessageCfg.mediaMaxMb ?? 16) * 1024 * 1024;
  const cliPath = imessageCfg.cliPath ?? "imsg";
  const dbPath = imessageCfg.dbPath;
  const probeTimeoutMs = imessageCfg.probeTimeoutMs ?? DEFAULT_IMESSAGE_PROBE_TIMEOUT_MS;
  const attachmentRoots = resolveIMessageAttachmentRoots({
    cfg,
    accountId: accountInfo.accountId,
  });
  const remoteAttachmentRoots = resolveIMessageRemoteAttachmentRoots({
    cfg,
    accountId: accountInfo.accountId,
  });

  const remoteHost = await resolveIMessageRemoteHost({
    cliPath,
    remoteHost: imessageCfg.remoteHost,
  });
  const sendTyping = (target: string, isTyping: boolean, client?: IMessageRpcClient) =>
    sendIMessageTyping(target, isTyping, {
      cfg,
      accountId: accountInfo.accountId,
      cliPath,
      dbPath,
      remoteHost,
      ...(client ? { client } : {}),
    });
  const logTypingError = (action: "start" | "stop", target: string, error: unknown) =>
    logTypingFailure({ log: logVerbose, channel: "imessage", action, target, error });
  let staleBacklogSuppressed = 0;
  const loggedThrottledDropDiagnostics = createDedupeCache({ maxSize: 512, ttlMs: 0 });

  const watchSourceDbPath = resolveIMessageChatDbLookupPath({ cliPath, dbPath, remoteHost });
  const recoveryBoundaryRowid = watchSourceDbPath
    ? await resolveIMessageStartupRowidWatermark(watchSourceDbPath)
    : null;
  const recoveryCursorDbIdentity = resolveIMessageRecoveryCursorDbIdentity({
    cliPath,
    dbPath,
    remoteHost,
  });
  const recoveryCursorRowid = catchupCfg.enabled
    ? null
    : await loadIMessageRecoveryCursor(accountInfo.accountId, recoveryCursorDbIdentity, {
        watermarkRowid: recoveryBoundaryRowid,
      });
  const reconciledWatchSinceRowid = catchupCfg.enabled
    ? null
    : recoveryCursorRowid !== null
      ? recoveryBoundaryRowid !== null
        ? Math.max(recoveryCursorRowid, recoveryBoundaryRowid - IMESSAGE_RECOVERY_MAX_ROWS)
        : recoveryCursorRowid
      : recoveryBoundaryRowid;
  const watchSinceRowid = reconciledWatchSinceRowid === 0 ? -1 : reconciledWatchSinceRowid;

  let latestAdvancedRecoveryCursorRowid = recoveryCursorRowid ?? -1;
  const durableRecoveryCursorRowids = new Set<number>();
  const failedRecoveryCursorRowids = new Set<number>();

  async function advanceRecoveryCursorAfterDurableEnqueue(rowid: number): Promise<void> {
    if (catchupCfg.enabled) {
      return;
    }
    failedRecoveryCursorRowids.delete(rowid);
    durableRecoveryCursorRowids.add(rowid);
    let nextCursorRowid = Math.max(...durableRecoveryCursorRowids);
    for (const failedRowid of failedRecoveryCursorRowids) {
      nextCursorRowid = Math.min(nextCursorRowid, failedRowid - 1);
    }

    if (nextCursorRowid >= 0 && nextCursorRowid > latestAdvancedRecoveryCursorRowid) {
      await advanceIMessageRecoveryCursor(
        accountInfo.accountId,
        recoveryCursorDbIdentity,
        nextCursorRowid,
      );
      latestAdvancedRecoveryCursorRowid = nextCursorRowid;
      for (const durableRowid of durableRecoveryCursorRowids) {
        if (durableRowid <= nextCursorRowid) {
          durableRecoveryCursorRowids.delete(durableRowid);
        }
      }
    }
  }

  function holdRecoveryCursorBeforeFailedEnqueue(rowid: number | null): void {
    if (catchupCfg.enabled || rowid === null || rowid <= latestAdvancedRecoveryCursorRowid) {
      return;
    }
    failedRecoveryCursorRowids.add(rowid);
  }

  function debounceKey(msg: IMessagePayload) {
    const sender = msg.sender?.trim();
    if (!sender) {
      return null;
    }
    const conversationId =
      msg.chat_id != null
        ? `chat:${msg.chat_id}`
        : (msg.chat_guid ?? msg.chat_identifier ?? "unknown");

    return `imessage:${accountInfo.accountId}:${conversationId}:${sender}`;
  }

  // Only the newest entry for a key can retire its wakeup. An older batch
  // may start flushing while its successor is still on a debounce timer.
  const buffered = new Map<string, IMessageIngressLifecycle>();
  const { debouncer: inboundDebouncer } = createChannelInboundDebouncer<{
    key: string | null;
    debounceMs: number;
    message: IMessagePayload;
    ingressLifecycle: IMessageIngressLifecycle;
  }>({
    cfg,
    channel: "imessage",
    resolveDebounceMs: (entry) => entry.debounceMs,
    buildKey: (entry) => entry.key,
    shouldDebounce: (entry) => {
      const msg = entry.message;
      if (resolveIMessageReactionContext(msg, (msg.text ?? "").trim())) {
        return false;
      }
      if (msg.is_from_me === true) {
        return false;
      }

      return shouldDebounceTextInbound({
        text: msg.text,
        cfg,
        hasMedia: Boolean(
          msg.attachments?.some((attachment) => !isIMessagePluginPayloadAttachment(attachment)),
        ),
      });
    },
    onFlush: (entries, createFlush) => {
      const last = entries.at(-1);
      if (last?.key && buffered.get(last.key) === last.ingressLifecycle) {
        buffered.delete(last.key);
      }
      const batch = fanInChannelIngressLifecycles(entries.map((entry) => entry.ingressLifecycle));
      return createFlush({
        lifecycle: batch.lifecycle,
        dispatch: async (admissionLifecycle) => {
          if (entries.length === 0) {
            return;
          }
          const { abortSignal } = admissionLifecycle;
          try {
            const outcome = abortSignal.aborted
              ? "pending"
              : await handleMessageNow(
                  combineIMessagePayloads(entries.map((entry) => entry.message)),
                  admissionLifecycle,
                );
            groupHistory.release(entries, outcome === "completed");
            if (outcome === "pending") {
              await batch.cancel();
            } else {
              await batch.settle();
            }
          } catch (err) {
            groupHistory.release(entries);
            if (abortSignal.aborted) {
              await batch.cancel();
              return;
            }
            await batch.abandon();
            runtime.error?.(`imessage: inbound dispatch failed: ${String(err)}`);
          }
        },
      });
    },
    onCancel: groupHistory.release,
    onError: (err, entries) => {
      groupHistory.release(entries);
      runtime.error?.(`imessage debounce flush failed: ${String(err)}`);
    },
  });

  let client: IMessageRpcClient | undefined;
  let detachAbortHandler = () => {};
  let liveCatchupCursorAdvanceEnabled = false;
  let startupCatchupInProgress = false;
  const pendingLiveCatchupCursorAdvances: Array<{ lastSeenMs: number; lastSeenRowid: number }> = [];
  const getActiveClient = () => {
    if (!client) {
      throw new Error("imessage monitor client not initialized");
    }
    return client;
  };

  async function repairMessageConversationAnchor(
    message: IMessagePayload,
  ): Promise<IMessagePayload | null> {
    return await repairIMessageConversationAnchor({
      client: getActiveClient(),
      message,
      runtime,
    });
  }

  function resolveLiveCatchupCursor(
    message: IMessagePayload,
  ): { lastSeenMs: number; lastSeenRowid: number } | null {
    const rowid = typeof message.id === "number" && Number.isFinite(message.id) ? message.id : null;
    const dateMs =
      typeof message.created_at === "string" ? Date.parse(message.created_at) : Number.NaN;
    if (rowid === null || !Number.isFinite(dateMs)) {
      return null;
    }
    return { lastSeenMs: dateMs, lastSeenRowid: rowid };
  }

  async function maybeAdvanceLiveCatchupCursor(message: IMessagePayload): Promise<void> {
    if (!catchupCfg.enabled) {
      return;
    }
    const cursor = resolveLiveCatchupCursor(message);
    if (!cursor) {
      return;
    }
    if (!liveCatchupCursorAdvanceEnabled) {
      if (startupCatchupInProgress) {
        pendingLiveCatchupCursorAdvances.push(cursor);
      }
      return;
    }
    await advanceLiveCatchupCursor(cursor, "live");
  }

  async function advanceLiveCatchupCursor(
    cursor: { lastSeenMs: number; lastSeenRowid: number },
    source: "live" | "pending live",
  ): Promise<void> {
    try {
      await advanceIMessageCatchupCursor(accountInfo.accountId, cursor, catchupCfg);
    } catch (err) {
      runtime.error?.(`imessage catchup: failed to advance ${source} cursor: ${String(err)}`);
    }
  }

  async function flushPendingLiveCatchupCursorAdvances(): Promise<void> {
    for (const cursor of pendingLiveCatchupCursorAdvances.splice(0)) {
      await advanceLiveCatchupCursor(cursor, "pending live");
    }
  }

  const pollCommentFolder = createPollCommentFolder();

  function resolveIMessageInboundBodyText(message: IMessagePayload) {
    const pollBody = message.poll
      ? renderIMessagePollBody(message.poll, message.sender, {
          preferOptionId: Boolean(remoteHost),
        })
      : null;
    const messageText = (pollBody ?? message.text ?? "").trim();
    const attachments = includeAttachments ? (message.attachments ?? []) : [];
    const effectiveAttachmentRoots = remoteHost ? remoteAttachmentRoots : attachmentRoots;
    const mediaCandidates = attachments.filter(
      (entry) => !isIMessagePluginPayloadAttachment(entry),
    );
    const mediaFacts = mediaCandidates.map((attachment): ChannelInboundMediaInput => {
      const contentType = attachment.mime_type?.trim() || undefined;
      return { contentType, kind: kindFromMime(contentType) ?? "unknown" };
    });
    const rawMediaAttachments = mediaCandidates.map((attachment) => {
      const fact = createIMessageAttachmentMediaFact(attachment);
      const attachmentPath = attachment.original_path?.trim();
      if (!attachmentPath || attachment.missing) {
        return fact;
      }
      if (!isInboundPathAllowed({ filePath: attachmentPath, roots: effectiveAttachmentRoots })) {
        logVerbose(
          `imessage: dropping inbound attachment outside allowed roots: ${attachmentPath}`,
        );
        return fact;
      }
      return { ...fact, path: attachmentPath };
    });
    return {
      messageText,
      bodyText: messageText,
      mediaFacts,
      mediaCandidates,
      rawMediaAttachments,
      effectiveAttachmentRoots,
    };
  }

  async function handleMessageNow(
    message: IMessagePayload,
    ingressLifecycle?: IMessageIngressLifecycle,
  ): Promise<"completed" | "pending"> {
    const pollFoldAtMs = message.created_at ? Date.parse(message.created_at) : Number.NaN;
    if (message.poll) {
      pollCommentFolder.rememberPoll(message.guid, pollFoldAtMs, message.sender);
    } else if (
      message.reply_to_guid != null &&
      pollCommentFolder.isPollComment(message.reply_to_guid, pollFoldAtMs, message.sender)
    ) {
      logVerbose(
        "imessage: folding poll comment (inline reply sent with a poll) into the poll; not delivering standalone",
      );
      return "completed";
    }

    const {
      messageText,
      bodyText,
      mediaFacts,
      mediaCandidates,
      rawMediaAttachments,
      effectiveAttachmentRoots,
    } = resolveIMessageInboundBodyText(message);

    const decision = await resolveIMessageInboundDecision({
      cfg,
      accountId: accountInfo.accountId,
      message,
      opts,
      messageText,
      bodyText,
      mediaFacts,
      allowFrom,
      groupAllowFrom,
      allowLegacyConversationAllowFromForGroup,
      groupPolicy,
      dmPolicy,
      readStoreAllowFrom: () =>
        readChannelAllowFromStore("imessage", process.env, accountInfo.accountId),
      historyLimit,
      groupHistories,
      echoCache: sentMessageCache,
      selfChatCache,
      reactionNotifications: imessageCfg.reactionNotifications,
    });

    const chatId = message.chat_id ?? undefined;
    const senderForKey = (message.sender ?? "").trim();
    const conversationKey = chatId != null ? `group:${chatId}` : `dm:${senderForKey}`;
    const rateLimitKey = `${accountInfo.accountId}:${conversationKey}`;

    if (decision.kind === "drop") {
      const isLoopDrop =
        decision.reason === "echo" || decision.reason === "reflected assistant content";
      if (isLoopDrop) {
        loopRateLimiter.record(rateLimitKey);
      }
      if (IMESSAGE_DIAGNOSTIC_DROP_REASONS.has(decision.reason)) {
        const messageId =
          typeof message.id === "number" || typeof message.id === "string"
            ? String(message.id)
            : "unknown";
        const mentionHint =
          decision.reason === "no mention"
            ? ` Mention the agent (default patterns come from its identity name/emoji), or set ${groupsConfigPath}["${message.chat_id}"].requireMention=false. Preserve existing groups entries; when adding the first groups map, include "*": {} to keep other chats admitted.`
            : "";
        const diagnostic =
          `imessage: dropped inbound message account=${accountInfo.accountId} reason=${JSON.stringify(decision.reason)} ` +
          `chat_id=${message.chat_id ?? "unknown"} group=${message.is_group === true} ` +
          `message_id=${messageId} guid=${message.guid ? "present" : "missing"} ` +
          `created_at=${message.created_at ?? "unknown"}${mentionHint}`;
        const throttleKey = `${rateLimitKey}:${decision.reason}`;
        const shouldThrottleDiagnostic = IMESSAGE_THROTTLED_DIAGNOSTIC_DROP_REASONS.has(
          decision.reason,
        );
        if (!shouldThrottleDiagnostic || !loggedThrottledDropDiagnostics.check(throttleKey)) {
          runtime.log?.(warn(diagnostic));
        }
      }
      if (decision.reason === "group id not in allowlist") {
        warnGroupAllowlistDropPerChatOnce({
          accountId: accountInfo.accountId,
          chatId: message.chat_id ?? undefined,
          log: (msg) => runtime.log?.(warn(msg)),
        });
      }
      return "completed";
    }

    if (decision.kind === "dispatch" && loopRateLimiter.isRateLimited(rateLimitKey)) {
      if (!loggedThrottledDropDiagnostics.check(`${rateLimitKey}:rate-limited`)) {
        const conversationKind = chatId != null ? "group" : "dm";
        const diagnosticConversationKey = `${conversationKind}:${redactIdentifier(conversationKey)}`;
        runtime.log?.(
          warn(
            `[imessage:${accountInfo.accountId}] Suppressing inbound from ${diagnosticConversationKey}: echo loop detected (rate limiter tripped)`,
          ),
        );
      }
      return "completed";
    }

    if (decision.kind === "pairing") {
      await createChannelPairingChallengeIssuer({
        channel: "imessage",
        accountId: accountInfo.accountId,
        upsertPairingRequest: async ({ id, meta }) =>
          await upsertChannelPairingRequest({
            channel: "imessage",
            id,
            accountId: accountInfo.accountId,
            meta,
          }),
      })({
        senderId: decision.senderId,
        senderIdLine: `Your iMessage sender id: ${decision.senderId}`,
        meta: {
          sender: decision.senderId,
          chatId: chatId ? String(chatId) : undefined,
        },
        onCreated: () => {
          logVerbose(`imessage pairing request sender=${decision.senderId}`);
        },
        sendPairingReply: async (text) => {
          await sendMessageIMessage(senderForKey, text, {
            config: cfg,
            client: getActiveClient(),
            maxBytes: mediaMaxBytes,
            accountId: accountInfo.accountId,
            ...(chatId ? { chatId } : {}),
          });
        },
        onReplyError: (err) => {
          runtime.error?.(`imessage pairing reply failed for ${decision.senderId}: ${String(err)}`);
        },
      });
      return "completed";
    }

    if (decision.kind === "reaction") {
      enqueueIMessageReactionSystemEvent({ decision, runtime });
      return "completed";
    }

    if (decision.bindingResolution) {
      const readiness = await ensureConfiguredBindingRouteReady({
        cfg,
        bindingResolution: decision.bindingResolution,
      });
      if (!readiness.ok) {
        runtime.error?.(
          `imessage: dropped inbound message; configured ACP binding unavailable for ${decision.bindingResolution.record.conversation.conversationId}: ${readiness.error}`,
        );
        return "completed";
      }
    }

    const storePath = resolveStorePath(cfg.session?.store, {
      agentId: decision.route.agentId,
    });
    const privateApiStatus = await probeIMessagePrivateApi(cliPath, probeTimeoutMs);
    const supportsTyping = imessageRpcSupportsMethod(privateApiStatus, "typing");
    const supportsRead = imessageRpcSupportsMethod(privateApiStatus, "read");
    if (privateApiStatus.available && (!supportsTyping || !supportsRead)) {
      warnIfImsgUpgradeNeeded.fireOnce(privateApiStatus.rpcMethods, runtime);
    }
    const configuredTypingMode =
      resolveAgentConfig(cfg, decision.route.agentId)?.typingMode ??
      cfg.agents?.defaults?.typingMode;
    const sendPolicy = resolveSendPolicy({
      cfg,
      entry: await getSessionEntryAsync({ storePath, sessionKey: decision.route.sessionKey }),
      sessionKey: decision.route.sessionKey,
      channel: "imessage",
      chatType: decision.isGroup ? "group" : "direct",
    });
    const shouldUseDirectToolTypingOptions =
      !decision.isGroup &&
      sendPolicy !== "deny" &&
      (configuredTypingMode === undefined || configuredTypingMode === "instant");
    const shouldStartDirectTyping = supportsTyping && shouldUseDirectToolTypingOptions;
    const earlyDirectTypingService =
      resolveIMessageDirectChatService(imessageCfg.service, decision.chatGuid) ?? "auto";
    const earlyDirectTypingTarget = shouldStartDirectTyping
      ? `${earlyDirectTypingService}:${decision.sender}`
      : undefined;
    let stopEarlyDirectTyping: (() => void) | undefined;
    if (earlyDirectTypingTarget) {
      const earlyDirectTypingStarted = sendTyping(earlyDirectTypingTarget, true).then(
        () => true,
        (err: unknown) => {
          logTypingError("start", earlyDirectTypingTarget, err);
          return false;
        },
      );
      let earlyTypingStopQueued = false;
      stopEarlyDirectTyping = () => {
        if (earlyTypingStopQueued) {
          return;
        }
        earlyTypingStopQueued = true;
        void earlyDirectTypingStarted
          .then(async (started) => {
            if (!started) {
              return;
            }
            await sendTyping(earlyDirectTypingTarget, false);
          })
          .catch((err: unknown) => {
            logTypingError("stop", earlyDirectTypingTarget, err);
          });
      };
    }
    const staged = remoteHost
      ? {
          attachments: rawMediaAttachments,
          unavailableCount: rawMediaAttachments.filter((attachment) => !attachment.path).length,
        }
      : await stageIMessageAttachments(mediaCandidates, {
          maxBytes: mediaMaxBytes,
          allowedRoots: effectiveAttachmentRoots,
        });
    const mediaAttachments = staged.attachments;
    const unavailableCount = staged.unavailableCount;
    const contextDecision =
      unavailableCount > 0
        ? {
            ...decision,
            agentBodyText: formatInboundMediaUnavailableText({
              body: messageText,
              notice: `[imessage ${unavailableCount > 1 ? `${unavailableCount} attachments` : "attachment"} unavailable]`,
            }),
          }
        : decision;
    const previousTimestamp = await readSessionUpdatedAtAsync({
      storePath,
      sessionKey: decision.route.sessionKey,
    });
    const dmHistoryLimit = !decision.isGroup
      ? resolveIMessageDmHistoryLimit({
          config: imessageCfg,
          sender: decision.sender,
          senderNormalized: decision.senderNormalized,
        })
      : 0;
    const dmHistory =
      dmHistoryLimit > 0 && !previousTimestamp
        ? await resolveIMessageDmHistoryContext({
            client: getActiveClient(),
            message,
            senderNormalized: decision.senderNormalized,
            limit: dmHistoryLimit,
            envelopeOptions: resolveEnvelopeFormatOptions(cfg),
          })
        : undefined;
    // SAFETY: Gateway startup supplies the full plugin channel runtime; the surface type is the minimal external view.
    const pluginChannelRuntime = opts.channelRuntime as PluginRuntime["channel"];
    const { ctxPayload, chatTarget, imessageTo, historyRows, capturedHistory } =
      await buildIMessageInboundContext({
        cfg,
        accountService: imessageCfg.service,
        decision: contextDecision,
        message,
        previousTimestamp,
        remoteHost,
        historyLimit,
        groupHistories,
        dmHistory,
        buildContext: pluginChannelRuntime.inbound.buildContext,
        media: {
          facts: mediaAttachments,
        },
      });

    const updateTarget = chatTarget || imessageTo;
    const pinnedMainDmOwner = resolvePinnedMainDmOwnerFromAllowlist({
      dmScope: cfg.session?.dmScope,
      allowFrom,
      normalizeEntry: normalizeIMessageHandle,
    });

    const sendReadReceipts = imessageCfg.sendReadReceipts !== false;
    const typingTarget = ctxPayload.To;
    const readTarget =
      !decision.isGroup && decision.chatGuid ? `chat_guid:${decision.chatGuid}` : typingTarget;

    if (supportsRead && sendReadReceipts && readTarget) {
      void markIMessageChatRead(readTarget, {
        cfg,
        accountId: accountInfo.accountId,
        cliPath,
        dbPath,
        remoteHost,
      }).catch((err: unknown) => {
        runtime.error?.(`imessage: mark read failed: ${String(err)}`);
      });
    }

    const { onModelSelected, ...replyPipeline } = createChannelMessageReplyPipeline({
      cfg,
      agentId: decision.route.agentId,
      channel: "imessage",
      accountId: decision.route.accountId,
      typing:
        supportsTyping && typingTarget
          ? {
              start: async () => {
                await sendTyping(typingTarget, true, getActiveClient());
              },
              stop: async () => {
                await sendTyping(typingTarget, false, getActiveClient());
              },
              keepaliveIntervalMs: IMESSAGE_TYPING_KEEPALIVE_INTERVAL_MS,
              maxDurationMs: IMESSAGE_TYPING_KEEPALIVE_MAX_DURATION_MS,
              onStartError: (err) => logTypingError("start", typingTarget, err),
              onStopError: (err) => logTypingError("stop", typingTarget, err),
            }
          : undefined,
    });

    const delivery: ChannelInboundTurnPlan["delivery"] = {
      durable: ctxPayload.To
        ? {
            to: ctxPayload.To,
            ...(decision.isGroup && decision.replyContext?.id && ctxPayload.MessageSidFull
              ? { replyToId: ctxPayload.MessageSidFull }
              : {}),
            deps: {
              imessage: createIMessageEchoCachingSend({
                accountId: accountInfo.accountId,
                sentMessageCache,
              }),
            },
          }
        : false,
      observeMessageSent: true,
      deliver: async (payload: Parameters<typeof deliverIMessageReply>[0]["payload"]) => {
        const target = ctxPayload.To;
        if (!target) {
          runtime.error?.(danger("imessage: missing delivery target"));
          return {
            visibleReplySent: false,
            suppression: { reason: "no_visible_result" },
          } as const;
        }
        return await deliverIMessageReply({
          cfg,
          payload,
          target,
          accountId: accountInfo.accountId,
          runtime,
          maxBytes: mediaMaxBytes,
          textLimit,
          sentMessageCache,
        });
      },
      onError: (err, info) => {
        runtime.error?.(danger(`imessage ${info.kind} reply failed: ${String(err)}`));
      },
    };
    let directTypingController: IMessageTypingController | undefined;
    const startDirectToolTyping = async () => {
      await directTypingController?.startTypingLoop();
      return false;
    };
    const directToolTypingOptions = shouldUseDirectToolTypingOptions
      ? ({
          suppressDefaultToolProgressMessages: true,
          allowToolLifecycleWhenProgressHidden: true,
          allowProgressCallbacksWhenSourceDeliverySuppressed: true,
          onTypingController: (typing: IMessageTypingController) => {
            directTypingController = typing;
          },
          onToolResult: startDirectToolTyping,
          ...(supportsTyping ? { onToolStart: startDirectToolTyping } : {}),
        } as const)
      : {};
    const configuredBlockStreaming = resolveChannelStreamingBlockEnabled(accountInfo.config);
    const inboundLastRouteSessionKey = resolveInboundLastRouteSessionKey({
      route: decision.route,
      sessionKey: decision.route.sessionKey,
    });

    await runChannelInboundEvent({
      channel: "imessage",
      accountId: decision.route.accountId,
      raw: decision,
      adapter: {
        ingest: () => ({
          id: ctxPayload.MessageSid ?? `${ctxPayload.From}:${Date.now()}`,
          timestamp: typeof ctxPayload.Timestamp === "number" ? ctxPayload.Timestamp : undefined,
          rawText: ctxPayload.RawBody ?? "",
          textForAgent: ctxPayload.BodyForAgent,
          textForCommands: ctxPayload.CommandBody,
          raw: decision,
        }),
        resolveTurn: () => ({
          cfg,
          channel: "imessage",
          accountId: decision.route.accountId,
          route: {
            agentId: decision.route.agentId,
            sessionKey: decision.route.sessionKey,
          },
          ctxPayload,
          dispatchReplyFromConfig: pluginChannelRuntime?.reply?.dispatchReplyFromConfig,
          record: {
            updateLastRoute:
              !decision.isGroup && updateTarget
                ? {
                    sessionKey: inboundLastRouteSessionKey,
                    channel: "imessage",
                    to: updateTarget,
                    accountId: decision.route.accountId,
                    mainDmOwnerPin:
                      inboundLastRouteSessionKey === decision.route.mainSessionKey &&
                      pinnedMainDmOwner &&
                      decision.senderNormalized
                        ? {
                            ownerRecipient: pinnedMainDmOwner,
                            senderRecipient: decision.senderNormalized,
                            onSkip: ({ ownerRecipient, senderRecipient }) => {
                              logVerbose(
                                `imessage: skip main-session last route for ${senderRecipient} (pinned owner ${ownerRecipient})`,
                              );
                            },
                          }
                        : undefined,
                  }
                : undefined,
            onRecordError: (err) => {
              logVerbose(`imessage: failed updating session meta: ${String(err)}`);
            },
          },
          history: {
            isGroup: decision.isGroup,
            historyKey: decision.historyKey,
            historyMap: groupHistories,
            capturedEntries: capturedHistory,
            limit: historyLimit,
          },
          delivery,
          dispatcherOptions: {
            ...replyPipeline,
            humanDelay: resolveHumanDelayConfig(cfg, decision.route.agentId),
          },
          replyOptions: {
            pendingGroupHistory:
              decision.historyKey && historyRows?.length && ctxPayload.InboundHistory
                ? groupHistory.pending(
                    decision.historyKey,
                    historyRows,
                    ctxPayload.InboundHistory,
                    historyLimit,
                  )
                : undefined,
            ...(ingressLifecycle ? bindIngressLifecycleToReplyOptions(ingressLifecycle) : {}),
            disableBlockStreaming:
              typeof configuredBlockStreaming === "boolean" ? !configuredBlockStreaming : undefined,
            onModelSelected,
            ...directToolTypingOptions,
          },
        }),
        // Settled callbacks queue behind earlier replies. Finalize even when
        // this turn is cancelled before it can acquire that delivery lease.
        onFinalize: () => stopEarlyDirectTyping?.(),
      },
    });
    // Reply admission can return normally on cancellation. A prior adoption
    // or deferral owns its claim, while completed non-reply effects stay final.
    return ingressLifecycle?.abortSignal.aborted ? "pending" : "completed";
  }

  const suppressStaleIngress = (
    message: IMessagePayload,
    receivedAt: number,
    provenance?: { catchup?: boolean },
  ): boolean => {
    const isRecoveryReplay =
      recoveryCursorRowid !== null &&
      recoveryBoundaryRowid !== null &&
      typeof message.id === "number" &&
      message.id <= recoveryBoundaryRowid;
    const staleThresholdMs = isRecoveryReplay
      ? IMESSAGE_RECOVERY_MAX_AGE_MS
      : IMESSAGE_STALE_INBOUND_THRESHOLD_MS;
    if (provenance?.catchup || !isStaleIMessageBacklog(message, receivedAt, staleThresholdMs)) {
      return false;
    }
    staleBacklogSuppressed += 1;
    runtime.log?.(
      warn(
        `imessage: suppressed stale inbound backlog account=${accountInfo.accountId} ` +
          `sent=${message.created_at ?? "unknown"} recovery=${isRecoveryReplay} ` +
          `(${staleBacklogSuppressed} suppressed since start)`,
      ),
    );
    return true;
  };

  const maybeHandleApprovalControl = async (message: IMessagePayload): Promise<boolean> => {
    if (
      await maybeResolveIMessageApprovalPollVote({
        cfg,
        accountId: accountInfo.accountId,
        message,
        gatewayRuntime: approvalGatewayRuntime,
      })
    ) {
      return true;
    }
    const result = await handleIMessageApprovalReaction({
      cfg,
      accountId: accountInfo.accountId,
      message,
      bodyText: resolveIMessageInboundBodyText(message).bodyText,
      gatewayRuntime: approvalGatewayRuntime,
    });
    return result.handled;
  };

  const watchEnded = new AbortController();
  const watchSignal = opts.abortSignal
    ? AbortSignal.any([opts.abortSignal, watchEnded.signal])
    : watchEnded.signal;
  const ingress = createIMessageDurableIngress({
    abortSignal: watchSignal,
    groupHistory,
    accountId: accountInfo.accountId,
    runtime,
    dispatchPriority: async (message, ingressLifecycle, receivedAt, provenance) => {
      const bodyText = (message.text ?? "").trim();
      const isApprovalCommand = /^\/approve(?:@[^\s]+)?(?:\s|$)/i.test(bodyText);
      const isCandidate =
        isApprovalCommand ||
        message.poll?.kind === "vote" ||
        Boolean(resolveIMessageReactionContext(message, bodyText));
      if (!isCandidate) {
        return undefined;
      }
      if (suppressStaleIngress(message, receivedAt, provenance)) {
        return { kind: "completed" };
      }
      const repairedMessage = await repairMessageConversationAnchor(message);
      if (ingressLifecycle.abortSignal.aborted) {
        return { kind: "pending" };
      }
      if (!repairedMessage) {
        return { kind: "completed" };
      }
      if (isApprovalCommand) {
        await handleMessageNow(repairedMessage);
        return { kind: "completed" };
      }
      return (await maybeHandleApprovalControl(repairedMessage))
        ? { kind: "completed" }
        : undefined;
    },
    dispatch: async (message, ingressLifecycle, receivedAt, provenance) => {
      if (suppressStaleIngress(message, receivedAt, provenance)) {
        return { kind: "completed" };
      }
      const repairedMessage = await repairMessageConversationAnchor(message);
      if (ingressLifecycle.abortSignal.aborted) {
        return { kind: "pending" };
      }
      if (!repairedMessage) {
        return { kind: "completed" };
      }
      if (await maybeHandleApprovalControl(repairedMessage)) {
        return { kind: "completed" };
      }
      if (ingressLifecycle.abortSignal.aborted) {
        return { kind: "pending" };
      }
      const key = debounceKey(repairedMessage);
      const debounceMs = resolveInboundDebounceMs({ cfg: readConfig(), channel: "imessage" });
      if (key && debounceMs > 0) {
        buffered.set(key, ingressLifecycle);
      }
      await inboundDebouncer.enqueue({
        key,
        debounceMs,
        message: repairedMessage,
        ingressLifecycle,
      });
      return { kind: "deferred" };
    },
    onDurableEnqueue: async (facts) => {
      await advanceRecoveryCursorAfterDurableEnqueue(facts.rowid);
      await maybeAdvanceLiveCatchupCursor({ id: facts.rowid, created_at: facts.createdAt });
    },
    onDurableEnqueueFailure: (rowid) => {
      holdRecoveryCursorBeforeFailedEnqueue(rowid);
    },
  });

  await waitForTransportReady({
    label: "imsg rpc",
    timeoutMs: 30_000,
    logAfterMs: 10_000,
    logIntervalMs: 10_000,
    pollIntervalMs: 500,
    abortSignal: opts.abortSignal,
    runtime,
    check: async () => {
      const probe = await probeIMessage(probeTimeoutMs, {
        cliPath,
        dbPath,
        remoteHost,
        runtime,
      });
      if (probe.ok) {
        return { ok: true };
      }
      if (probe.fatal) {
        throw new Error(probe.error ?? "imsg rpc unavailable");
      }
      return { ok: false, error: probe.error ?? "unreachable" };
    },
  });

  // Only the reaped child can guarantee the last stdout frame was emitted.
  // A stop already in flight may have joined an earlier admission tail.
  const reapWatch = async (watch?: IMessageRpcClient) => {
    try {
      await watch?.stop();
    } finally {
      await ingress.waitForIdle();
    }
  };

  const abort = opts.abortSignal;

  for (let attempt = 1; attempt <= WATCH_SUBSCRIBE_MAX_ATTEMPTS; attempt++) {
    if (abort?.aborted) {
      return;
    }
    let attemptClient: IMessageRpcClient | undefined;
    let attemptDetachAbortHandler = () => {};
    let keepAttemptClient = false;
    let attemptClosed = false;
    try {
      attemptClient = await createIMessageRpcClient({
        cliPath,
        dbPath,
        remoteHost,
        runtime,
        onClose: () => {
          // A failed subscription attempt must not cancel its successor.
          attemptClosed = true;
          if (keepAttemptClient) {
            watchEnded.abort();
          }
        },
        onNotification: (msg) => {
          if (msg.method === "message") {
            void ingress.receive(msg.params).catch((err: unknown) => {
              runtime.error?.(`imessage: durable admission failed: ${String(err)}`);
            });
          } else if (msg.method === "error") {
            runtime.error?.(
              `imessage: watch error ${JSON.stringify(sanitizeIMessageWatchErrorPayload(msg.params))}`,
            );
          }
        },
      });
      let attemptSubscriptionId: number | null = null;
      attemptDetachAbortHandler = attachIMessageMonitorAbortHandler({
        abortSignal: abort,
        client: attemptClient,
        getSubscriptionId: () => attemptSubscriptionId,
      });
      const result = await attemptClient.request<{ subscription?: number }>(
        "watch.subscribe",
        {
          attachments: includeAttachments,
          include_reactions: true,
          ...(watchSinceRowid !== null ? { since_rowid: watchSinceRowid } : {}),
        },
        { timeoutMs: probeTimeoutMs },
      );
      attemptSubscriptionId = result?.subscription ?? null;
      opts.statusSink?.(channelReadyPatch());
      client = attemptClient;
      detachAbortHandler = attemptDetachAbortHandler;
      keepAttemptClient = true;
      if (attemptClosed) {
        watchEnded.abort();
      }
      break;
    } catch (err) {
      if (abort?.aborted) {
        return;
      }
      const retriable = isRetriableWatchSubscribeStartupError(err);
      const shouldRetry = attempt < WATCH_SUBSCRIBE_MAX_ATTEMPTS && retriable;
      const retry = shouldRetry ? ` retry_in_ms=${WATCH_SUBSCRIBE_RETRY_DELAY_MS}` : "";
      const failure =
        `imessage: watch.subscribe startup failed attempt=${attempt}/${WATCH_SUBSCRIBE_MAX_ATTEMPTS} ` +
        `account=${accountInfo.accountId} cliPath=${cliPath} ` +
        `dbPath=${dbPath ? "configured" : "default"} remoteHost=${remoteHost ? "configured" : "none"} ` +
        `timeoutMs=${probeTimeoutMs} since_rowid=${watchSinceRowid ?? "none"} ` +
        `attachments=${includeAttachments} include_reactions=true${retry}: ${String(err)}`;
      if (!shouldRetry) {
        opts.statusSink?.({
          connected: false,
          lifecycle: retriable ? "recovering" : "blocked",
          terminalDisconnect: retriable ? undefined : true,
          lastError: String(err),
        });
        runtime.error?.(danger(`imessage: monitor failed: ${failure}`));
        throw err;
      }
      opts.statusSink?.({
        connected: false,
        lifecycle: "recovering",
        lastError: String(err),
      });
      runtime.log?.(warn(failure));
    } finally {
      if (!keepAttemptClient) {
        attemptDetachAbortHandler();
        await reapWatch(attemptClient);
      }
    }
    await sleepWithAbort(WATCH_SUBSCRIBE_RETRY_DELAY_MS, abort).catch((error: unknown) => {
      if (!abort?.aborted) {
        throw error;
      }
    });
  }

  const activeClient = client;
  if (!activeClient || scheduler.signal.aborted) {
    detachAbortHandler();
    await reapWatch(activeClient);
    return;
  }
  // A stalled claim can lose its own signal before the bridge disconnects.
  // Wake these timers once per watch, independently of claim cancellation.
  watchSignal.addEventListener(
    "abort",
    () => {
      for (const key of buffered.keys()) {
        void inboundDebouncer.flushKey(key);
      }
    },
    { once: true },
  );
  ingress.start();

  const approvalContextLease = opts.channelRuntime
    ? registerChannelRuntimeContext({
        channelRuntime: opts.channelRuntime,
        channelId: "imessage",
        accountId: accountInfo.accountId,
        capability: CHANNEL_APPROVAL_NATIVE_RUNTIME_CONTEXT_CAPABILITY,
        context: { accountId: accountInfo.accountId },
        abortSignal: abort,
      })
    : undefined;
  const approvalScheduler = scheduler.scope();
  let nextDiscoveryAt = 0;
  approvalScheduler.schedule({
    id: "approval-reactions",
    delayMs: 0,
    everyMs: APPROVAL_REACTION_POLL_INTERVAL_MS,
    run: () => {
      const now = approvalScheduler.now();
      const allowRecentChatDiscovery = now >= nextDiscoveryAt;
      if (allowRecentChatDiscovery) {
        nextDiscoveryAt = now + APPROVAL_REACTION_DISCOVERY_INTERVAL_MS;
      }
      return pollPendingIMessageApprovalReactions({
        signal: approvalScheduler.signal,
        client: activeClient,
        cfg,
        accountId: accountInfo.accountId,
        allowRecentChatDiscovery,
        gatewayRuntime: approvalGatewayRuntime,
      }).catch((err: unknown) => {
        logVerbose(`imessage: approval reaction poll failed: ${String(err)}`);
      });
    },
  });

  if (catchupCfg.enabled && !abort?.aborted) {
    startupCatchupInProgress = true;
    try {
      const catchupSummary = await runIMessageCatchup({
        client: activeClient,
        accountId: accountInfo.accountId,
        config: catchupCfg,
        includeAttachments,
        dispatchPayload: async (_message, rawEnvelope) => {
          await ingress.receive(rawEnvelope, { catchup: true });
        },
        observeSkippedFromMePayload: (message) => {
          const { bodyText } = resolveIMessageInboundBodyText(message);
          rememberIMessageSkippedFromMeForSelfChatDedupe({
            accountId: accountInfo.accountId,
            message,
            bodyText,
            selfChatCache,
          });
        },
        runtime,
      });
      liveCatchupCursorAdvanceEnabled =
        catchupSummary.querySucceeded && catchupSummary.fullyCaughtUp;
      if (liveCatchupCursorAdvanceEnabled) {
        await flushPendingLiveCatchupCursorAdvances();
      } else {
        pendingLiveCatchupCursorAdvances.length = 0;
      }
    } catch (err) {
      pendingLiveCatchupCursorAdvances.length = 0;
      runtime.error?.(`imessage catchup: pass failed: ${String(err)}`);
    } finally {
      startupCatchupInProgress = false;
    }
  }

  const stopWatch = async () => {
    watchEnded.abort();
    approvalScheduler.beginClose();
    approvalContextLease?.dispose();
    detachAbortHandler();
    const results = await Promise.allSettled([
      reapWatch(activeClient),
      approvalScheduler.stop(),
      ingress.stop(),
    ]);
    const failure = results.find((result) => result.status === "rejected");
    if (failure) {
      throw failure.reason;
    }
  };
  try {
    await activeClient.waitForClose();
  } catch (err) {
    if (abort?.aborted) {
      return;
    }
    runtime.error?.(danger(`imessage: monitor failed: ${String(err)}`));
    throw err;
  } finally {
    await stopWatch();
  }
}
