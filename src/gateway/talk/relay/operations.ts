import { AsyncLocalStorage } from "node:async_hooks";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { formatErrorMessage as formatError } from "../../../infra/errors.js";
import { captureSessionTarget } from "../../../sessions/session-controller.lifecycle.js";
import { getRpcSourceForGateway } from "../../../sessions/session-controller.rpc-sources.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import {
  buildRealtimeVoiceAgentCancelProviderResult,
  REALTIME_VOICE_AGENT_CHAT_STOP_MESSAGE,
  resolveRealtimeVoiceAgentControlIntent,
} from "../../../talk/agent-run-control-shared.js";
import {
  controlTalkAgentRun,
  type RealtimeVoiceAgentControlResult,
} from "../../../talk/agent-run-control.js";
import { withClientVoiceSessionSettlement } from "../../../talk/client-voice-session-lifecycle.js";
import type {
  RealtimeVoiceCloseOptions,
  RealtimeVoiceToolResultOptions,
} from "../../../talk/provider-types.js";
import { resolveRealtimeVoiceBargeIn } from "../../../talk/realtime-session-policy.js";
import { abortChatRunById } from "../../chat-abort.js";
import { createTalkRunCancel } from "../realtime-run-control.js";
import { decodeTalkRelayAudioBase64 } from "../relay-audio-base64.js";
import {
  closeTalkRelaySessionsForConnection,
  requireActiveTalkRelaySession,
} from "../relay-session-lifecycle.js";
import { resolveOwnedActiveTalkRunTarget } from "../run-ownership.js";
import { forgetUnifiedTalkSession, registerTalkConnectionCleanup } from "../session-registry.js";
import {
  cancelTalkVoiceSessionChange,
  registerTalkVoiceSession,
  unregisterTalkVoiceSession,
} from "../voice-selection.js";
import { createRelayAgentRunRegistration } from "./agent-consult.js";
import { scheduleRelayCancellationDeadline } from "./cancellation-deadline.js";
import {
  submitForcedTalkRealtimeRelayToolResult,
  submitRelayAgentControlProviderResults,
} from "./forced-consults.js";
import {
  broadcastToolResultToOwner,
  clearRelayAgentToolCall,
  completeAfterToolResultSubmissions,
  submitFinalProviderToolResult,
  suppressedToolResultOptions,
  trackToolResultCompletion,
} from "./provider-results.js";
import {
  MAX_AUDIO_BASE64_BYTES,
  broadcastRelaySessionClosed,
  broadcastToOwner,
  cancelRelayTurn,
  drainingRelaySessions,
  ensureRelayTurn,
  openRelayToolCallIds,
  relaySessions,
  resolveRelayProviderToolCallId,
  retireRelayAgentRuns,
  stopSteeredReplies,
  type RelaySession,
} from "./state.js";
import { SteeredReplyFollower } from "./steered-reply.js";
import {
  captureRelayVoiceSessionSource,
  closeRelayVoiceSession,
  ensureRelayVoiceSession,
} from "./voice.js";

export function adoptTalkRealtimeRelaySession(
  session: RelaySession,
  voice: Omit<
    Parameters<typeof registerTalkVoiceSession>[0],
    "voiceSessionId" | "connId" | "sessionTarget"
  >,
): void {
  session.cleanupTimer.unref();
  relaySessions.set(session.id, session);
  registerTalkConnectionCleanup(session.connId, "realtime-relay", () =>
    closeTalkRealtimeRelaySessionsForConnection(session.connId),
  );
  try {
    registerTalkVoiceSession({
      ...voice,
      voiceSessionId: session.id,
      connId: session.connId,
      sessionTarget: session.sessionTarget,
    });
  } catch (error) {
    void closeRelaySession(session, "error");
    throw error;
  }
}

export async function ensureTalkRealtimeRelayVoiceSession(params: {
  relaySessionId: string;
  connId: string;
  sessionKey: string;
}): Promise<void> {
  const session = getAgentRelaySession(params.relaySessionId, params.connId);
  if (session.sessionTarget.sessionKey !== params.sessionKey.trim()) {
    throw new Error("Realtime relay session belongs to another agent session");
  }
  if (!(await ensureRelayVoiceSession(session))) {
    throw new Error("Realtime relay voice session could not be created");
  }
}

export function closeRelaySession(
  session: RelaySession,
  reason: "completed" | "error",
  options?: RealtimeVoiceCloseOptions & { eventReason?: "output-cancelled" },
): void | Promise<void> {
  if (session.closing) {
    if (reason === "error") {
      session.closing.reason = reason;
    }
    return session.closing.completion;
  }
  const completion = createDeferredCore();
  const closing: NonNullable<RelaySession["closing"]> = {
    reason,
    completion: completion.promise,
  };
  session.closing = closing;
  const close = async (admissionFailure?: { error: unknown }) => {
    let preparation: Promise<unknown> | undefined;
    try {
      if (admissionFailure) {
        throw admissionFailure.error;
      }
      const source = captureRelayVoiceSessionSource(session);
      if (session.voiceSessionCreated) {
        source.assertCurrent();
      } else {
        preparation = source.prepare();
      }
    } catch (error) {
      return rejectRelaySessionClose(session, closing, error, (closeVoice) =>
        finishRelaySessionClose(session, "error", closing, closeVoice, options),
      );
    }
    closing.runTranscript = AsyncLocalStorage.bind((run: () => boolean) => run());
    return finishRelaySessionClose(
      session,
      reason,
      closing,
      (disposition) => closeRelayVoiceSession(session, disposition),
      options,
      preparation,
    );
  };
  void withClientVoiceSessionSettlement(
    close,
    (error) => close({ error }),
    session.voiceSessionSource?.settlementContext,
  ).then(completion.resolve, completion.reject);
  void completion.promise.catch((error: unknown) => {
    session.context.logGateway.warn(
      `failed to close realtime relay session: ${formatError(error)}`,
    );
  });
  return completion.promise;
}

async function rejectRelaySessionClose(
  session: RelaySession,
  closing: NonNullable<RelaySession["closing"]>,
  error: unknown,
  finish: (closeVoice: () => Promise<void>) => Promise<void>,
): Promise<never> {
  closing.reason = "error";
  closing.runTranscript = () => false;
  session.voiceTranscriptQueue.seal();
  const accepted = (session.voiceSessionClose ??= session.voiceTranscriptQueue.flush());
  try {
    await finish(() => accepted);
  } catch (cleanupError) {
    throw new AggregateError([error, cleanupError], "Realtime relay close failed", {
      cause: cleanupError,
    });
  }
  throw error;
}

function finishRelaySessionClose(
  session: RelaySession,
  reason: "completed" | "error",
  closing: NonNullable<RelaySession["closing"]>,
  closeVoice: (disposition: "abort" | "detach") => Promise<void>,
  options?: RealtimeVoiceCloseOptions & { eventReason?: "output-cancelled" },
  preparation?: Promise<unknown>,
): Promise<void> {
  const disposition = options?.disposition ?? "detach";
  unregisterTalkVoiceSession(session.id, session.connId, session.sessionTarget.agentId);
  session.transcriptReadiness.close();
  session.harness.close();
  session.outputOwnership.drain?.resolve();
  session.lateResults.close();
  relaySessions.delete(session.id);
  stopSteeredReplies(session);
  drainingRelaySessions.add(session);
  forgetUnifiedTalkSession(session.id);
  clearTimeout(session.cleanupTimer);
  retireRelayAgentRuns(
    session,
    disposition === "detach" ? undefined : reason === "error" ? "relay-error" : "relay-closed",
  );
  const finish = (close = closeVoice) => {
    const voiceClose = close(disposition).finally(() => session.runAuthority?.release());
    void voiceClose.then(
      () => drainingRelaySessions.delete(session),
      () => drainingRelaySessions.delete(session),
    );
    broadcastRelaySessionClosed(session, closing.reason, options?.eventReason);
    return voiceClose;
  };
  const settle = () =>
    preparation
      ? preparation.then(
          () => finish(),
          (error: unknown) => rejectRelaySessionClose(session, closing, error, finish),
        )
      : finish();
  const failClose = async (error: unknown): Promise<never> => {
    closing.reason = "error";
    try {
      await settle();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Realtime relay close failed", {
        cause: cleanupError,
      });
    }
    throw error;
  };
  let providerClose: void | Promise<void>;
  try {
    providerClose = session.bridge.close({ disposition });
  } catch (error) {
    return failClose(error);
  }
  return providerClose ? providerClose.then(settle, failClose) : settle();
}

function closeTalkRealtimeRelaySessionsForConnection(connId: string): Promise<void> {
  return closeTalkRelaySessionsForConnection({
    sessions: [...relaySessions.values(), ...drainingRelaySessions],
    connId,
    closeSession: (session) => closeRelaySession(session, "completed", { disposition: "detach" }),
    onCloseError: (error, session) => {
      session.context.logGateway.warn(
        `failed to close realtime relay session after connection disconnect: ${formatError(error)}`,
      );
    },
  });
}

function getRelaySession(relaySessionId: string, connId: string): RelaySession {
  return requireActiveTalkRelaySession({
    sessions: relaySessions,
    sessionId: relaySessionId,
    connId,
    closeSession: (session) => void closeRelaySession(session, "completed"),
    unknownSessionMessage: "Unknown realtime relay session",
  });
}

function getAgentRelaySession(relaySessionId: string, connId: string): RelaySession {
  const session = getRelaySession(relaySessionId, connId);
  if (session.harness.talk.context.brain === "none") {
    throw new Error("This operation requires an agent-backed Talk session");
  }
  return session;
}

export function sendTalkRealtimeRelayAudio(params: {
  relaySessionId: string;
  connId: string;
  audioBase64: string;
  timestamp?: number;
}): void | Promise<void> {
  if (params.audioBase64.length > MAX_AUDIO_BASE64_BYTES) {
    throw new Error("Realtime relay audio frame is too large");
  }
  const session = getRelaySession(params.relaySessionId, params.connId);
  if (session.outputOwnership.phase === "cancelling") {
    return session.outputOwnership.drain!.promise.then(() => sendTalkRealtimeRelayAudio(params));
  }
  const audio = decodeTalkRelayAudioBase64(params.audioBase64, "Realtime relay");
  const turnId = ensureRelayTurn(session);
  session.bridge.sendAudio(audio);
  broadcastToOwner(
    session,
    { type: "inputAudio", byteLength: audio.byteLength },
    {
      type: "input.audio.delta",
      turnId,
      payload: { byteLength: audio.byteLength },
    },
  );
  if (typeof params.timestamp === "number" && Number.isFinite(params.timestamp)) {
    session.bridge.setMediaTimestamp(params.timestamp);
  }
}

export function acknowledgeTalkRealtimeRelayMark(params: {
  relaySessionId: string;
  connId: string;
  markName: string;
}): void {
  const session = getRelaySession(params.relaySessionId, params.connId);
  session.outputOwnership.unplayedMarks.delete(params.markName);
  session.bridge.acknowledgeMark(params.markName);
}

const QUEUED_TOOL_RESULT_WAIT_MS = 10_000;

type RelayToolResult = {
  callId: string;
  result: unknown;
  options?: RealtimeVoiceToolResultOptions;
};

export function submitTalkRealtimeRelayToolResult(
  params: RelayToolResult & { relaySessionId: string; connId: string },
): void | Promise<void> {
  const session = getAgentRelaySession(params.relaySessionId, params.connId);
  const followers = [...session.steeredReplies.values()];
  if (
    params.options?.willContinue === true ||
    session.toolCalls.hasCancelled(params.callId) ||
    (followers.length === 0 && !session.speech.isBusy)
  ) {
    return submitRelayToolResult(session, params);
  }
  if (!followers.some((follower) => follower.holds(params.callId))) {
    return submitQueuedToolResult(session, params);
  }
}

/** Settles with the submission, or once it has waited longer than clients keep the request open. */
function submitQueuedToolResult(session: RelaySession, params: RelayToolResult): Promise<void> {
  const settled = createDeferredCore();
  let isWaiting = true;
  const timer = setTimeout(() => {
    isWaiting = false;
    settled.resolve();
  }, QUEUED_TOOL_RESULT_WAIT_MS);
  timer.unref?.();
  session.speech.enqueue({
    owner: session,
    run: () => {
      const send = () => submitRelayToolResult(session, params);
      const isSilent =
        params.options?.suppressResponse === true || session.toolCalls.isStopped(params.callId);
      const submit = async () => {
        try {
          await (isSilent ? send() : session.speech.speak(send));
          settled.resolve();
        } catch (error) {
          if (!isWaiting) {
            throw error;
          }
          settled.reject(error);
        } finally {
          clearTimeout(timer);
        }
      };
      return [submit()];
    },
  });
  return settled.promise;
}

/** Speaks the answer to a consult that was steered into an active run from that run's output. */
export function followSteeredTalkConsult(params: {
  connId: string | undefined;
  consultRunId: string;
  steeredRunId: string;
}): void {
  for (const session of relaySessions.values()) {
    const callId = [...session.activeAgentToolCalls].find(
      ([, { run }]) => run.runId === params.consultRunId,
    )?.[0];
    if (session.connId !== params.connId || !callId) {
      continue;
    }
    let follower = session.steeredReplies.get(params.steeredRunId);
    if (!follower) {
      follower = new SteeredReplyFollower(session, params.steeredRunId, (result) =>
        submitRelayToolResult(session, result),
      );
      session.steeredReplies.set(params.steeredRunId, follower);
    }
    follower.add(callId);
    session.lateResults.unfollow(params.consultRunId);
  }
}

function submitRelayToolResult(
  session: RelaySession,
  params: RelayToolResult,
): void | Promise<void> {
  if (session.toolCalls.isAgentCompleted(params.callId)) {
    return;
  }
  if (
    session.outputOwnership.phase === "cancelling" &&
    !session.toolCalls.hasCancelled(params.callId)
  ) {
    return;
  }
  if (!session.toolCalls.tryAdmit([params.callId])) {
    return;
  }
  const pendingFinal = session.pendingFinalToolResults.get(params.callId);
  const cancelledAgentCall = session.toolCalls.hasCancelled(params.callId);
  if (pendingFinal && !cancelledAgentCall) {
    return pendingFinal;
  }
  const forcedConsult = session.harness.forcedConsults
    .handles()
    .find((handle) => handle.id === params.callId);

  const final = params.options?.willContinue !== true;
  const stopped = session.toolCalls.isStopped(params.callId);
  if (stopped && !final) {
    return;
  }
  const quiet = stopped ? suppressedToolResultOptions(session) : undefined;
  const options = quiet ?? params.options;
  const resultToSubmit =
    stopped && !quiet
      ? buildRealtimeVoiceAgentCancelProviderResult(REALTIME_VOICE_AGENT_CHAT_STOP_MESSAGE)
      : params.result;
  const { result, onAccepted: onLateResultAccepted } =
    final && !cancelledAgentCall && !stopped && options?.suppressResponse !== true
      ? session.lateResults.settle(session.activeAgentToolCalls.get(params.callId), resultToSubmit)
      : { result: resultToSubmit, onAccepted: undefined };

  if (forcedConsult) {
    return submitForcedTalkRealtimeRelayToolResult(session, forcedConsult, {
      result,
      options: stopped ? { suppressResponse: true } : options,
      onAccepted: onLateResultAccepted,
    });
  }

  if (cancelledAgentCall) {
    const cancellationEpoch = session.toolResultEpoch;
    const providerResult = buildRealtimeVoiceAgentCancelProviderResult(
      "OpenClaw cancelled this consult before completion. Do not restart it.",
    );
    const submitCancellation = () => {
      if (
        relaySessions.get(session.id) !== session ||
        session.toolResultEpoch !== cancellationEpoch
      ) {
        return;
      }
      return submitFinalProviderToolResult({
        session,
        callId: params.callId,
        result: providerResult,
        options: suppressedToolResultOptions(session),
        onAccepted: () => {
          session.toolCalls.deleteCancelled(params.callId);
          session.toolCalls.markAgentCompleted([params.callId]);
        },
      });
    };
    const pendingProvider = session.pendingProviderToolResults.get(params.callId);
    const completion = pendingProvider
      ? pendingProvider.then(submitCancellation, submitCancellation)
      : submitCancellation();
    return trackToolResultCompletion(session.pendingFinalToolResults, params.callId, completion);
  }
  if (
    options?.suppressResponse === true &&
    session.bridge.bridge.supportsToolResultSuppression === false
  ) {
    throw new Error("Realtime provider does not support suppressed tool results");
  }
  const turnId = ensureRelayTurn(session);
  const epoch = session.toolResultEpoch;
  const onAccepted = () => {
    if (session.toolResultEpoch !== epoch) {
      return;
    }
    if (final) {
      clearRelayAgentToolCall(session, params.callId);
      if (!session.toolCalls.markAgentCompleted([params.callId])) {
        return;
      }
    }
    broadcastToolResultToOwner(session, {
      callId: params.callId,
      turnId,
      result,
      final,
    });
    onLateResultAccepted?.();
  };
  if (final) {
    const completion = submitFinalProviderToolResult({
      session,
      callId: params.callId,
      result,
      options,
      onAccepted,
    });
    return trackToolResultCompletion(session.pendingFinalToolResults, params.callId, completion);
  }
  const submit = () =>
    session.bridge.submitToolResult(
      resolveRelayProviderToolCallId(session, params.callId),
      result,
      options,
    );
  const pendingWorking = session.pendingWorkingToolResults.get(params.callId);
  if (pendingWorking) {
    const submission = pendingWorking.then(async () => {
      if (relaySessions.get(session.id) !== session || session.toolResultEpoch !== epoch) {
        return false;
      }
      await submit();
      return true;
    });
    const completion = submission.then((submitted) => {
      if (submitted && relaySessions.get(session.id) === session) {
        onAccepted();
      }
    });
    return trackToolResultCompletion(session.pendingWorkingToolResults, params.callId, completion);
  }
  const submission = submit();
  const completion = completeAfterToolResultSubmissions(session, [submission], onAccepted);
  return trackToolResultCompletion(session.pendingWorkingToolResults, params.callId, completion);
}

export const registerTalkRealtimeRelayAgentRun =
  createRelayAgentRunRegistration(getAgentRelaySession);

export function cancelTalkRealtimeRelayProviderToolCall(
  session: RelaySession,
  providerCallId: string,
): string | undefined {
  const mappedRelayCallId = session.relayToolCallIdsByProviderId.get(providerCallId);
  if (!mappedRelayCallId) {
    return undefined;
  }
  const forcedConsult = session.harness.forcedConsults
    .handles()
    .find((handle) =>
      session.harness.forcedConsults.nativeCallIds(handle).includes(providerCallId),
    );
  const relayCallId = forcedConsult?.id ?? mappedRelayCallId;
  if (
    session.toolCalls.isAgentCompleted(relayCallId) ||
    session.toolCalls.isAgentCompleted(mappedRelayCallId) ||
    session.toolCalls.isProviderCompleted(providerCallId)
  ) {
    return undefined;
  }
  if (forcedConsult) {
    session.harness.forcedConsults.markCancelled(forcedConsult);
    if (!session.toolCalls.markCancelled([relayCallId], ensureRelayTurn(session))) {
      return undefined;
    }
  } else {
    session.toolCalls.deleteCancelled(relayCallId);
  }
  if (
    !session.toolCalls.markAgentCompleted([relayCallId, mappedRelayCallId]) ||
    !session.toolCalls.markProviderCompleted([providerCallId])
  ) {
    return undefined;
  }

  const registration = session.activeAgentToolCalls.get(relayCallId);
  const source =
    registration?.isCurrent() &&
    getRpcSourceForGateway(
      registration.run.runId,
      session.context.resolveGatewayContext,
      captureSessionTarget({
        storeScope: session.sessionTarget.storePath,
        sessionKey: session.sessionTarget.canonicalKey,
        agentId: session.sessionTarget.agentId,
      }),
    );
  if (registration && source) {
    abortChatRunById(session.context, {
      runId: registration.run.runId,
      expectedEntry: source,
      stopReason: "realtime provider cancelled tool call",
      diagnosticReason: "talk",
    });
  }
  clearRelayAgentToolCall(session, relayCallId);
  session.providerToolCallIds.delete(mappedRelayCallId);
  session.relayToolCallIdsByProviderId.delete(providerCallId);
  return relayCallId;
}

export async function flushTalkRealtimeRelayVoiceWrites(params: {
  relaySessionId: string;
  connId: string;
}): Promise<void> {
  await getRelaySession(params.relaySessionId, params.connId).voiceTranscriptQueue.flush();
}

export async function steerTalkRealtimeRelayAgentRun(params: {
  relaySessionId: string;
  connId: string;
  sessionKey?: string;
  authority?: import("../client-tool-authority.js").TalkAgentConsultAuthority;
  text: string;
  mode?: string;
  assertCurrent?: () => void;
}): Promise<RealtimeVoiceAgentControlResult> {
  return await prepareTalkRealtimeRelayAgentControl(params)();
}

export function prepareTalkRealtimeRelayAgentControl(
  params: Parameters<typeof steerTalkRealtimeRelayAgentRun>[0],
): () => Promise<RealtimeVoiceAgentControlResult> {
  const session = getAgentRelaySession(params.relaySessionId, params.connId);
  const { sessionKey, canonicalKey } = session.sessionTarget;
  const requestedSessionKey = params.sessionKey?.trim();
  if (requestedSessionKey && requestedSessionKey !== sessionKey) {
    throw new Error("Realtime relay steering session key does not match the relay session");
  }
  const assertCurrent = () => {
    params.assertCurrent?.();
    if (relaySessions.get(session.id) !== session) {
      throw new Error("Realtime relay session closed while steering the agent run");
    }
  };
  const runTarget = resolveOwnedActiveTalkRunTarget({
    clientConnId: session.connId,
    sessionTarget: session.sessionTarget,
    scope: { kind: "voice-session", voiceSessionId: session.id },
    assertCurrent,
  });
  return async () => {
    assertCurrent();
    if (resolveRealtimeVoiceAgentControlIntent(params).mode === "cancel") {
      session.lateResults.discard();
    }
    const result = await controlTalkAgentRun({
      sessionKey: canonicalKey,
      runTarget,
      fromChatWindow: true,
      getToolAuthorityOverlayAsync: () => {
        if (!session.getToolAuthorityOverlay) {
          throw new Error("Relay steering caller authority is unavailable");
        }
        return session.getToolAuthorityOverlay(params.authority, runTarget?.toolAuthoritySource);
      },
      text: params.text,
      mode: params.mode,
      recentEvents: session.harness.talk.recentEvents,
      cancelRun: createTalkRunCancel({
        context: session.context,
        sessionTarget: session.sessionTarget,
        connId: session.connId,
        assertCurrent: () => {
          params.assertCurrent?.();
          if (relaySessions.get(session.id) !== session) {
            throw new Error("Realtime relay session closed while cancelling the agent run");
          }
        },
      }),
    });
    if (relaySessions.get(session.id) !== session) {
      throw new Error("Realtime relay session closed while steering the agent run");
    }
    const turnId = ensureRelayTurn(session);
    const providerSubmission = submitRelayAgentControlProviderResults(session, result, turnId);
    if (providerSubmission?.completion) {
      await providerSubmission.completion;
    }
    const finalResult = providerSubmission?.providerResponseStarted
      ? { ...result, suppress: true }
      : result;
    if (relaySessions.get(session.id) !== session) {
      return finalResult;
    }
    broadcastToOwner(
      session,
      { type: "toolProgress", result: finalResult },
      {
        type: "tool.progress",
        turnId,
        payload: {
          name: "openclaw_agent_control",
          phase: finalResult.mode,
          result: finalResult,
        },
        final: finalResult.mode === "cancel" || finalResult.mode === "status",
      },
    );
    return finalResult;
  };
}

const INTERRUPTION_REASONS = new Set([
  "barge-in",
  "android-push-to-talk",
  "android-stop-tts",
  "playback-overflow",
]);

export async function cancelTalkRealtimeRelayTurn(params: {
  relaySessionId: string;
  connId: string;
  reason?: string;
  turnId?: string;
}) {
  const session = getRelaySession(params.relaySessionId, params.connId);
  const reason = params.reason ?? "client-cancelled";
  const turnId = session.harness.talk.activeTurnId;
  const requestedTurnId = normalizeOptionalString(params.turnId);
  if (
    !INTERRUPTION_REASONS.has(reason) &&
    (!requestedTurnId ||
      requestedTurnId === turnId ||
      requestedTurnId === session.outputOwnership.heardTurnId)
  ) {
    session.lateResults.discard();
  }
  if (!turnId) {
    return { status: "idle" as const };
  }
  if (requestedTurnId && turnId !== requestedTurnId) {
    return { status: "stale" as const };
  }
  if (session.outputOwnership.phase !== "unowned" && session.outputOwnership.turnId !== turnId) {
    return { status: "stale" as const };
  }
  if (reason !== "barge-in") {
    cancelTalkVoiceSessionChange(session.id, session.connId, session.sessionTarget.agentId);
  }
  if (
    !resolveRealtimeVoiceBargeIn({
      configuredBargeIn: true,
      interruptResponseOnInputAudio: true,
      capabilities: session.capabilities,
      outputAudioMode: session.bridge.bridge.outputAudioMode,
    })
  ) {
    if (reason === "barge-in") {
      return { status: "idle" as const };
    }
    cancelRelayTurn(session, turnId, reason);
    await closeRelaySession(session, "completed", {
      disposition: "abort",
      eventReason: "output-cancelled",
    });
    return { status: "applied" as const, turnId };
  }
  const forcedConsults = session.harness.forcedConsults.handles().map((handle) => ({
    handle,
    nativeCallIds: session.harness.forcedConsults.nativeCallIds(handle),
  }));
  const forcedNativeCallIds = new Set(forcedConsults.flatMap(({ nativeCallIds }) => nativeCallIds));
  const rootCallIds = openRelayToolCallIds(session);
  const terminalEpoch = ++session.toolResultEpoch;
  stopSteeredReplies(session);
  session.forcedTerminalProviderResults.clear();
  if (!session.toolCalls.markCancelled([...rootCallIds, ...forcedNativeCallIds], turnId)) {
    throw new Error("Realtime relay cancellation could not record tool state");
  }
  for (const { handle, nativeCallIds } of forcedConsults) {
    session.harness.forcedConsults.markCancelled(handle);
    session.forcedTerminalProviderResults.set(handle.id, {
      result: buildRealtimeVoiceAgentCancelProviderResult(
        "OpenClaw cancelled this consult before completion. Do not restart it.",
      ),
      options: suppressedToolResultOptions(session),
      turnId,
      epoch: terminalEpoch,
      nativeCallIds,
    });
  }
  session.outputOwnership.phase = "cancelling";
  session.outputOwnership.turnId = turnId;
  const cancellationDrained = (session.outputOwnership.drain = createDeferredCore());
  retireRelayAgentRuns(session, reason);
  cancelRelayTurn(session, turnId, reason);
  scheduleRelayCancellationDeadline(session, { turnId, reason, terminalEpoch });
  void Promise.allSettled(
    [...rootCallIds].map(async (callId) => {
      await submitTalkRealtimeRelayToolResult({
        relaySessionId: session.id,
        connId: session.connId,
        callId,
        result: { status: "cancelled" },
      });
    }),
  );
  try {
    session.bridge.handleBargeIn({ audioPlaybackActive: true });
  } catch {
    session.failSession("Realtime provider cancellation failed. Reconnecting.");
  }
  return cancellationDrained.promise.then(() => ({ status: "applied" as const, turnId }));
}

export function stopTalkRealtimeRelaySession(params: {
  relaySessionId: string;
  connId: string;
  disposition?: RealtimeVoiceCloseOptions["disposition"];
}): void | Promise<void> {
  return closeRelaySession(getRelaySession(params.relaySessionId, params.connId), "completed", {
    disposition: params.disposition ?? "detach",
  });
}
