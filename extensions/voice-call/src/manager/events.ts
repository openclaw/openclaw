import crypto from "node:crypto";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { redactIdentifier } from "openclaw/plugin-sdk/logging-core";
import { normalizeAgentId } from "openclaw/plugin-sdk/routing";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { isAllowlistedCaller, normalizePhoneNumber } from "../allowlist.js";
import {
  buildCallVoicemailSpeechInstructions,
  resolveCallVoicemailMessage,
} from "../call-brief.js";
import { resolveVoiceCallEffectiveConfig, resolveVoiceCallSessionKey } from "../config.js";
import { CallNeedsHangupError } from "../providers/base.js";
import { TerminalStates, type CallRecord, type EndReason, type NormalizedEvent } from "../types.js";
import {
  buildCallbackMetadata,
  callbacksAdmitted,
  findRecentOutboundCallback,
} from "./callbacks.js";
import type { CallManagerContext } from "./context.js";
import { finalizeCall } from "./lifecycle.js";
import { findCall } from "./lookup.js";
import { updateCall } from "./mutations.js";
import { endCall } from "./outbound.js";
import { appendCallReplayKey, rememberManagerReplayKey } from "./replay-keys.js";
import { addTranscriptEntry, copyCallRecord, transitionState } from "./state.js";
import {
  findCallByProviderCallIdInStore,
  findCallInStore,
  persistCallRecord,
  persistInboundRefusal,
} from "./store.js";
import { resolveTranscriptWaiter, startMaxDurationTimer } from "./timers.js";

const log = createSubsystemLogger("voice-call/events");

export type ProcessEventResult =
  | {
      kind: "ignored";
      replayable?: true;
      rejectedCapacity?: true;
      pendingRefusalSettlement?: Promise<void>;
    }
  | { kind: "processed"; replayable?: true; rejectedCapacity?: true }
  | {
      kind: "final-speech";
      call: CallRecord;
      transcript: string;
      waiterResolved: boolean;
    };

export function isCallAdmitted(
  config: CallManagerContext["config"],
  call: { direction?: CallRecord["direction"]; from?: string; isCallback: boolean },
): boolean {
  if (call.direction !== "inbound" || (call.isCallback && callbacksAdmitted(config))) {
    return true;
  }
  const { inboundPolicy: policy, allowFrom } = config;
  switch (policy) {
    case "disabled":
      log.info("Inbound call rejected: policy is disabled");
      return false;

    case "open":
      log.info("Inbound call accepted: policy is open");
      return true;

    case "allowlist":
    case "pairing": {
      const normalized = normalizePhoneNumber(call.from);
      if (!normalized) {
        log.info("Inbound call rejected: missing caller ID");
        return false;
      }
      const allowed = isAllowlistedCaller(normalized, allowFrom);
      const status = allowed ? "accepted" : "rejected";
      log.info(
        `Inbound call ${status}: caller=${redactIdentifier(call.from)} allowlisted=${allowed}`,
      );
      return allowed;
    }

    default:
      return false;
  }
}

export function resolveRetainedInboundRefusal(
  config: CallManagerContext["config"],
  retained: Pick<CallRecord, "from" | "metadata">,
  options: { from?: string; isCallback: boolean },
): "max-concurrent-calls" | "inbound-policy" | undefined {
  const reason = retained.metadata?.rejectionReason;
  if (reason === "max-concurrent-calls") {
    return reason;
  }
  if (reason !== "inbound-policy") {
    return undefined;
  }
  return isCallAdmitted(config, {
    direction: "inbound",
    from: options.from ?? retained.from,
    isCallback: options.isCallback,
  })
    ? undefined
    : "inbound-policy";
}

async function findRetainedCall(
  ctx: CallManagerContext,
  callId: string | undefined,
  providerCallId: string | undefined,
): Promise<CallRecord | undefined> {
  if (callId && (!providerCallId || providerCallId !== callId)) {
    const byInternalId = await findCallInStore(ctx.storePath, callId, ctx.stateRuntime);
    if (byInternalId) {
      return byInternalId;
    }
  }
  if (providerCallId) {
    return await findCallByProviderCallIdInStore(
      ctx.storePath,
      providerCallId,
      ctx.stateRuntime,
      providerCallId === callId ? callId : undefined,
    );
  }
  return undefined;
}

function ignoredInboundEvent(
  ctx: CallManagerContext,
  providerCallId: string,
  retained: CallRecord | undefined,
): Extract<ProcessEventResult, { kind: "ignored" }> {
  const ignored: Extract<ProcessEventResult, { kind: "ignored" }> =
    retained?.metadata?.rejectionReason === "max-concurrent-calls"
      ? { kind: "ignored", rejectedCapacity: true }
      : { kind: "ignored" };
  const pendingRefusalSettlement = ctx.rejectedProviderCallIds.has(providerCallId)
    ? ctx.getPendingCapacityRefusalSettlement?.(providerCallId)
    : undefined;
  return pendingRefusalSettlement ? { ...ignored, pendingRefusalSettlement } : ignored;
}

async function endDetectedCall(
  ctx: CallManagerContext,
  callId: string,
  reason: EndReason,
): Promise<void> {
  const result = await endCall(ctx, callId, { reason });
  if (!result.success) {
    log.warn(`Detected-call cleanup failed for ${callId}; inspect voice-call status and logs.`);
  }
}

async function playDetectedCallMessage(
  ctx: CallManagerContext,
  call: CallRecord,
  kind: "voicemail" | "notify",
): Promise<void> {
  const current = () =>
    ctx.activeCalls.get(call.callId) === call &&
    !TerminalStates.has(call.state) &&
    !ctx.isStopping();
  if (!current()) {
    return;
  }
  const statusKey = kind === "voicemail" ? "voicemailStatus" : "notifyStatus";
  const errorKey = kind === "voicemail" ? "voicemailError" : "notifyError";
  const message =
    kind === "voicemail" ? resolveCallVoicemailMessage(call) : call.metadata?.initialMessage;
  try {
    if (typeof message !== "string" || !message.trim()) {
      throw new Error("Call message is unavailable");
    }
    if (
      !(await updateCall(ctx, call, (next) => {
        next.metadata = { ...next.metadata, [statusKey]: "playing" };
        delete next.metadata.initialMessage;
        addTranscriptEntry(next, "bot", message);
      })) ||
      !current()
    ) {
      return;
    }
    const realtimePlayback =
      kind === "voicemail"
        ? ctx.playRealtimeVoicemail?.(call.callId, buildCallVoicemailSpeechInstructions(call))
        : undefined;
    if (realtimePlayback) {
      await realtimePlayback;
      if (!current()) {
        return;
      }
      const ended = await endCall(ctx, call.callId, { reason: "voicemail" });
      if (!ended.success) {
        throw new Error(ended.error ?? "Voicemail hangup failed");
      }
      return;
    }
    await ctx.beforeCarrierPlayback?.(call.callId);
    if (!current()) {
      return;
    }
    if (!ctx.provider?.playMessageAndHangup || !call.providerCallId) {
      throw new Error("Carrier message playback is unavailable");
    }
    await ctx.provider.playMessageAndHangup({
      callId: call.callId,
      providerCallId: call.providerCallId,
      text: message,
    });
  } catch (error) {
    if (current()) {
      await updateCall(ctx, call, (next) => {
        next.metadata = {
          ...next.metadata,
          [statusKey]: "failed",
          [errorKey]: formatErrorMessage(error),
        };
      });
      if (current()) {
        await endDetectedCall(ctx, call.callId, "error");
      }
    }
  }
}

async function hangUpAfterCarrierError(
  ctx: CallManagerContext,
  callId: string,
  error: string,
): Promise<void> {
  log.warn(`Hanging up call ${callId} after a carrier error: ${error}`);
  const result = await endCall(ctx, callId, { reason: "error" });
  if (!result.success) {
    log.warn(
      `Failed to hang up call ${callId} after a carrier error; the call stays active: ${result.error ?? "unknown error"}`,
    );
  }
}

export async function processEvent(
  ctx: CallManagerContext,
  event: NormalizedEvent,
): Promise<ProcessEventResult> {
  if (event.type === "call.ended" || (event.type === "call.error" && !event.retryable)) {
    const call =
      findCall({
        activeCalls: ctx.activeCalls,
        providerCallIdMap: ctx.providerCallIdMap,
        callIdOrProviderCallId: event.callId,
      }) ??
      (event.providerCallId
        ? findCall({
            activeCalls: ctx.activeCalls,
            providerCallIdMap: ctx.providerCallIdMap,
            callIdOrProviderCallId: event.providerCallId,
          })
        : undefined);
    if (call && ctx.beforeCallEnd) {
      try {
        await ctx.beforeCallEnd(call);
      } catch (error) {
        log.warn(
          `Failed to drain final transcript for ${call.callId}: ${formatErrorMessage(error)}`,
        );
      }
    }
  }
  return ctx.mutationQueue.enqueue("state", () => processEventInQueue(ctx, event));
}

async function processEventInQueue(
  ctx: CallManagerContext,
  event: NormalizedEvent,
): Promise<ProcessEventResult> {
  const dedupeKey = event.dedupeKey || event.id;
  if (ctx.processedEventIds.has(dedupeKey)) {
    const activeCall =
      findCall({
        activeCalls: ctx.activeCalls,
        providerCallIdMap: ctx.providerCallIdMap,
        callIdOrProviderCallId: event.callId,
      }) ??
      (event.providerCallId
        ? findCall({
            activeCalls: ctx.activeCalls,
            providerCallIdMap: ctx.providerCallIdMap,
            callIdOrProviderCallId: event.providerCallId,
          })
        : undefined);
    if (activeCall) {
      return { kind: "ignored" };
    }
    const lookupId = event.callId ?? event.providerCallId;
    if (event.direction === "inbound" && lookupId) {
      const retained = await findRetainedCall(ctx, event.callId, event.providerCallId);
      const pid = event.providerCallId ?? lookupId;
      if (
        retained?.metadata?.rejectionReason === "max-concurrent-calls" ||
        ctx.rejectedProviderCallIds.has(pid)
      ) {
        return ignoredInboundEvent(ctx, pid, retained);
      }
      if (
        retained?.metadata?.rejectionReason !== "inbound-policy" ||
        resolveRetainedInboundRefusal(ctx.config, retained, {
          from: event.from,
          isCallback: (await findRecentOutboundCallback(ctx, event.from)) !== undefined,
        }) !== undefined
      ) {
        return { kind: "ignored" };
      }
    } else {
      return { kind: "ignored" };
    }
  }

  let call = findCall({
    activeCalls: ctx.activeCalls,
    providerCallIdMap: ctx.providerCallIdMap,
    callIdOrProviderCallId: event.callId,
  });

  let providerCallId = event.providerCallId;
  let retained: CallRecord | undefined;
  if (!call) {
    retained = await findRetainedCall(ctx, event.callId, providerCallId);
    const retainedRejection = retained?.metadata?.rejectionReason;
    if (
      retained &&
      retainedRejection !== "inbound-policy" &&
      retainedRejection !== "max-concurrent-calls"
    ) {
      call = ctx.activeCalls.get(retained.callId);
      if (!call) {
        return TerminalStates.has(retained.state)
          ? { kind: "ignored" }
          : { kind: "ignored", replayable: true };
      }
    }
  }
  if (call && providerCallId && providerCallId !== call.providerCallId) {
    const providerOwner =
      providerCallId === event.callId && retained
        ? retained
        : await findCallByProviderCallIdInStore(ctx.storePath, providerCallId, ctx.stateRuntime);
    if (providerOwner?.callId === call.callId) {
      providerCallId = call.providerCallId;
    }
  }
  if (!call && providerCallId && event.direction) {
    const callback =
      event.direction === "inbound" ? await findRecentOutboundCallback(ctx, event.from) : undefined;
    const pid = providerCallId;
    if (event.direction === "inbound" && ctx.rejectedProviderCallIds.has(pid)) {
      return ignoredInboundEvent(ctx, pid, retained);
    }
    const pendingAdmissionKey =
      event.direction === "inbound"
        ? ctx.pendingCallAdmissions.has(pid)
          ? pid
          : event.callId && ctx.pendingCallAdmissions.has(event.callId)
            ? event.callId
            : undefined
        : undefined;
    const policyAdmitted = isCallAdmitted(ctx.config, {
      direction: event.direction,
      from: event.from,
      isCallback: callback !== undefined,
    });
    const retainedRefusal =
      event.direction === "inbound" && retained
        ? resolveRetainedInboundRefusal(ctx.config, retained, {
            from: event.from,
            isCallback: callback !== undefined,
          })
        : undefined;
    const retainedCapacityRejected = retainedRefusal === "max-concurrent-calls";
    const reservedSlot = pendingAdmissionKey !== undefined;
    const admissionCount =
      ctx.activeCalls.size + ctx.pendingCallAdmissions.size - (reservedSlot ? 1 : 0);
    const terminalReason =
      event.direction !== "inbound"
        ? undefined
        : event.type === "call.ended"
          ? event.reason
          : event.type === "call.error" && !event.retryable
            ? "error"
            : undefined;
    const concurrencyReached =
      !terminalReason &&
      event.direction === "inbound" &&
      admissionCount >= ctx.config.maxConcurrentCalls;
    if (!policyAdmitted || concurrencyReached || retainedCapacityRejected) {
      if (pendingAdmissionKey) {
        ctx.pendingCallAdmissions.delete(pendingAdmissionKey);
      }
      const rejectionReason =
        retainedCapacityRejected || (policyAdmitted && concurrencyReached)
          ? "max-concurrent-calls"
          : "inbound-policy";
      const rejectionResult: ProcessEventResult =
        rejectionReason === "max-concurrent-calls"
          ? { kind: "processed", rejectedCapacity: true }
          : { kind: "processed" };
      if (!ctx.provider) {
        log.warn(
          `Inbound call rejected (${rejectionReason}) but no provider to hang up (providerCallId: ${pid}, caller=${redactIdentifier(event.from)}); call will time out on provider side.`,
        );
        return { kind: "ignored" };
      }
      const callId = event.callId ?? pid;
      const now = Date.now();
      const processedEventIds = retained?.processedEventIds ? [...retained.processedEventIds] : [];
      if (!processedEventIds.includes(dedupeKey)) {
        appendCallReplayKey(processedEventIds, dedupeKey);
      }
      const settlement = createDeferred<void>();
      void settlement.promise.catch(() => {});
      rememberManagerReplayKey(ctx.rejectedProviderCallIds, pid);
      ctx.registerInboundRefusalSettlement?.(pid, settlement.promise);
      try {
        const record: CallRecord = retained
          ? copyCallRecord(retained)
          : {
              callId: event.callId ?? pid,
              providerCallId: pid,
              provider: ctx.provider.name,
              direction: "inbound" as const,
              state: "hangup-bot" as const,
              from: event.from || "unknown",
              to: event.to || ctx.config.fromNumber || "unknown",
              startedAt: event.timestamp || now,
              endedAt: now,
              endReason: "hangup-bot" as const,
              transcript: [],
              processedEventIds,
              metadata: { rejectionReason },
            };
        if (retained) {
          record.processedEventIds = processedEventIds;
          record.metadata = { ...record.metadata, rejectionReason };
        }
        if (rejectionReason === "max-concurrent-calls") {
          if (event.realtimeRefusalKey) {
            record.metadata = { ...record.metadata, realtimeRefusalKey: event.realtimeRefusalKey };
          }
          await persistInboundRefusal(ctx.storePath, record, ctx.stateRuntime);
        } else {
          await persistCallRecord(ctx.storePath, record, ctx.stateRuntime);
        }
      } catch (error) {
        ctx.rejectedProviderCallIds.delete(pid);
        settlement.reject(error);
        throw error;
      }
      settlement.resolve();
      if (ctx.isStopping()) {
        return rejectionResult;
      }
      rememberManagerReplayKey(ctx.processedEventIds, dedupeKey);
      log.info(
        rejectionReason === "max-concurrent-calls"
          ? `Rejecting inbound call at concurrency limit (${ctx.config.maxConcurrentCalls}): ${pid}`
          : `Rejecting inbound call by policy: ${pid}`,
      );
      ctx.trackCallWork(
        ctx.provider
          .hangupCall({
            callId,
            providerCallId: pid,
            reason: "hangup-bot",
          })
          .catch((err: unknown) => {
            ctx.rejectedProviderCallIds.delete(pid);
            const message = formatErrorMessage(err);
            log.warn(`Failed to reject inbound call ${pid}: ${message}`);
          }),
      );
      return rejectionResult;
    }

    const callId = crypto.randomUUID();
    const from = event.from || "unknown";
    const to = event.to || ctx.config.fromNumber || "unknown";
    const { config: effectiveConfig, numberRouteKey } = resolveVoiceCallEffectiveConfig(
      ctx.config,
      event.direction === "inbound" ? to : undefined,
    );
    const agentId = normalizeAgentId(callback?.agentId ?? effectiveConfig.agentId);
    const pendingKey =
      pendingAdmissionKey ?? (event.direction === "inbound" ? providerCallId : callId);
    if (!terminalReason && !pendingAdmissionKey) {
      ctx.pendingCallAdmissions.add(pendingKey);
    }
    if (!terminalReason && event.direction === "inbound") {
      ctx.claimInboundAdmission?.(pendingKey);
    }
    call = {
      callId,
      providerCallId,
      provider: ctx.provider?.name || "twilio",
      direction: event.direction,
      state: "ringing",
      from,
      to,
      sessionKey: resolveVoiceCallSessionKey({
        config: { ...effectiveConfig, agentId },
        callId,
        phone: event.direction === "outbound" ? to : from,
        coreSession: ctx.coreSession,
      }),
      agentId,
      startedAt: Date.now(),
      transcript: [],
      processedEventIds: [],
      metadata: {
        initialMessage:
          event.direction === "inbound"
            ? effectiveConfig.inboundGreeting || "Hello! How can I help you today?"
            : undefined,
        ...(numberRouteKey ? { numberRouteKey } : {}),
        ...(callback ? buildCallbackMetadata(callback, effectiveConfig) : {}),
      },
    };
    if (terminalReason) {
      call.state = terminalReason;
      call.endedAt = event.timestamp;
      call.endReason = terminalReason;
      call.processedEventIds = [dedupeKey];
      await persistCallRecord(ctx.storePath, call, ctx.stateRuntime);
      if (pendingAdmissionKey) {
        ctx.pendingCallAdmissions.delete(pendingAdmissionKey);
      }
      ctx.releaseStreamSessionsForCall?.(callId, providerCallId);
      rememberManagerReplayKey(ctx.processedEventIds, dedupeKey);
      event.callId = callId;
      void ctx.onCallUpdated?.(call);
      return { kind: "processed" };
    }
    let persisted = false;
    try {
      await persistCallRecord(ctx.storePath, call, ctx.stateRuntime);
      ctx.activeCalls.set(callId, call);
      ctx.providerCallIdMap.set(providerCallId, callId);
      persisted = true;
    } finally {
      if (event.direction === "inbound" && ctx.finishInboundAdmission) {
        ctx.finishInboundAdmission(pendingKey, persisted);
      } else {
        ctx.pendingCallAdmissions.delete(pendingKey);
      }
    }
    log.info(`Created ${event.direction} call record: ${callId} caller=${redactIdentifier(from)}`);
    event.callId = call.callId;
  }

  if (!call) {
    return { kind: "ignored", replayable: true };
  }

  const activeCall = copyCallRecord(call);
  if (event.answeredBy) {
    activeCall.metadata = {
      ...activeCall.metadata,
      answeredByFirst:
        activeCall.metadata?.answeredByFirst ?? activeCall.metadata?.answeredBy ?? event.answeredBy,
      answeredBy: event.answeredBy,
    };
  }
  const previousProviderCallId = call.providerCallId;
  const shouldCommitReplayKey = !(event.type === "call.error" && event.retryable);
  const effects: Array<() => void> = [];
  let result: ProcessEventResult = { kind: "processed" };
  const startDurationTimer = () => {
    startMaxDurationTimer({
      ctx,
      callId: activeCall.callId,
      onTimeout: (callId) => endCall(ctx, callId, { reason: "timeout" }),
    });
  };
  const prepareLiveDurationTimer = () => {
    if (!activeCall.answeredAt) {
      activeCall.answeredAt = event.timestamp;
      effects.push(startDurationTimer);
    }
  };
  const publishProviderCallId = (terminal = false) => {
    if (!providerCallId || providerCallId === previousProviderCallId) {
      return;
    }
    if (!terminal) {
      ctx.providerCallIdMap.set(providerCallId, activeCall.callId);
    }
    if (previousProviderCallId) {
      const mapped = ctx.providerCallIdMap.get(previousProviderCallId);
      if (mapped === activeCall.callId) {
        ctx.providerCallIdMap.delete(previousProviderCallId);
      }
    }
  };

  if (providerCallId && providerCallId !== activeCall.providerCallId) {
    activeCall.providerCallId = providerCallId;
  }
  if (shouldCommitReplayKey) {
    appendCallReplayKey(activeCall.processedEventIds, dedupeKey);
  }

  if (
    event.answeredBy &&
    event.type !== "call.ended" &&
    event.type !== "call.error" &&
    activeCall.direction === "outbound" &&
    ctx.config.voicemail.detection === "twilio" &&
    (activeCall.provider === "twilio" || activeCall.provider === "mock")
  ) {
    const detectedCall = call;
    const machine = event.answeredBy.startsWith("machine_");
    if (machine && !activeCall.metadata?.voicemailStatus) {
      if (ctx.config.voicemail.onMachine === "hang-up") {
        activeCall.metadata = { ...activeCall.metadata, voicemailStatus: "hang-up" };
        delete activeCall.metadata.pendingNotifyAmd;
        effects.push(() =>
          ctx.trackCallWork(endDetectedCall(ctx, detectedCall.callId, "voicemail")),
        );
      } else if (event.answeredBy.startsWith("machine_end_")) {
        activeCall.metadata = { ...activeCall.metadata, voicemailStatus: "pending" };
        delete activeCall.metadata.pendingNotifyAmd;
        effects.push(() =>
          ctx.trackCallWork(playDetectedCallMessage(ctx, detectedCall, "voicemail")),
        );
      }
    } else if (
      activeCall.metadata?.pendingNotifyAmd &&
      (event.answeredBy === "human" || event.answeredBy === "unknown")
    ) {
      activeCall.metadata = { ...activeCall.metadata, notifyStatus: "pending" };
      delete activeCall.metadata.pendingNotifyAmd;
      effects.push(() => ctx.trackCallWork(playDetectedCallMessage(ctx, detectedCall, "notify")));
    } else if (activeCall.metadata?.pendingNotifyAmd && event.answeredBy === "fax") {
      activeCall.metadata = {
        ...activeCall.metadata,
        notifyStatus: "failed",
        notifyError: "A fax answered the call",
      };
      delete activeCall.metadata.pendingNotifyAmd;
      effects.push(() => ctx.trackCallWork(endDetectedCall(ctx, detectedCall.callId, "failed")));
    }
  }
  const carrierStatusKey =
    activeCall.metadata?.voicemailStatus === "playing"
      ? "voicemailStatus"
      : activeCall.metadata?.notifyStatus === "playing"
        ? "notifyStatus"
        : undefined;

  switch (event.type) {
    case "call.initiated": {
      transitionState(activeCall, "initiated");
      const inboundProvider = ctx.provider;
      const inboundProviderCallId = activeCall.providerCallId;
      const answerInboundCall = inboundProvider?.answerCall?.bind(inboundProvider);
      if (activeCall.direction === "inbound" && inboundProviderCallId && answerInboundCall) {
        effects.push(() => {
          const issueStreamSession = ctx.streamSessionIssuer;
          const issueStream =
            ctx.config.realtime?.enabled && inboundProvider?.name === "telnyx" && issueStreamSession
              ? () => {
                  const session = issueStreamSession({
                    providerName: "telnyx",
                    callId: activeCall.callId,
                    from: activeCall.from,
                    to: activeCall.to,
                    direction: "inbound",
                  });
                  return session
                    ? { streamUrl: session.streamUrl, streamAuthToken: session.token }
                    : undefined;
                }
              : undefined;
          ctx.trackCallWork(
            answerInboundCall({
              callId: activeCall.callId,
              providerCallId: inboundProviderCallId,
              ...(issueStream ? { issueStream } : {}),
            }).catch(async (err: unknown) => {
              const message = formatErrorMessage(err);
              log.warn(`Failed to answer inbound call ${activeCall.providerCallId}: ${message}`);
              if (err instanceof CallNeedsHangupError) {
                await hangUpAfterCarrierError(ctx, activeCall.callId, message);
              }
            }),
          );
        });
      }
      break;
    }

    case "call.ringing":
      transitionState(activeCall, "ringing");
      break;

    case "call.answered":
      activeCall.answeredAt = event.timestamp;
      transitionState(activeCall, "answered");
      effects.push(startDurationTimer, () => ctx.onCallAnswered?.(call));
      break;

    case "call.amd":
      break;

    case "call.active":
      transitionState(activeCall, "active");
      break;

    case "call.speaking":
    case "call.assistant-speech":
      prepareLiveDurationTimer();
      transitionState(activeCall, "speaking");
      if (event.type === "call.assistant-speech" && event.transcript.trim()) {
        addTranscriptEntry(activeCall, "bot", event.transcript, event.timestamp);
      }
      break;

    case "call.speech":
      if (event.isFinal && event.transcript.trim()) {
        const waiter = ctx.transcriptWaiters.get(activeCall.callId);
        if (waiter?.turnToken && waiter.turnToken !== event.turnToken) {
          log.warn(`Ignoring speech event with mismatched turn token for ${activeCall.callId}`);
          result = { kind: "ignored" };
          break;
        }
        addTranscriptEntry(activeCall, "user", event.transcript, event.timestamp);
        const speechResult: Extract<ProcessEventResult, { kind: "final-speech" }> = {
          kind: "final-speech",
          call,
          transcript: event.transcript,
          waiterResolved: false,
        };
        result = speechResult;
        if (waiter) {
          effects.push(() => {
            if (ctx.transcriptWaiters.get(activeCall.callId) === waiter) {
              speechResult.waiterResolved = resolveTranscriptWaiter(
                ctx,
                activeCall.callId,
                event.transcript,
                event.turnToken,
              );
            }
          });
        }
      }
      if (event.transcript.trim()) {
        effects.push(() => ctx.onCallerSpeech?.(call));
      }
      prepareLiveDurationTimer();
      transitionState(activeCall, "listening");
      break;

    case "call.silence":
    case "call.dtmf":
      break;

    case "call.media-failed":
      if (activeCall.direction !== "outbound" || activeCall.metadata?.mode !== "notify") {
        effects.push(() =>
          ctx.trackCallWork(hangUpAfterCarrierError(ctx, activeCall.callId, event.error)),
        );
      }
      break;

    case "call.error":
    case "call.ended":
      if (event.type === "call.error" && event.retryable) {
        result = { kind: "processed", replayable: true };
        break;
      }
      if (carrierStatusKey) {
        const errorKey = carrierStatusKey === "voicemailStatus" ? "voicemailError" : "notifyError";
        activeCall.metadata = {
          ...activeCall.metadata,
          [carrierStatusKey]:
            event.type === "call.ended" && event.reason === "completed" ? "left" : "failed",
          ...(event.type === "call.error" ? { [errorKey]: event.error } : {}),
        };
      }
      await finalizeCall({
        ctx,
        call,
        preparedCall: activeCall,
        endReason:
          event.type === "call.error"
            ? "error"
            : event.reason === "completed" && carrierStatusKey === "voicemailStatus"
              ? "voicemail"
              : event.reason,
        endedAt: event.timestamp,
        transcriptRejectReason:
          event.type === "call.error" ? `Call error: ${event.error}` : undefined,
      });
      publishProviderCallId(true);
      rememberManagerReplayKey(ctx.processedEventIds, dedupeKey);
      return { kind: "processed" };
  }

  await persistCallRecord(ctx.storePath, activeCall, ctx.stateRuntime);
  Object.assign(call, activeCall);
  publishProviderCallId();
  if (shouldCommitReplayKey) {
    rememberManagerReplayKey(ctx.processedEventIds, dedupeKey);
  }
  if (!ctx.isStopping()) {
    void ctx.onCallUpdated?.(call);
    for (const effect of effects) {
      effect();
    }
  }
  return result;
}
