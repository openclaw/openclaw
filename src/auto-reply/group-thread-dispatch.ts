import { normalizeChatType } from "../channels/chat-type.js";
import {
  combineAgentRunTerminalOutcomes,
  readAgentRunTerminalOutcome,
  recordAgentRunTerminalOutcome,
  type AgentRunTerminalOutcome,
} from "../channels/turn/agent-run-terminal-outcome.js";
import { isChannelPartialDeliveryError } from "../channels/turn/partial-delivery-error.js";
import {
  hasParticipantProcessingReported,
  runWithParticipantProcessingTrace,
} from "../infra/diagnostic-trace-context.js";
import { logMessageProcessed } from "../logging/diagnostic.js";
import { buildAgentSessionKey } from "../routing/resolve-route.js";
import {
  DEFAULT_ACCOUNT_ID,
  isAcpSessionKey,
  normalizeAccountId,
  resolveThreadSessionKeys,
  toAgentRequestSessionKey,
  toAgentStoreSessionKey,
} from "../routing/session-key.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel-constants.js";
import { observeAgentRunStart } from "./agent-run-start.js";
import { withReplyDispatcher } from "./dispatch-dispatcher.js";
import { resolveGroupThreadConfig } from "./group-thread-config.js";
import {
  adoptGroupThreadRoot,
  bindGroupThreadDispatchContext,
  getGroupThreadTurn,
  recordGroupThreadReply,
} from "./group-thread-context.js";
import { runGroupThread } from "./group-thread.js";
import { isReplyPayloadTerminalContent } from "./reply-payload.js";
import { isDispatchInterrupted } from "./reply/dispatch-from-config.abort.js";
import { resolveBoundAcpDispatchSessionKey } from "./reply/dispatch-from-config.context.js";
import type {
  DispatchFromConfigParams,
  DispatchFromConfigResult,
  DispatchReplyFromConfig,
} from "./reply/dispatch-from-config.types.js";
import {
  noteDispatchProcessedOutcome,
  withDispatchProcessedOutcomeSink,
  type DispatchProcessedNote,
  type DispatchProcessedOutcomeSink,
} from "./reply/dispatch-processed-outcome.js";
import { finalizeInboundContext } from "./reply/inbound-context.js";
import {
  createReplyDispatchSettledCounts,
  REPLY_DISPATCH_OUTCOME_COUNTS,
} from "./reply/reply-dispatch-outcome.js";
import { captureReplyDispatchDeliveryOutcome } from "./reply/reply-dispatcher.js";
import {
  mapReplyDispatchCounts,
  type ReplyDispatchKind,
  type ReplyDispatchOperation,
  type ReplyDispatcher,
} from "./reply/reply-dispatcher.types.js";
import { REPLY_OPERATION_RUN_STATE } from "./reply/reply-operation-run-state.js";
import { clearReplySourceInput } from "./reply/reply-source-binding.js";
import { buildChannelSourceTurnId, setChannelSourceTurnId } from "./reply/source-turn-id.js";
import { withReplySystemEventContext } from "./reply/system-event-session-key.js";
import type { FinalizedMsgContext } from "./templating.js";

type ReportDeliveryFailure = (errorType: NonNullable<DispatchProcessedNote["errorType"]>) => void;

function deliveryFailurePriority(errorType: DispatchProcessedNote["errorType"]): number {
  return errorType === "CHANNEL_PARTIAL_DELIVERY"
    ? 2
    : errorType === "CHANNEL_DELIVERY_FAILED"
      ? 1
      : 0;
}

function participantDispatcher(
  parent: ReplyDispatcher,
  onDeliveryFailure?: ReportDeliveryFailure,
): ReplyDispatcher {
  const queued = { tool: 0, block: 0, final: 0 };
  const counts = mapReplyDispatchCounts(queued, createReplyDispatchSettledCounts);
  const pending: Promise<void>[] = [];
  const send = (kind: ReplyDispatchKind, operation: ReplyDispatchOperation) => {
    const payload = operation.kind === "prepared" ? operation.plan.payload : operation.payload;
    const outcome = captureReplyDispatchDeliveryOutcome(payload);
    const accepted =
      operation.kind === "prepared" && parent.sendPreparedReply
        ? parent.sendPreparedReply(kind, operation.plan)
        : kind === "tool"
          ? parent.sendToolResult(payload)
          : kind === "block"
            ? parent.sendBlockReply(payload)
            : parent.sendFinalReply(payload);
    if (accepted) {
      queued[kind]++;
    }
    const settle = (result: Awaited<typeof outcome.promise>, tracked = false) => {
      counts[kind][REPLY_DISPATCH_OUTCOME_COUNTS[result]]++;
      if (result === "failed-before-deliver" || result === "failed-deliver") {
        onDeliveryFailure?.(outcome.getFailureType() ?? "CHANNEL_DELIVERY_FAILED");
      }
      const delivered = tracked ? (outcome.getDeliveredPayload() ?? payload) : payload;
      if (kind !== "tool" && result === "delivered" && isReplyPayloadTerminalContent(delivered)) {
        recordGroupThreadReply(delivered);
      }
    };
    if (outcome.isTracked()) {
      pending.push(outcome.promise.then((result) => settle(result, true)));
    } else if (accepted) {
      settle("delivered");
    }
    return accepted;
  };
  return {
    prepareReplyPayload: parent.prepareReplyPayload,
    sendToolResult: (payload) => send("tool", { kind: "raw", payload }),
    sendBlockReply: (payload) => send("block", { kind: "raw", payload }),
    sendFinalReply: (payload) => send("final", { kind: "raw", payload }),
    ...(parent.sendPreparedReply
      ? { sendPreparedReply: (kind, plan) => send(kind, { kind: "prepared", plan }) }
      : {}),
    supportsSettledReceipt: true,
    waitForIdle: async () => {
      await Promise.all(pending);
      return {
        counts,
        anyVisibleDelivered: Object.values(counts).some((value) => value.delivered > 0),
      };
    },
    getQueuedCounts: () => ({ ...queued }),
    getCancelledCounts: () => mapReplyDispatchCounts(counts, (value) => value.cancelled),
    getFailedCounts: () =>
      mapReplyDispatchCounts(counts, (value) => value.failedBeforeSend + value.failedAfterSend),
    markComplete: () => {},
  };
}

function prepareParticipant(
  params: DispatchFromConfigParams,
  sessionKey: string,
  onDeliveryFailure?: ReportDeliveryFailure,
): DispatchFromConfigParams {
  const turn = getGroupThreadTurn();
  if (!turn) {
    return params;
  }
  const original = params.replyOptions;
  const signals = [original?.abortSignal, original?.turnAdoptionLifecycle?.abortSignal].filter(
    (signal): signal is AbortSignal => signal !== undefined,
  );
  const ctx = finalizeInboundContext({
    ...params.ctx,
    AgentId: turn.agentId,
    SessionKey: sessionKey,
    RuntimePolicySessionKey: sessionKey,
    ParentSessionKey: undefined,
    ModelParentSessionKey: undefined,
    CommandTargetSessionKey: undefined,
    ...(turn.digest
      ? {
          Body: turn.digest,
          BodyForAgent: turn.digest,
          RawBody: turn.digest,
          CommandBody: turn.digest,
          BodyForCommands: "",
          agentText: turn.digest,
          rawText: turn.digest,
          commandText: "",
          CommandTurn: {
            kind: "normal" as const,
            source: "message" as const,
            authorized: false as const,
          },
          CommandInterpretationSuppressed: true,
          MessageSid: turn.messageId,
          MessageSidFull: params.ctx.MessageSidFull ?? params.ctx.MessageSid,
          ReplyToId: params.ctx.ReplyToId ?? params.ctx.MessageSid,
          ReplyToIdFull: params.ctx.ReplyToIdFull ?? params.ctx.MessageSidFull,
        }
      : {}),
  });
  if (turn.digest) {
    setChannelSourceTurnId(
      ctx,
      buildChannelSourceTurnId({
        provider: ctx.OriginatingChannel ?? ctx.Provider ?? ctx.Surface,
        accountId: ctx.AccountId,
        conversationId: ctx.OriginatingTo ?? ctx.To ?? ctx.From,
        messageId: turn.messageId,
      }),
    );
  }
  const runState = bindGroupThreadDispatchContext(ctx);
  return {
    ...params,
    ctx,
    dispatcher: participantDispatcher(params.dispatcher, onDeliveryFailure),
    replyOptions: withReplySystemEventContext(
      clearReplySourceInput({
        ...original,
        abortSignal: signals.length > 1 ? AbortSignal.any(signals) : signals[0],
        turnAdoptionLifecycle: undefined,
        replyConversation: undefined,
        expectedExistingSessionId: undefined,
        newlyCreatedSessionId: undefined,
        pinExpectedExistingSession: undefined,
        requestedSessionId: undefined,
        resumeRequestedSession: undefined,
        admittedSessionSettings: undefined,
        userTurnTranscriptRecorder: undefined,
        prepareAssistantTranscriptMessage: undefined,
        suppressNextUserMessagePersistence: undefined,
        messageInjectionDisposition: undefined,
        messageInjectionRejection: undefined,
        runId: undefined,
        ...observeAgentRunStart(original, (start) => {
          runState.runId = start.runId;
          runState.executionIdentityToken = start.executionIdentityToken;
        }),
        promptCacheKey: undefined,
        onSessionPrepared: undefined,
        replyOperation: undefined,
        [REPLY_OPERATION_RUN_STATE]: undefined,
        onQueuedFollowupReplyBatch: undefined,
        onQueuedFollowupAdmitted: undefined,
        onQueuedFollowupSettled: undefined,
        queuedDeliveryCorrelations: undefined,
        prepareQueuedOriginReply: undefined,
        queuedOriginReply: undefined,
      }),
      { sessionKey },
    ),
  };
}

function resolvePeer(ctx: FinalizedMsgContext, channel: string): string | undefined {
  const canonical = ctx.ConversationRoutePeerId ?? ctx.NativeChannelId;
  if (canonical) {
    return canonical;
  }
  const target = ctx.OriginatingTo ?? ctx.From;
  if (!target) {
    return undefined;
  }
  const unprefixed = target.startsWith(`${channel}:`) ? target.slice(channel.length + 1) : target;
  return unprefixed.replace(/^(?:group|channel):/, "");
}

export async function dispatchGroupThread(
  params: DispatchFromConfigParams,
  dispatch: DispatchReplyFromConfig,
): Promise<DispatchFromConfigResult | undefined> {
  const activeTurn = getGroupThreadTurn();
  if (activeTurn) {
    await adoptGroupThreadRoot(params.replyOptions?.turnAdoptionLifecycle);
    const child = prepareParticipant(params, params.ctx.SessionKey ?? "");
    return withReplyDispatcher({ dispatcher: child.dispatcher, run: () => dispatch(child) });
  }
  const { ctx, cfg } = params;
  if (
    ctx.InternalTurnSource ||
    ctx.Surface === INTERNAL_MESSAGE_CHANNEL ||
    ctx.Provider === INTERNAL_MESSAGE_CHANNEL
  ) {
    return undefined;
  }
  const channel = ctx.OriginatingChannel ?? ctx.Surface ?? ctx.Provider;
  if (!channel || isAcpSessionKey(ctx.SessionKey) || isAcpSessionKey(ctx.CommandTargetSessionKey)) {
    return undefined;
  }
  const peerId = ctx.GroupThread?.peerId ?? resolvePeer(ctx, channel);
  const group =
    ctx.GroupThread?.group ??
    (peerId ? resolveGroupThreadConfig({ cfg, channel, peerId }) : undefined);
  if (!peerId || !group || (await resolveBoundAcpDispatchSessionKey({ ctx, cfg }))) {
    return undefined;
  }
  const accountId = normalizeAccountId(ctx.AccountId);
  const kind = normalizeChatType(ctx.ChatType) ?? "group";
  const signals = [
    params.replyOptions?.abortSignal,
    params.replyOptions?.turnAdoptionLifecycle?.abortSignal,
  ].filter((signal): signal is AbortSignal => signal !== undefined);
  let participantFailure: DispatchProcessedNote | undefined;
  let interrupted: DispatchProcessedNote | undefined;
  let lastOutcome: DispatchProcessedNote | undefined;
  const run = await runGroupThread<DispatchFromConfigResult>({
    cfg,
    group,
    channel,
    accountId,
    peerId,
    threadId: ctx.MessageThreadId,
    messageId: ctx.MessageSid,
    text: ctx.rawText ?? ctx.RawBody ?? ctx.Body ?? "",
    mentionedAgentIds: ctx.GroupThread?.mentionedAgentIds,
    abortSignal: signals.length > 1 ? AbortSignal.any(signals) : signals[0],
    formatReply: params.replyOptions?.groupThreadReplyFormatter,
    runTurn: (turn) =>
      runWithParticipantProcessingTrace(async () => {
        const startedAt = Date.now();
        let sessionKey: string | undefined;
        const sink: DispatchProcessedOutcomeSink = {};
        const recordFailure = (note?: DispatchProcessedNote) => {
          if (
            participantFailure &&
            deliveryFailurePriority(note?.errorType) <=
              deliveryFailurePriority(participantFailure.errorType)
          ) {
            return;
          }
          participantFailure = {
            ...(note?.outcome === "error" ? note : {}),
            outcome: "error",
            agentId: turn.agentId,
          };
        };
        const reportMissing = (note: DispatchProcessedNote) => {
          if (!hasParticipantProcessingReported()) {
            logMessageProcessed({
              channel,
              sessionKey,
              agentId: turn.agentId,
              durationMs: Date.now() - startedAt,
              outcome: note.outcome,
              reason: note.reason,
            });
          }
        };
        try {
          await adoptGroupThreadRoot(params.replyOptions?.turnAdoptionLifecycle);
          const resolvedDirectKey = kind === "direct" ? ctx.SessionKey : undefined;
          sessionKey = resolvedDirectKey
            ? toAgentStoreSessionKey({
                agentId: turn.agentId,
                requestKey: toAgentRequestSessionKey(resolvedDirectKey),
              })
            : buildAgentSessionKey({
                agentId: turn.agentId,
                channel,
                accountId,
                peer: { kind, id: peerId },
                dmScope: ctx.DmScope ?? cfg.session?.dmScope,
                identityLinks: cfg.session?.identityLinks,
              });
          if (kind !== "direct" && accountId !== DEFAULT_ACCOUNT_ID) {
            sessionKey = resolveThreadSessionKeys({
              baseSessionKey: sessionKey,
              threadId: `${channel}-account-${accountId}`,
            }).sessionKey;
          }
          if (!resolvedDirectKey) {
            sessionKey = resolveThreadSessionKeys({
              baseSessionKey: sessionKey,
              threadId: ctx.MessageThreadId?.toString(),
            }).sessionKey;
          }
          const child = prepareParticipant(params, sessionKey, (errorType) =>
            recordFailure({ outcome: "error", errorType }),
          );
          const { result, processedOutcome } = await withDispatchProcessedOutcomeSink(
            () => withReplyDispatcher({ dispatcher: child.dispatcher, run: () => dispatch(child) }),
            sink,
          );
          const runFailed = readAgentRunTerminalOutcome(result) === "failed";
          const participantOutcome: DispatchProcessedNote = processedOutcome ?? {
            outcome: runFailed ? "error" : "completed",
          };
          if (participantOutcome.outcome === "error" || runFailed) {
            recordFailure(participantOutcome);
          }
          if (lastOutcome?.outcome !== "completed") {
            lastOutcome = participantOutcome;
          }
          reportMissing(participantOutcome);
          return result;
        } catch (error) {
          if (
            isDispatchInterrupted(error) &&
            (!sink.current ||
              (sink.current.outcome === "skipped" &&
                sink.current.reason === "reply_operation_aborted"))
          ) {
            const note: DispatchProcessedNote = {
              outcome: "skipped",
              reason: "reply_operation_aborted",
            };
            interrupted ??= { ...note, agentId: turn.agentId };
            reportMissing(note);
          } else {
            recordFailure(
              isChannelPartialDeliveryError(error)
                ? { outcome: "error", errorType: error.code }
                : sink.current,
            );
            reportMissing(sink.current?.outcome === "error" ? sink.current : { outcome: "error" });
          }
          throw error;
        }
      }),
  });
  const all = (test: (result: DispatchFromConfigResult) => boolean) =>
    run.results.length > 0 && run.results.every(test);
  const metadata = run.results.flatMap((result) => result.sessionMetadataChanges ?? []);
  const result: DispatchFromConfigResult = {
    queuedFinal: run.results.some((value) => value.queuedFinal),
    counts: run.results.reduce(
      (counts, value) => ({
        tool: counts.tool + value.counts.tool,
        block: counts.block + value.counts.block,
        final: counts.final + value.counts.final,
      }),
      { tool: 0, block: 0, final: 0 },
    ),
    ...(run.results.some((value) => value.observedReplyDelivery)
      ? { observedReplyDelivery: true }
      : {}),
    ...(all((value) => value.sourceReplyDeliveryMode === "message_tool_only")
      ? { sourceReplyDeliveryMode: "message_tool_only" }
      : {}),
    ...(all((value) => value.deliberateSilentTerminalReply === true)
      ? { deliberateSilentTerminalReply: true }
      : {}),
    ...(all((value) => value.sendPolicyDenied === true) ? { sendPolicyDenied: true } : {}),
    ...(all((value) => value.beforeAgentRunBlocked === true)
      ? { beforeAgentRunBlocked: true }
      : {}),
    ...(metadata.length > 0 ? { sessionMetadataChanges: metadata } : {}),
  };
  let outcome: AgentRunTerminalOutcome | undefined = run.failedTurns > 0 ? "failed" : undefined;
  for (const value of run.results) {
    const recorded = readAgentRunTerminalOutcome(value);
    if (recorded) {
      outcome = combineAgentRunTerminalOutcomes(outcome, recorded);
    }
  }
  if (outcome) {
    recordAgentRunTerminalOutcome(result, outcome);
  }
  const processed =
    participantFailure ??
    (interrupted && lastOutcome?.outcome === "completed" ? lastOutcome : interrupted) ??
    (outcome === "failed" ? { outcome: "error" as const } : lastOutcome);
  if (processed) {
    noteDispatchProcessedOutcome(processed);
  } else if (run.turnsStarted === 0) {
    noteDispatchProcessedOutcome({ outcome: "skipped" });
  }
  return result;
}
