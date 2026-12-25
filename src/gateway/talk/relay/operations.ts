import { AsyncLocalStorage } from "node:async_hooks";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { waitForAbortSignal } from "../../../infra/abort-signal.js";
import { formatErrorMessage as formatError } from "../../../infra/errors.js";
import { captureSessionTarget } from "../../../sessions/session-controller.lifecycle.js";
import { getRpcSourceForGateway } from "../../../sessions/session-controller.rpc-sources.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { buildRealtimeVoiceAgentCancelProviderResult } from "../../../talk/agent-run-control-shared.js";
import {
  controlTalkAgentRun,
  type RealtimeVoiceAgentControlResult,
} from "../../../talk/agent-run-control.js";
import { withClientVoiceSessionSettlement } from "../../../talk/client-voice-session-lifecycle.js";
import type { InternalRealtimeVoiceToolResultOptions } from "../../../talk/provider-internal.js";
import type { RealtimeVoiceCloseOptions } from "../../../talk/provider-types.js";
import { resolveRealtimeVoiceBargeIn } from "../../../talk/realtime-session-policy.js";
import { removeSpokenSteeredReplies } from "../../../talk/steered-consult-speech.js";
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
  FORCED_CONSULT_RESULT_MAX_CHARS,
  buildAlreadyDeliveredToolResult,
  confirmsRelaySpeech,
  confirmsRelayToolResult,
  speakRelayLaterText,
  submitForcedTalkRealtimeRelayToolResult,
  submitRelayAgentControlProviderResults,
} from "./forced-consults.js";
import {
  CANCELLED_CONSULT_MESSAGE,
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
  markRelayAgentCallsLost,
  relaySessions,
  resolveRelayProviderToolCallId,
  retireRelayAgentRuns,
  type RelayAgentRunRegistration,
  type RelaySession,
  type RelayWaitingLaterText,
} from "./state.js";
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
  session.playback.release();
  relaySessions.delete(session.id);
  drainingRelaySessions.add(session);
  forgetUnifiedTalkSession(session.id);
  clearTimeout(session.cleanupTimer);
  if (closing.reason === "error") {
    markRelayAgentCallsLost(session);
  }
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
  discarded?: boolean;
}): void {
  const session = getRelaySession(params.relaySessionId, params.connId);
  if (!session.playback.acknowledge(params.markName, params.discarded)) {
    session.bridge.acknowledgeMark(params.markName);
  }
}

const RECONNECT_CHECK_INTERVAL_MS = 250;

type RelayToolResultParams = {
  relaySessionId: string;
  connId: string;
  callId: string;
  result: unknown;
  options?: InternalRealtimeVoiceToolResultOptions;
  signal?: AbortSignal;
};

export function submitTalkRealtimeRelayToolResult(
  params: RelayToolResultParams,
): void | Promise<void> {
  const session = getAgentRelaySession(params.relaySessionId, params.connId);
  const { callId } = params;
  if (params.options?.willContinue === true) {
    return submitRelayToolResult(params);
  }
  if (session.acceptedToolResults?.has(callId)) {
    return;
  }
  const pendingReplies = pendingRepliesBefore(session, callId, params.signal);
  const waits = pendingReplies !== undefined || !session.bridge.bridge.isConnected();
  const submission = submitRelayRunToolResult(params, pendingReplies);
  if (!submission || !waits) {
    return submission;
  }
  const accepted = (session.acceptedToolResults ??= new Set<string>()).add(callId);
  void submission
    .catch((error: unknown) => {
      session.context.logGateway.warn(
        `failed to submit accepted realtime relay result: ${formatError(error)}`,
      );
      if (relaySessions.get(session.id) === session) {
        session.reportError(error);
      }
    })
    .finally(() => accepted.delete(callId));
}

function pendingRepliesBefore(
  session: RelaySession,
  callId: string,
  signal?: AbortSignal,
): Promise<unknown> | undefined {
  const runId = session.activeAgentToolCalls.get(callId)?.run.runId;
  if (!runId || session.toolCalls.hasCancelled(callId)) {
    return undefined;
  }
  if (isResultAwaited(session, callId)) {
    return undefined;
  }
  return (
    session.pendingSteeredReplies?.get(runId) ?? session.playback.waitForRequestedSpeech(signal)
  );
}

function isResultAwaited(session: RelaySession, callId: string): boolean {
  const { forcedConsults } = session.harness;
  const forced = forcedConsults.handles().find(({ id }) => id === callId);
  return [callId, ...(forced ? forcedConsults.nativeCallIds(forced) : [])].some((id) =>
    session.playback.isResultAwaited(id),
  );
}

function submitRelayRunToolResult(
  params: RelayToolResultParams,
  waitFor?: Promise<unknown>,
): void | Promise<void> {
  const session = getAgentRelaySession(params.relaySessionId, params.connId);
  const pendingReplies = waitFor ?? pendingRepliesBefore(session, params.callId, params.signal);
  if (pendingReplies) {
    return pendingReplies.then(() =>
      relaySessions.get(session.id) === session ? submitRelayRunToolResult(params) : undefined,
    );
  }
  const runId = session.activeAgentToolCalls.get(params.callId)?.run.runId;
  if (!runId) {
    return submitRelayToolResult(params);
  }
  const spoken = removeSpokenSteeredReplies(
    params.result,
    session.spokenSteeredReplies?.get(runId),
  );
  const forced = isForcedConsultCall(session, params.callId);
  const { toolResultEpoch: epoch } = session;
  const alreadyResponding = session.outputOwnership.phase === "owned";
  const framesBefore = session.playback.queuedFrames;
  const submission = submitRelayToolResult(
    spoken?.allSpoken
      ? {
          ...params,
          result: buildAlreadyDeliveredToolResult(),
          options: {
            ...params.options,
            ...(suppressedToolResultOptions(session) ?? { preferSilent: true }),
            ...(forced ? { suppressResponse: true } : {}),
          },
        }
      : { ...params, result: spoken?.result ?? params.result },
  );
  if (spoken?.allSpoken || !session.pendingSteeredReplies?.has(runId)) {
    return submission;
  }
  const cut = forced && JSON.stringify([params.result]).length > FORCED_CONSULT_RESULT_MAX_CHARS;
  const trackFinal = () => {
    if (
      session.toolResultEpoch !== epoch ||
      !session.toolCalls.isAgentCompleted(params.callId) ||
      session.toolCalls.hasCancelled(params.callId)
    ) {
      return;
    }
    session.playback.responseRequested({
      alreadyResponding,
      continuesResponse: true,
      framesBefore,
      onSpoken: cut
        ? undefined
        : () => {
            (session.finalsBeforeReplies ??= new Map<string, unknown>()).set(runId, params.result);
          },
    });
  };
  return submission ? submission.then(trackFinal) : trackFinal();
}

function wasInEarlierFinal(session: RelaySession, activeRunId: string, text: string): boolean {
  const final = session.finalsBeforeReplies?.get(activeRunId);
  return removeSpokenSteeredReplies(final, [text]) !== undefined;
}

function isForcedConsultCall(session: RelaySession, callId: string): boolean {
  return session.harness.forcedConsults.handles().some(({ id }) => id === callId);
}

type RelayRunCall = {
  session: RelaySession;
  epoch: number;
  callId: string;
  registration: RelayAgentRunRegistration;
};

export function listTalkRealtimeRelayRunCalls(connId: string, runId: string): RelayRunCall[] {
  return [...relaySessions.values()]
    .filter((session) => session.connId === connId)
    .flatMap((session) =>
      [...session.activeAgentToolCalls]
        .filter(([, registration]) => registration.run.runId === runId)
        .map(([callId, registration]) => ({
          session,
          epoch: session.toolResultEpoch,
          callId,
          registration,
        })),
    );
}

type RelaySpeechTurn = {
  waitForEarlier: (session: RelaySession, signal: AbortSignal) => Promise<void> | undefined;
  release: () => void;
};

export function reserveTalkRealtimeRelaySpeech(
  calls: readonly RelayRunCall[],
  activeRunId?: string,
): RelaySpeechTurn {
  const { promise: released, resolve: release } = createDeferredCore();
  const earlier = new Map<RelaySession, Promise<unknown> | undefined>();
  for (const session of new Set(calls.map((call) => call.session))) {
    const previous = session.steeredSpeech;
    earlier.set(session, previous);
    const tail = Promise.all([previous, released]).then(() => {
      if (session.steeredSpeech === tail) {
        session.steeredSpeech = undefined;
      }
    });
    session.steeredSpeech = tail;
    if (activeRunId) {
      trackSteeredReply(session, activeRunId, released);
    }
  }
  return {
    waitForEarlier: (session, signal) => {
      const previous = earlier.get(session);
      return previous && waitForAbortSignal(signal, previous);
    },
    release,
  };
}

function waitForRelayOutput(session: RelaySession, signal: AbortSignal): void | Promise<void> {
  const drain =
    session.outputOwnership.phase === "cancelling" ? session.outputOwnership.drain : undefined;
  return drain
    ? drain.promise.then(() => session.playback.wait(signal))
    : session.playback.wait(signal);
}

function waitForReconnect(isHeld: () => boolean): void | Promise<void> {
  if (!isHeld()) {
    return;
  }
  const { promise, resolve } = createDeferredCore();
  const timer = setInterval(() => {
    if (!isHeld()) {
      clearInterval(timer);
      resolve();
    }
  }, RECONNECT_CHECK_INTERVAL_MS);
  timer.unref?.();
  return promise;
}

export async function submitTalkRealtimeRelayRunResult(params: {
  calls: readonly RelayRunCall[];
  result: unknown;
  signal: AbortSignal;
  turn?: RelaySpeechTurn;
  spoken?: { activeRunId: string; text: string };
  notice?: { after?: Promise<unknown> };
}): Promise<boolean> {
  const { signal, spoken, turn, notice } = params;
  const submit = async ({ session, callId, registration }: RelayRunCall) => {
    const epoch = session.toolResultEpoch;
    const settled = (): boolean | undefined => {
      if (signal.aborted) {
        return true;
      }
      if (registration.lost) {
        return false;
      }
      return session.closing?.reason === "completed" ||
        session.toolResultEpoch !== epoch ||
        session.activeAgentToolCalls.get(callId) !== registration
        ? true
        : undefined;
    };
    const isSuperseded = () =>
      session.pendingFinalToolResults.has(callId) || session.toolCalls.hasCancelled(callId);
    const isHeld = () =>
      settled() === undefined && !isSuperseded() && !confirmsRelayToolResult(session, callId);
    const cut =
      isForcedConsultCall(session, callId) &&
      (spoken?.text.length ?? 0) > FORCED_CONSULT_RESULT_MAX_CHARS;
    for (const wait of [
      () => notice?.after,
      () => (isResultAwaited(session, callId) ? undefined : turn?.waitForEarlier(session, signal)),
      () => waitForReconnect(isHeld),
      () =>
        isResultAwaited(session, callId) ? undefined : session.playback.waitForResponse(signal),
      () => waitForRelayOutput(session, signal),
      () =>
        isResultAwaited(session, callId)
          ? undefined
          : session.playback.waitForRequestedSpeech(signal),
      () => waitForReconnect(isHeld),
    ]) {
      const pending = settled() === undefined && !isSuperseded() ? wait() : undefined;
      if (pending) {
        await pending;
      }
    }
    const early = settled();
    if (early !== undefined) {
      return early;
    }
    const superseded = isSuperseded();
    const awaited = isResultAwaited(session, callId);
    const alreadyResponding = session.outputOwnership.phase === "owned";
    const framesBefore = session.playback.queuedFrames;
    const repeated =
      spoken !== undefined && wasInEarlierFinal(session, spoken.activeRunId, spoken.text);
    if (repeated) {
      rememberSpokenSteeredReply(session, registration.run.runId, spoken.text);
    }
    try {
      await submitRelayRunToolResult({
        relaySessionId: session.id,
        connId: session.connId,
        callId,
        result: params.result,
        signal,
      });
    } catch (error) {
      session.context.logGateway.warn(
        `failed to submit steered consult reply to realtime relay: ${formatError(error)}`,
      );
      return settled() ?? false;
    }
    const sent = confirmsRelayToolResult(session, callId);
    if (registration.lost || (!sent && !superseded)) {
      return signal.aborted;
    }
    if (
      !superseded &&
      !repeated &&
      !signal.aborted &&
      session.toolResultEpoch === epoch &&
      session.toolCalls.isAgentCompleted(callId)
    ) {
      session.playback.responseRequested({
        alreadyResponding,
        continuesResponse: awaited,
        framesBefore,
        onSpoken:
          spoken && !cut
            ? () => rememberSpokenSteeredReply(session, spoken.activeRunId, spoken.text)
            : undefined,
      });
    }
    return true;
  };
  const submissions = params.calls.map((call) => {
    const { session, callId } = call;
    const accepted = notice && (session.acceptedToolResults ??= new Set<string>()).add(callId);
    return submit(call).finally(() => accepted?.delete(callId));
  });
  return (await Promise.all(submissions)).every(Boolean);
}

type RelayLaterText = {
  text: string;
  signal: AbortSignal;
  activeRunId?: string;
};

export async function speakTalkRealtimeRelayLaterText(
  params: RelayLaterText & { calls: readonly RelayRunCall[] },
): Promise<void> {
  const callBySession = new Map(params.calls.map((call) => [call.session, call]));
  await Promise.all([...callBySession.values()].map((call) => queueRelayLaterText(call, params)));
}

function queueRelayLaterText(call: RelayRunCall, params: RelayLaterText): Promise<void> {
  const { session } = call;
  const { text, signal, activeRunId } = params;
  const last = session.waitingLaterText;
  if (last && last.signal === signal && last.tail === session.steeredSpeech) {
    last.texts.push(text);
    while (
      last.texts.length > 1 &&
      joinLaterTexts(last.texts).length > FORCED_CONSULT_RESULT_MAX_CHARS
    ) {
      last.texts.shift();
      last.dropped += 1;
    }
    return last.done;
  }
  const turn = reserveTalkRealtimeRelaySpeech([call], activeRunId);
  const { promise: done, resolve } = createDeferredCore();
  const waiting: RelayWaitingLaterText = {
    signal,
    tail: session.steeredSpeech,
    texts: [text],
    dropped: 0,
    done,
  };
  session.waitingLaterText = waiting;
  const speaking = speakWaitingLaterText(call, waiting, turn, activeRunId).finally(() => {
    stopWaiting(session, waiting);
    turn.release();
  });
  resolve(speaking);
  return done;
}

function joinLaterTexts(texts: readonly string[]): string {
  return texts.join("\n\n");
}

function stopWaiting(session: RelaySession, waiting: RelayWaitingLaterText): void {
  if (session.waitingLaterText === waiting) {
    session.waitingLaterText = undefined;
  }
}

async function speakWaitingLaterText(
  { session, epoch }: RelayRunCall,
  waiting: RelayWaitingLaterText,
  turn: RelaySpeechTurn,
  activeRunId?: string,
): Promise<void> {
  const { signal } = waiting;
  const isCurrent = () =>
    !signal.aborted &&
    relaySessions.get(session.id) === session &&
    session.toolResultEpoch === epoch;
  await turn.waitForEarlier(session, signal);
  if (isCurrent()) {
    await session.playback.waitForResponse(signal, session.outputOwnership.phase === "owned");
  }
  if (isCurrent()) {
    await waitForRelayOutput(session, signal);
    await session.playback.waitForRequestedSpeech(signal);
  }
  stopWaiting(session, waiting);
  const deliverable =
    !activeRunId || confirmsRelaySpeech(session) || session.bridge.bridge.isConnected();
  const texts = waiting.texts.filter(
    (text) => activeRunId === undefined || !wasInEarlierFinal(session, activeRunId, text),
  );
  if (!isCurrent() || !deliverable || texts.length === 0) {
    return;
  }
  if (waiting.dropped > 0) {
    session.context.logGateway.warn(
      `talk speech fell behind: left ${waiting.dropped} waiting progress text(s) unspoken`,
    );
  }
  const text = joinLaterTexts(texts);
  const alreadyResponding = session.outputOwnership.phase === "owned";
  const framesBefore = session.playback.queuedFrames;
  try {
    await speakRelayLaterText(session, text, signal);
  } catch (error) {
    if (isCurrent()) {
      session.context.logGateway.warn(
        `failed to speak later steered text through realtime relay: ${formatError(error)}`,
      );
      session.reportError(error);
    }
    return;
  }
  if (!isCurrent()) {
    return;
  }
  session.playback.responseRequested({
    alreadyResponding,
    framesBefore,
    onSpoken:
      activeRunId && text.length <= FORCED_CONSULT_RESULT_MAX_CHARS
        ? () => texts.forEach((spoken) => rememberSpokenSteeredReply(session, activeRunId, spoken))
        : undefined,
  });
}

function rememberSpokenSteeredReply(
  session: RelaySession,
  activeRunId: string,
  text: string,
): void {
  const replies = (session.spokenSteeredReplies ??= new Map<string, Set<string>>());
  const texts = (replies.get(activeRunId) ?? new Set<string>()).add(text);
  replies.set(activeRunId, texts);
}

function trackSteeredReply(
  session: RelaySession,
  activeRunId: string,
  released: Promise<void>,
): void {
  const replies = (session.pendingSteeredReplies ??= new Map<string, Promise<unknown>>());
  const pending = Promise.all([replies.get(activeRunId), released]).then(() => {
    if (replies.get(activeRunId) === pending) {
      replies.delete(activeRunId);
    }
  });
  replies.set(activeRunId, pending);
}

function submitRelayToolResult(params: RelayToolResultParams): void | Promise<void> {
  const session = getAgentRelaySession(params.relaySessionId, params.connId);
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

  if (forcedConsult) {
    return submitForcedTalkRealtimeRelayToolResult(session, forcedConsult, {
      result: params.result,
      options: params.options,
      signal: params.signal,
    });
  }

  if (cancelledAgentCall) {
    const cancellationEpoch = session.toolResultEpoch;
    const providerResult = buildRealtimeVoiceAgentCancelProviderResult(CANCELLED_CONSULT_MESSAGE);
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
    params.options?.suppressResponse === true &&
    session.bridge.bridge.supportsToolResultSuppression === false
  ) {
    throw new Error("Realtime provider does not support suppressed tool results");
  }
  const final = params.options?.willContinue !== true;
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
      result: params.signal?.aborted
        ? buildRealtimeVoiceAgentCancelProviderResult(CANCELLED_CONSULT_MESSAGE)
        : params.result,
      final,
    });
  };
  if (final) {
    const completion = submitFinalProviderToolResult({
      session,
      callId: params.callId,
      result: params.result,
      options: params.options,
      signal: params.signal,
      onAccepted,
    });
    return trackToolResultCompletion(session.pendingFinalToolResults, params.callId, completion);
  }
  const submit = () =>
    session.bridge.submitToolResult(
      resolveRelayProviderToolCallId(session, params.callId),
      params.result,
      params.options,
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
    const result = await controlTalkAgentRun({
      sessionKey: canonicalKey,
      runTarget,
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

export async function cancelTalkRealtimeRelayTurn(params: {
  relaySessionId: string;
  connId: string;
  reason?: string;
  turnId?: string;
}) {
  const session = getRelaySession(params.relaySessionId, params.connId);
  const turnId = session.harness.talk.activeTurnId;
  if (!turnId) {
    return { status: "idle" as const };
  }
  const requestedTurnId = normalizeOptionalString(params.turnId);
  if (requestedTurnId && turnId !== requestedTurnId) {
    return { status: "stale" as const };
  }
  if (session.outputOwnership.phase !== "unowned" && session.outputOwnership.turnId !== turnId) {
    return { status: "stale" as const };
  }
  const reason = params.reason ?? "client-cancelled";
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
  const rootCallIds = new Set([
    ...session.activeAgentToolCalls.keys(),
    ...forcedConsults.map(({ handle }) => handle.id),
  ]);
  for (const [callId, providerCallId] of session.providerToolCallIds) {
    if (
      !forcedNativeCallIds.has(providerCallId) &&
      !session.toolCalls.isAgentCompleted(callId) &&
      !session.toolCalls.isProviderCompleted(providerCallId)
    ) {
      rootCallIds.add(callId);
    }
  }
  const terminalEpoch = ++session.toolResultEpoch;
  for (const terminal of session.forcedTerminalProviderResults.values()) {
    terminal.withdrawSpeech?.();
  }
  session.forcedTerminalProviderResults.clear();
  if (!session.toolCalls.markCancelled([...rootCallIds, ...forcedNativeCallIds], turnId)) {
    throw new Error("Realtime relay cancellation could not record tool state");
  }
  for (const { handle, nativeCallIds } of forcedConsults) {
    session.harness.forcedConsults.markCancelled(handle);
    session.forcedTerminalProviderResults.set(handle.id, {
      result: buildRealtimeVoiceAgentCancelProviderResult(CANCELLED_CONSULT_MESSAGE),
      options: suppressedToolResultOptions(session),
      turnId,
      epoch: terminalEpoch,
      nativeCallIds,
    });
  }
  session.outputOwnership.phase = "cancelling";
  session.outputOwnership.turnId = turnId;
  const cancellationDrained = (session.outputOwnership.drain = createDeferredCore());
  session.playback.release();
  retireRelayAgentRuns(session, reason);
  cancelRelayTurn(session, turnId, reason);
  scheduleRelayCancellationDeadline(session, { turnId, reason, terminalEpoch });
  void Promise.allSettled(
    [...rootCallIds].map(async (callId) => {
      await submitRelayRunToolResult({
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
