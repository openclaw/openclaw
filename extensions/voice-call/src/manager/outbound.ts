import crypto from "node:crypto";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { normalizeAgentId } from "openclaw/plugin-sdk/routing";
import {
  readCallOwnerCeiling,
  readCallToolPolicyCeilingSessionKey,
} from "../call-tool-policy-ceiling.js";
import {
  resolveVoiceCallEffectiveConfig,
  resolveVoiceCallNumberRouteKeyForCall,
  resolveVoiceCallSessionKey,
  type CallMode,
} from "../config.js";
import { VOICE_CALL_PROVIDER_API_TIMEOUT_MS } from "../providers/base.js";
import { resolvePreferredTtsVoice } from "../tts-provider-voice.js";
import {
  type EndReason,
  TerminalStates,
  type CallId,
  type CallRecord,
  type OutboundCallOptions,
} from "../types.js";
import { mapVoiceToPolly } from "../voice-mapping.js";
import type { CallEndResult, CallManagerContext } from "./context.js";
import { finalizeCall } from "./lifecycle.js";
import { getCallByProviderCallId } from "./lookup.js";
import { updateCall } from "./mutations.js";
import { addTranscriptEntry, copyCallRecord, transitionState } from "./state.js";
import { persistCallRecord } from "./store.js";
import { resolveVoiceCallSecondsTimerDelayMs } from "./timer-delays.js";
import { clearTranscriptWaiter, startMaxDurationTimer, waitForFinalTranscript } from "./timers.js";
import { generateDtmfRedirectTwiml, generateNotifyTwiml } from "./twiml.js";

type EndCallContext = Pick<
  CallManagerContext,
  | "activeCalls"
  | "providerCallIdMap"
  | "provider"
  | "storePath"
  | "stateRuntime"
  | "transcriptWaiters"
  | "maxDurationTimers"
  | "notifyHangupTimers"
  | "endCallOperations"
  | "mutationQueue"
  | "beforeCallEnd"
>;

type ConnectedCallContext = Pick<CallManagerContext, "activeCalls" | "provider">;

function lookupConnectedCall(ctx: ConnectedCallContext, callId: CallId) {
  const call = ctx.activeCalls.get(callId);
  if (!call) {
    return { kind: "error" as const, error: "Call not found" };
  }
  if (!ctx.provider || !call.providerCallId) {
    return { kind: "error" as const, error: "Call not connected" };
  }
  if (TerminalStates.has(call.state)) {
    return { kind: "ended" as const, call };
  }
  return { kind: "ok" as const, call, providerCallId: call.providerCallId, provider: ctx.provider };
}

function requireConnectedCall(ctx: CallManagerContext, callId: CallId) {
  const lookup = lookupConnectedCall(ctx, callId);
  return lookup.kind === "ended" ? { kind: "error" as const, error: "Call has ended" } : lookup;
}

function isCurrentCall(ctx: Pick<CallManagerContext, "activeCalls">, call: CallRecord): boolean {
  return ctx.activeCalls.get(call.callId) === call && !TerminalStates.has(call.state);
}

function validateDtmfDigits(digits: string): string | null {
  return /^[0-9*#wWpP,]+$/.test(digits)
    ? null
    : "digits may only contain digits, *, #, comma, w, p";
}

const PLACEMENT_RECOVERY_GRACE_MS = 5_000;
const STREAM_RECOVERY_TTL_MARGIN_MS = 5_000;

function effectiveRingTimeoutMs(ctx: CallManagerContext): number {
  return ctx.provider?.name === "telnyx"
    ? Math.max(5, Math.min(Math.floor(ctx.config.ringTimeoutMs / 1_000), 600)) * 1_000
    : ctx.config.ringTimeoutMs;
}

function armPlacementRecoveryExpiry(ctx: CallManagerContext, callRecord: CallRecord): void {
  const currentCall = ctx.activeCalls.get(callRecord.callId);
  if (
    currentCall !== callRecord ||
    currentCall.answeredAt ||
    TerminalStates.has(currentCall.state)
  ) {
    return;
  }
  startMaxDurationTimer({
    ctx,
    callId: callRecord.callId,
    timeoutMs: effectiveRingTimeoutMs(ctx) + PLACEMENT_RECOVERY_GRACE_MS,
    onTimeout: async (timedOutCallId): Promise<CallEndResult> => {
      const current = ctx.activeCalls.get(timedOutCallId);
      if (!current || current.answeredAt || TerminalStates.has(current.state)) {
        return { success: true };
      }
      await ctx.mutationQueue.enqueue("state", async () => {
        const latest = ctx.activeCalls.get(timedOutCallId);
        if (
          !latest ||
          latest !== current ||
          latest.answeredAt ||
          TerminalStates.has(latest.state)
        ) {
          return;
        }
        await finalizeCall({ ctx, call: latest, endReason: "failed" });
      });
      return { success: true };
    },
  });
}

export async function initiateCall(
  ctx: CallManagerContext,
  to: string,
  sessionKey?: string,
  opts: OutboundCallOptions = {},
): Promise<{ callId: CallId; success: boolean; error?: string }> {
  const initialMessage = opts.message;
  const mode = opts.mode ?? ctx.config.outbound.defaultMode;
  const dtmfSequence = opts.dtmfSequence;
  const requesterSessionKey = opts.requesterSessionKey?.trim();
  const placingCall = opts.placingCallId ? ctx.activeCalls.get(opts.placingCallId) : undefined;
  const originRequesterSessionKey = placingCall
    ? readCallToolPolicyCeilingSessionKey(placingCall)
    : undefined;
  const agentId = normalizeAgentId(opts.agentId ?? ctx.config.agentId);
  const brief = opts.brief;
  if (dtmfSequence) {
    const validationError = validateDtmfDigits(dtmfSequence);
    if (validationError) {
      return { callId: "", success: false, error: validationError };
    }
    if (mode !== "conversation") {
      return {
        callId: "",
        success: false,
        error: "dtmfSequence requires conversation mode",
      };
    }
  }

  if (!ctx.provider) {
    return { callId: "", success: false, error: "Provider not initialized" };
  }
  if (!ctx.webhookUrl) {
    return { callId: "", success: false, error: "Webhook URL not configured" };
  }

  if (ctx.activeCalls.size + ctx.pendingCallAdmissions.size >= ctx.config.maxConcurrentCalls) {
    return {
      callId: "",
      success: false,
      error: `Maximum concurrent calls (${ctx.config.maxConcurrentCalls}) reached`,
    };
  }

  const callId = crypto.randomUUID();
  const from = ctx.config.fromNumber || (ctx.provider.name === "mock" ? "+15550000000" : undefined);
  if (!from) {
    return { callId: "", success: false, error: "fromNumber not configured" };
  }

  const pendingNotifyAmd =
    mode === "notify" &&
    Boolean(initialMessage) &&
    ctx.provider.name === "twilio" &&
    ctx.config.voicemail?.detection === "twilio";
  const callRecord: CallRecord = {
    callId,
    provider: ctx.provider.name,
    direction: "outbound",
    state: "initiated",
    from,
    to,
    sessionKey: resolveVoiceCallSessionKey({
      config: { ...ctx.config, agentId },
      callId,
      phone: to,
      explicitSessionKey: sessionKey,
      coreSession: ctx.coreSession,
    }),
    agentId,
    startedAt: Date.now(),
    transcript: [],
    processedEventIds: [],
    metadata: {
      ...(initialMessage && { initialMessage }),
      mode,
      ...(pendingNotifyAmd ? { pendingNotifyAmd: true } : {}),
      ...(ctx.config.voicemail?.detection === "twilio" &&
      (ctx.provider.name === "twilio" || ctx.provider.name === "mock")
        ? { voicemailManagedByHost: true }
        : {}),
      ...(requesterSessionKey ? { requesterSessionKey } : {}),
      ...(originRequesterSessionKey ? { originRequesterSessionKey } : {}),
      ...(opts.senderIsOwner === false ||
      (placingCall && readCallOwnerCeiling(placingCall) === false)
        ? { senderIsOwner: false }
        : {}),
      ...(opts.sessionCreation ? { sessionCreation: opts.sessionCreation } : {}),
      ...(brief ? { brief } : {}),
      ...(brief?.maxDurationSeconds
        ? { maxDurationSeconds: Math.min(brief.maxDurationSeconds, ctx.config.maxDurationSeconds) }
        : {}),
    },
  };

  ctx.pendingCallAdmissions.add(callId);
  try {
    const hasOpening = Boolean(initialMessage?.trim());
    if (
      mode === "conversation" &&
      ctx.getRealtimeConversationUnavailableReason &&
      (hasOpening || ctx.config.realtime?.consultPolicy === "always")
    ) {
      const error = await ctx.getRealtimeConversationUnavailableReason(agentId, hasOpening);
      if (error) {
        return { callId: "", success: false, error };
      }
    }
    await ctx.mutationQueue.enqueue("state", async () => {
      await persistCallRecord(ctx.storePath, callRecord, ctx.stateRuntime);
      ctx.activeCalls.set(callId, callRecord);
      ctx.pendingCallAdmissions.delete(callId);
    });
  } finally {
    ctx.pendingCallAdmissions.delete(callId);
  }

  let issuedStreamSession: { token: string; streamUrl: string } | undefined;
  let placementFailed = false;
  let placementOutcomeUnresolved = false;
  let providerIdWriteFailed = false;
  let acceptedProviderCallId: string | undefined;
  try {
    if (ctx.isStopping()) {
      throw new Error("Voice Call manager is stopping");
    }
    let inlineTwiml: string | undefined;
    let preConnectTwiml: string | undefined;
    if (pendingNotifyAmd) {
      inlineTwiml = '<Response><Pause length="60"/></Response>';
    } else if (mode === "notify" && initialMessage) {
      const pollyVoice = mapVoiceToPolly(resolvePreferredTtsVoice(ctx.config));
      inlineTwiml = generateNotifyTwiml(initialMessage, pollyVoice);
      console.log(`[voice-call] Using inline TwiML for notify mode (voice: ${pollyVoice})`);
    } else if (dtmfSequence) {
      preConnectTwiml = generateDtmfRedirectTwiml(dtmfSequence, ctx.webhookUrl);
      console.log(
        `[voice-call] Using pre-connect DTMF TwiML for call ${callId} (digits=${dtmfSequence.length}, initialMessage=${initialMessage ? "yes" : "no"})`,
      );
    }

    const streamSession =
      ctx.config.realtime?.enabled && ctx.provider.name === "telnyx" && ctx.streamSessionIssuer
        ? ctx.streamSessionIssuer({
            providerName: "telnyx",
            callId,
            from,
            to,
            direction: "outbound",
            ttlMs:
              VOICE_CALL_PROVIDER_API_TIMEOUT_MS +
              effectiveRingTimeoutMs(ctx) +
              PLACEMENT_RECOVERY_GRACE_MS +
              STREAM_RECOVERY_TTL_MARGIN_MS,
          })
        : undefined;
    issuedStreamSession = streamSession;
    if (
      ctx.config.realtime?.enabled &&
      ctx.provider.name === "telnyx" &&
      ctx.streamSessionIssuer &&
      !streamSession &&
      mode === "conversation"
    ) {
      throw new Error(
        "Realtime stream capacity is temporarily unavailable; retry when capacity frees",
      );
    }

    let result: Awaited<ReturnType<typeof ctx.provider.initiateCall>>;
    try {
      result = await ctx.provider.initiateCall({
        callId,
        from,
        to,
        webhookUrl: ctx.webhookUrl,
        inlineTwiml,
        preConnectTwiml,
        ...(ctx.config.voicemail?.detection === "twilio"
          ? { voicemail: ctx.config.voicemail }
          : {}),
        ...(streamSession
          ? { streamUrl: streamSession.streamUrl, streamAuthToken: streamSession.token }
          : {}),
      });
    } catch (error) {
      const definitiveFailure = ctx.provider.isDefinitiveCallPlacementFailure?.(error);
      placementFailed = definitiveFailure === true;
      placementOutcomeUnresolved = definitiveFailure === false;
      throw error;
    }

    acceptedProviderCallId = result.providerCallId;
    try {
      await ctx.mutationQueue.enqueue("state", async () => {
        if (!isCurrentCall(ctx, callRecord) || callRecord.providerCallId) {
          return;
        }
        const next = copyCallRecord(callRecord);
        next.providerCallId = result.providerCallId;
        await persistCallRecord(ctx.storePath, next, ctx.stateRuntime);
        Object.assign(callRecord, next);
        ctx.providerCallIdMap.set(result.providerCallId, callId);
      });
    } catch (error) {
      providerIdWriteFailed = true;
      throw error;
    }
    console.log(
      `[voice-call] Outbound call initiated: callId=${callId} providerCallId=${callRecord.providerCallId ?? result.providerCallId} mode=${mode} preConnectDtmf=${preConnectTwiml ? "yes" : "no"} initialMessage=${initialMessage ? "yes" : "no"}`,
    );

    return { callId, success: true };
  } catch (err) {
    if (placementFailed && issuedStreamSession) {
      ctx.releaseStreamSession?.(issuedStreamSession.token);
    }
    let errorMessage = formatErrorMessage(err);
    const recoverAcceptedTelnyxCall = providerIdWriteFailed && ctx.provider.name === "telnyx";
    if (placementOutcomeUnresolved || recoverAcceptedTelnyxCall) {
      if (
        recoverAcceptedTelnyxCall &&
        acceptedProviderCallId &&
        ctx.activeCalls.get(callId) === callRecord &&
        !callRecord.providerCallId
      ) {
        callRecord.providerCallId = acceptedProviderCallId;
        ctx.providerCallIdMap.set(acceptedProviderCallId, callId);
      }
      armPlacementRecoveryExpiry(ctx, callRecord);
      if (placementOutcomeUnresolved) {
        errorMessage = `${ctx.provider.name} placement outcome is unconfirmed: ${errorMessage}. The carrier may have placed call ${callId}; check it with openclaw voicecall status --call-id ${callId} before dialing again. Ending is available only after a carrier callback binds the provider call ID; otherwise the unanswered recovery timer clears the local call.`;
      } else {
        errorMessage = `Telnyx accepted call ${callId}${acceptedProviderCallId ? ` (provider call ${acceptedProviderCallId})` : ""}, but saving the call failed: ${errorMessage}. The call may remain active for carrier callback recovery; check with openclaw voicecall status --call-id ${callId} or end with openclaw voicecall end --call-id ${callId} before dialing again.`;
      }
    } else {
      await ctx.mutationQueue.enqueue("state", () =>
        finalizeCall({
          ctx,
          call: callRecord,
          endReason: "failed",
        }),
      );
    }

    return {
      callId,
      success: false,
      error: errorMessage,
    };
  }
}

export type SpeakOptions = {
  listenAfterPlayback?: boolean;
  turnToken?: string;
  isCurrent?: () => boolean;
};

export async function speak(
  ctx: CallManagerContext,
  callId: CallId,
  text: string,
  options?: SpeakOptions,
): Promise<{ success: boolean; error?: string }> {
  const connected = requireConnectedCall(ctx, callId);
  if (connected.kind === "error") {
    return { success: false, error: connected.error };
  }
  const { call, providerCallId, provider } = connected;

  let speakingCommitted = false;
  try {
    let startTimer = false;
    speakingCommitted = await updateCall(
      ctx,
      call,
      (next) => {
        if (!next.answeredAt) {
          next.answeredAt = Date.now();
          startTimer = true;
        }
        transitionState(next, "speaking");
      },
      options?.isCurrent,
    );
    if (options?.isCurrent) {
      await ctx.mutationQueue.enqueue("state", async () => undefined);
      if (!options.isCurrent()) {
        throw new Error("Automatic reply superseded");
      }
    }
    if (!speakingCommitted || !isCurrentCall(ctx, call)) {
      return { success: false, error: "Call has ended" };
    }
    if (ctx.isStopping()) {
      throw new Error("Voice Call manager is stopping");
    }
    if (startTimer) {
      startMaxDurationTimer({
        ctx,
        callId,
        onTimeout: (id) => endCall(ctx, id, { reason: "timeout" }),
      });
    }

    const numberRouteKey = resolveVoiceCallNumberRouteKeyForCall(call);
    const callConfig = resolveVoiceCallEffectiveConfig(ctx.config, numberRouteKey).config;
    const playback = await provider.playTts({
      callId,
      providerCallId: call.providerCallId ?? providerCallId,
      text,
      voice: resolvePreferredTtsVoice(callConfig),
      tts: callConfig.tts,
      ...(options?.listenAfterPlayback ? { listenAfterPlayback: true } : {}),
      ...(options?.turnToken ? { turnToken: options.turnToken } : {}),
    });

    const interrupted = playback && playback.interrupted;
    if (interrupted && options?.isCurrent) {
      return { success: false, error: "Speech playback interrupted" };
    }
    if (
      !(await updateCall(ctx, call, (next) => {
        if (interrupted) {
          if (next.state === "speaking") {
            transitionState(next, "listening");
          }
        } else {
          addTranscriptEntry(next, "bot", text);
        }
      }))
    ) {
      return { success: false, error: "Call has ended" };
    }

    return { success: true };
  } catch (err) {
    if (speakingCommitted) {
      await updateCall(ctx, call, (next) => {
        if (next.state === "speaking") {
          transitionState(next, "listening");
        }
      });
    }
    return { success: false, error: formatErrorMessage(err) };
  }
}

export function hasConversationStreamConnect(
  provider: CallManagerContext["provider"],
  config: CallManagerContext["config"],
): boolean {
  return (
    provider?.name === "twilio" &&
    config.streaming.enabled &&
    provider.isConversationStreamConnectEnabled?.() === true
  );
}

export async function sendDtmf(
  ctx: CallManagerContext,
  callId: CallId,
  digits: string,
): Promise<{ success: boolean; error?: string }> {
  const validationError = validateDtmfDigits(digits);
  if (validationError) {
    return { success: false, error: validationError };
  }
  const connected = requireConnectedCall(ctx, callId);
  if (connected.kind === "error") {
    return { success: false, error: connected.error };
  }
  if (!connected.provider.sendDtmf) {
    return { success: false, error: `${connected.provider.name} does not support outbound DTMF` };
  }

  try {
    await connected.provider.sendDtmf({
      callId,
      providerCallId: connected.providerCallId,
      digits,
    });
    return { success: true };
  } catch (err) {
    return { success: false, error: formatErrorMessage(err) };
  }
}

export async function speakInitialMessage(
  ctx: CallManagerContext,
  providerCallId: string,
): Promise<void> {
  const call = getCallByProviderCallId({
    activeCalls: ctx.activeCalls,
    providerCallIdMap: ctx.providerCallIdMap,
    providerCallId,
  });
  if (!call) {
    console.warn(`[voice-call] speakInitialMessage: no call found for ${providerCallId}`);
    return;
  }

  if (
    call.metadata?.pendingNotifyAmd ||
    call.metadata?.notifyStatus ||
    call.metadata?.voicemailStatus
  ) {
    return;
  }
  const initialMessage = call.metadata?.initialMessage as string | undefined;
  const mode = (call.metadata?.mode as CallMode) ?? "conversation";

  if (!initialMessage) {
    console.log(`[voice-call] speakInitialMessage: no initial message for ${call.callId}`);
    return;
  }

  if (ctx.initialMessageInFlight.has(call.callId)) {
    console.log(
      `[voice-call] speakInitialMessage: initial message already in flight for ${call.callId}`,
    );
    return;
  }
  ctx.initialMessageInFlight.add(call.callId);

  try {
    console.log(`[voice-call] Speaking initial message for call ${call.callId} (mode: ${mode})`);
    const result = await speak(ctx, call.callId, initialMessage, {
      listenAfterPlayback: mode === "conversation" && ctx.provider?.name === "twilio",
    });
    if (!result.success) {
      console.warn(`[voice-call] Failed to speak initial message: ${result.error}`);
      return;
    }

    if (
      !(await updateCall(ctx, call, (next) => {
        if (next.metadata?.initialMessage === initialMessage) {
          delete next.metadata.initialMessage;
        }
      })) ||
      !isCurrentCall(ctx, call)
    ) {
      return;
    }

    if (ctx.isStopping()) {
      throw new Error("Voice Call manager is stopping");
    }
    if (mode === "notify") {
      const delaySec = ctx.config.outbound.notifyHangupDelaySec;
      const delayMs = resolveVoiceCallSecondsTimerDelayMs(delaySec, 0);
      console.log(`[voice-call] Notify mode: auto-hangup in ${delaySec}s for call ${call.callId}`);
      const previousTimer = ctx.notifyHangupTimers.get(call.callId);
      if (previousTimer) {
        clearTimeout(previousTimer);
      }
      const timer = setTimeout(() => {
        if (ctx.notifyHangupTimers.get(call.callId) !== timer) {
          return;
        }
        ctx.notifyHangupTimers.delete(call.callId);
        const work = (async () => {
          if (!ctx.isStopping() && isCurrentCall(ctx, call)) {
            console.log(`[voice-call] Notify mode: hanging up call ${call.callId}`);
            try {
              const endResult = await endCall(ctx, call.callId);
              if (!endResult.success) {
                console.warn(
                  `[voice-call] Notify mode failed to hang up call ${call.callId}: ${endResult.error ?? "unknown error"}`,
                );
              }
            } catch (error) {
              console.warn(
                `[voice-call] Notify mode failed to hang up call ${call.callId}: ${formatErrorMessage(error)}`,
              );
            }
          }
        })();
        ctx.trackCallWork(work);
      }, delayMs);
      ctx.notifyHangupTimers.set(call.callId, timer);
    } else if (
      mode === "conversation" &&
      ctx.provider &&
      !hasConversationStreamConnect(ctx.provider, ctx.config)
    ) {
      if (
        !(await updateCall(ctx, call, (next) => transitionState(next, "listening"))) ||
        !isCurrentCall(ctx, call)
      ) {
        return;
      }
      if (ctx.isStopping()) {
        throw new Error("Voice Call manager is stopping");
      }
      if (ctx.provider.name !== "twilio") {
        await ctx.provider.startListening({
          callId: call.callId,
          providerCallId: call.providerCallId ?? providerCallId,
        });
      }
    }
  } finally {
    ctx.initialMessageInFlight.delete(call.callId);
  }
}

export async function continueCall(
  ctx: CallManagerContext,
  callId: CallId,
  prompt: string,
): Promise<{ success: boolean; transcript?: string; error?: string }> {
  const connected = requireConnectedCall(ctx, callId);
  if (connected.kind === "error") {
    return { success: false, error: connected.error };
  }
  const { call, providerCallId, provider } = connected;

  if (ctx.activeTurnCalls.has(callId) || ctx.transcriptWaiters.has(callId)) {
    return { success: false, error: "Already waiting for transcript" };
  }
  ctx.activeTurnCalls.add(callId);

  const turnStartedAt = Date.now();
  const turnToken = provider.name === "twilio" ? crypto.randomUUID() : undefined;

  try {
    const listenAfterPlayback =
      provider.name === "twilio" && !hasConversationStreamConnect(provider, ctx.config);
    const speakResult = await speak(
      ctx,
      callId,
      prompt,
      listenAfterPlayback ? { listenAfterPlayback: true, turnToken } : undefined,
    );
    if (!speakResult.success) {
      return speakResult;
    }

    if (
      !(await updateCall(ctx, call, (next) => transitionState(next, "listening"))) ||
      !isCurrentCall(ctx, call)
    ) {
      return { success: false, error: "Call has ended" };
    }

    if (ctx.isStopping()) {
      throw new Error("Voice Call manager is stopping");
    }
    const listenStartedAt = Date.now();
    if (!listenAfterPlayback) {
      await provider.startListening({
        callId,
        providerCallId: call.providerCallId ?? providerCallId,
        turnToken,
      });
    }
    if (ctx.isStopping()) {
      throw new Error("Voice Call manager is stopping");
    }
    if (!isCurrentCall(ctx, call)) {
      return { success: false, error: "Call has ended" };
    }

    const transcript = await waitForFinalTranscript(ctx, callId, turnToken);
    const transcriptReceivedAt = Date.now();

    await provider.stopListening({ callId, providerCallId });

    const lastTurnLatencyMs = transcriptReceivedAt - turnStartedAt;
    const lastTurnListenWaitMs = transcriptReceivedAt - listenStartedAt;
    if (
      !(await updateCall(ctx, call, (next) => {
        const turnCount =
          typeof next.metadata?.turnCount === "number" ? next.metadata.turnCount + 1 : 1;
        next.metadata = {
          ...next.metadata,
          turnCount,
          lastTurnLatencyMs,
          lastTurnListenWaitMs,
          lastTurnCompletedAt: transcriptReceivedAt,
        };
      }))
    ) {
      return { success: false, error: "Call has ended" };
    }

    console.log(
      `[voice-call] continueCall latency call=${call.callId} totalMs=${lastTurnLatencyMs} listenWaitMs=${lastTurnListenWaitMs}`,
    );

    return { success: true, transcript };
  } catch (err) {
    return { success: false, error: formatErrorMessage(err) };
  } finally {
    ctx.activeTurnCalls.delete(callId);
    clearTranscriptWaiter(ctx, callId);
  }
}

export function endCall(
  ctx: EndCallContext,
  callId: CallId,
  options?: { reason?: EndReason },
): Promise<CallEndResult> {
  const inFlight = ctx.endCallOperations.get(callId);
  if (inFlight) {
    return inFlight;
  }
  const lookup = lookupConnectedCall(ctx, callId);
  if (lookup.kind === "error") {
    return Promise.resolve({ success: false, error: lookup.error });
  }
  if (lookup.kind === "ended") {
    return Promise.resolve({ success: true });
  }
  const { call, providerCallId, provider } = lookup;
  const reason = options?.reason ?? "hangup-bot";

  const operation = (async (): Promise<CallEndResult> => {
    try {
      await provider.hangupCall({
        callId,
        providerCallId,
        reason,
      });

      try {
        await ctx.beforeCallEnd?.(call);
      } catch (error) {
        console.warn(`[voice-call] Failed to drain call ${callId}: ${formatErrorMessage(error)}`);
      }

      await ctx.mutationQueue.enqueue("state", () => {
        const preparedCall = copyCallRecord(call);
        if (reason === "voicemail" && preparedCall.metadata?.voicemailStatus === "playing") {
          preparedCall.metadata = { ...preparedCall.metadata, voicemailStatus: "left" };
        }
        return finalizeCall({ ctx, call, preparedCall, endReason: reason });
      });

      return { success: true };
    } catch (err) {
      return { success: false, error: formatErrorMessage(err) };
    }
  })();
  ctx.endCallOperations.set(callId, operation);
  void operation.then(() => {
    if (ctx.endCallOperations.get(callId) === operation) {
      ctx.endCallOperations.delete(callId);
    }
  });
  return operation;
}
