import { isDispatchInterrupted } from "../../auto-reply/reply/dispatch-from-config.abort.js";
import {
  readDispatchProcessedOutcome,
  withDispatchProcessedOutcomeSink,
  type DispatchProcessedNote,
} from "../../auto-reply/reply/dispatch-processed-outcome.js";
import { clearChannelHistoryIfEnabled } from "../../auto-reply/reply/history.js";
import {
  createDiagnosticTraceContextFromActiveScope,
  runWithDiagnosticTraceContext,
} from "../../infra/diagnostic-trace-context.js";
import { runWithChannelTurnTrace } from "../../infra/diagnostic-trace-propagation.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getPluginServiceSchedulerBinding } from "../../plugins/service-scheduler-binding.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { waitForAgentInputAdmission } from "../../state/agent-database-preparation-context.js";
import { isRecentOutboundMessageIdentity } from "../message/outbound-echo.js";
import { recordChannelBotPairLoopAndCheckSuppression } from "./bot-loop-protection.js";
import {
  EMPTY_CHANNEL_TURN_DISPATCH_COUNTS,
  hasVisibleChannelTurnDispatch,
  type ChannelTurnDispatchResultLike,
} from "./dispatch-result.js";
import { isChannelPartialDeliveryError } from "./partial-delivery-error.js";
import type {
  ChannelTurnAdmission,
  ChannelTurnHistoryFinalizeOptions,
  ChannelTurnLogEvent,
  ChannelTurnResult,
  DispatchedChannelTurnResult,
  PreparedChannelTurn,
} from "./types.js";

const log = createSubsystemLogger("channels/turn/execution");

function readTurnOutcome(failure: unknown) {
  return isChannelPartialDeliveryError(failure)
    ? { outcome: "error" as const, errorType: failure.code }
    : readDispatchProcessedOutcome();
}

function emit(
  params: Pick<
    PreparedChannelTurn,
    "log" | "channel" | "accountId" | "messageId" | "ctxPayload" | "routeSessionKey" | "admission"
  >,
  event: Pick<ChannelTurnLogEvent, "stage" | "event"> & Partial<ChannelTurnLogEvent>,
) {
  params.log?.({
    channel: params.channel,
    accountId: params.accountId,
    messageId: params.messageId,
    sessionKey: params.ctxPayload.SessionKey ?? params.routeSessionKey,
    admission: params.admission?.kind ?? "dispatch",
    ...event,
  });
}

function clearPendingHistoryAfterTurn(params?: ChannelTurnHistoryFinalizeOptions): void {
  if (!params?.isGroup || !params.historyKey || !params.historyMap || params.limit === undefined) {
    return;
  }
  clearChannelHistoryIfEnabled({
    historyMap: params.historyMap,
    historyKey: params.historyKey,
    limit: params.limit,
    capturedEntries: params.capturedEntries,
  });
}

function resolveRecordSessionKey<TDispatchResult>(
  params: PreparedChannelTurn<TDispatchResult>,
): string {
  const explicitSessionKey = params.record?.sessionKey;
  if (explicitSessionKey === undefined) {
    return params.ctxPayload.SessionKey ?? params.routeSessionKey;
  }
  const normalizedSessionKey = explicitSessionKey.trim();
  if (!normalizedSessionKey) {
    throw new Error("Channel turn record.sessionKey must be non-empty.");
  }
  if (normalizedSessionKey !== explicitSessionKey) {
    throw new Error("Channel turn record.sessionKey must not include surrounding whitespace.");
  }
  return explicitSessionKey;
}

function dropPreparedChannelTurn<TDispatchResult>(
  params: PreparedChannelTurn<TDispatchResult>,
  reason: "bot-loop-protection" | "outbound-echo",
  messageId = params.messageId,
): ChannelTurnResult<TDispatchResult> {
  const admission: ChannelTurnAdmission = { kind: "drop", reason };
  emit(params, {
    stage: "authorize",
    event: "drop",
    messageId,
    admission: admission.kind,
    reason: admission.reason,
  });
  return {
    admission,
    dispatched: false,
    ctxPayload: params.ctxPayload,
    routeSessionKey: params.routeSessionKey,
  };
}

function resolveOutboundEchoDrop<TDispatchResult>(
  params: PreparedChannelTurn<TDispatchResult>,
): ChannelTurnResult<TDispatchResult> | undefined {
  const conversationId = [params.ctxPayload.NativeChannelId, params.ctxPayload.ChatId].find(
    (value): value is string => typeof value === "string" && value.trim().length > 0,
  );
  if (!conversationId) {
    return undefined;
  }
  const messageIds = [
    params.messageId,
    params.ctxPayload.MessageSidFull,
    params.ctxPayload.MessageSid,
  ];
  const matchedMessageId = messageIds.find(
    (messageId): messageId is string =>
      typeof messageId === "string" &&
      isRecentOutboundMessageIdentity({
        channel: params.channel,
        accountId: params.accountId,
        conversationId,
        messageId,
      }),
  );
  const sourceId = params.outboundEchoSourceId?.trim();
  const matchesSource = sourceId
    ? isRecentOutboundMessageIdentity({
        channel: params.channel,
        accountId: params.accountId,
        conversationId,
        sourceId,
      })
    : false;
  if (!matchedMessageId && !matchesSource) {
    return undefined;
  }
  return dropPreparedChannelTurn(params, "outbound-echo", params.messageId ?? matchedMessageId);
}

export async function runPreparedChannelTurnCore<
  TDispatchResult = DispatchedChannelTurnResult["dispatchResult"],
>(
  params: PreparedChannelTurn<TDispatchResult>,
  options: { suppressObserveOnlyDispatch: boolean },
): Promise<ChannelTurnResult<TDispatchResult>> {
  const trace = createDiagnosticTraceContextFromActiveScope();
  return await runWithDiagnosticTraceContext(trace, async () => {
    const admission = params.admission ?? ({ kind: "dispatch" } as const);
    const outboundEchoDrop = resolveOutboundEchoDrop(params);
    if (outboundEchoDrop) {
      clearPendingHistoryAfterTurn(params.history);
      await params.runDispatchLifecycle?.onDispatchSkipped("outboundEcho");
      return outboundEchoDrop;
    }
    if (
      params.botLoopProtection &&
      recordChannelBotPairLoopAndCheckSuppression(params.botLoopProtection).suppressed
    ) {
      const botLoopDrop = dropPreparedChannelTurn(params, "bot-loop-protection");
      clearPendingHistoryAfterTurn(params.history);
      await params.runDispatchLifecycle?.onDispatchSkipped("botLoopProtection");
      return botLoopDrop;
    }
    try {
      const recordSessionKey = resolveRecordSessionKey(params);
      const emitStage = (
        stage: "record" | "dispatch",
        event: "start" | "done" | "error",
        error?: unknown,
      ) =>
        emit(params, {
          stage,
          event,
          ...(stage === "record" ? { sessionKey: recordSessionKey } : {}),
          admission: admission.kind,
          ...(event === "error" ? { error } : {}),
        });
      try {
        const sourceAgentId =
          params.ctxPayload.AgentId ?? parseAgentSessionKey(params.routeSessionKey)?.agentId;
        const recordAgentId = parseAgentSessionKey(recordSessionKey)?.agentId ?? sourceAgentId;
        const sourceSessionKey = params.ctxPayload.SessionKey ?? params.routeSessionKey;
        for (const sessionKey of new Set([sourceSessionKey, recordSessionKey])) {
          const agentId = sessionKey === recordSessionKey ? recordAgentId : sourceAgentId;
          if (!agentId) {
            continue;
          }
          const preparation = waitForAgentInputAdmission(agentId, {
            storePath: params.storePath,
            sessionKey,
            signal: getPluginServiceSchedulerBinding()?.().signal,
          });
          if (preparation) {
            log.info("channel message waiting for agent database preparation", {
              agentId,
              channel: params.channel,
              accountId: params.accountId,
            });
            emit(params, {
              stage: "record",
              event: "start",
              reason: "agent-database-preparation-pending",
            });
            await preparation;
          }
        }
        params.assertAuthority?.();
        if (params.ctxPayload.SessionTranscriptContext) {
          const { mergeSessionTranscriptContext } =
            await import("../inbound-event/session-transcript-context.runtime.js");
          await mergeSessionTranscriptContext({
            agentId: recordAgentId,
            ctx: params.ctxPayload,
            sessionKey: recordSessionKey,
            storePath: params.storePath,
          });
        }
        emitStage("record", "start");
        params.assertAuthority?.();
        await params.recordInboundSession({
          storePath: params.storePath,
          sessionKey: recordSessionKey,
          ctx: params.ctxPayload,
          groupResolution: params.record?.groupResolution,
          createIfMissing: params.record?.createIfMissing,
          updateLastRoute: params.record?.updateLastRoute,
          onRecordError: params.record?.onRecordError ?? (() => undefined),
          trackSessionMetaTask: params.record?.trackSessionMetaTask,
          assertAuthority: params.assertAuthority,
        });
        emitStage("record", "done");
        await params.afterRecord?.();
      } catch (err) {
        emitStage("record", "error", err);
        try {
          await params.onPreDispatchFailure?.(err);
        } catch {}
        throw err;
      }

      emitStage("dispatch", "start");
      let dispatchResult: TDispatchResult;
      try {
        params.assertAuthority?.();
        let processedOutcome: DispatchProcessedNote | undefined;
        if (admission.kind === "observeOnly") {
          if (options.suppressObserveOnlyDispatch) {
            await params.runDispatchLifecycle?.onDispatchSkipped("observeOnly");
          } else {
            await params.runDispatch();
          }
          dispatchResult = (params.observeOnlyDispatchResult ?? {
            queuedFinal: false,
            counts: EMPTY_CHANNEL_TURN_DISPATCH_COUNTS,
          }) as TDispatchResult;
        } else {
          ({ result: dispatchResult, processedOutcome } = await withDispatchProcessedOutcomeSink(
            () =>
              runWithChannelTurnTrace(
                params.channel,
                () => params.runDispatch(),
                readTurnOutcome,
                isDispatchInterrupted,
              ),
          ));
        }
        function maybeWarnZeroCountVisibleDispatch(): void {
          if (
            admission.kind === "observeOnly" ||
            params.ctxPayload.InternalTurnSource !== undefined
          ) {
            return;
          }
          const visibleResult = dispatchResult as ChannelTurnDispatchResultLike;
          if (visibleResult?.deferredToActiveRun) {
            return;
          }
          if (hasVisibleChannelTurnDispatch(visibleResult)) {
            return;
          }
          const cause = processedOutcome
            ? `${processedOutcome.outcome}${processedOutcome.reason ? `:${processedOutcome.reason}` : ""}`
            : undefined;
          log.warn(
            `visible channel turn dispatched with no queued reply payloads: channel=${params.channel} ` +
              `messageId=${params.messageId ?? "unknown"} sessionKey=${
                params.ctxPayload.SessionKey ?? params.routeSessionKey
              } cause=${cause ?? "unknown"}`,
          );
          emit(params, {
            stage: "dispatch",
            event: "warning",
            admission: admission.kind,
            reason: "zero-count-visible-dispatch",
          });
        }
        maybeWarnZeroCountVisibleDispatch();
      } catch (err) {
        emitStage("dispatch", "error", err);
        throw err;
      }
      emitStage("dispatch", "done");

      return {
        admission,
        dispatched: true,
        ctxPayload: params.ctxPayload,
        routeSessionKey: params.routeSessionKey,
        dispatchResult,
      };
    } finally {
      clearPendingHistoryAfterTurn(params.history);
    }
  });
}

export async function runPreparedChannelTurn<
  TDispatchResult = DispatchedChannelTurnResult["dispatchResult"],
>(params: PreparedChannelTurn<TDispatchResult>): Promise<ChannelTurnResult<TDispatchResult>> {
  return await runPreparedChannelTurnCore(params, { suppressObserveOnlyDispatch: true });
}
