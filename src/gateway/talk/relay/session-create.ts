import { randomUUID } from "node:crypto";
import { toStringifiedError } from "@openclaw/normalization-core/error-coercion";
import { resolveTimeoutMs } from "../../../config/timeout-defaults.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME } from "../../../talk/agent-consult-tool.js";
import {
  buildRealtimeVoiceAgentCancelProviderResult,
  isRealtimeVoiceAgentCancelRequest,
} from "../../../talk/agent-run-control-shared.js";
import { createClientVoiceTranscriptReadiness } from "../../../talk/client-voice-transcript-readiness.js";
import {
  REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
  type RealtimeVoiceCloseReason,
} from "../../../talk/provider-types.js";
import { createRealtimeVoiceSessionHarness } from "../../../talk/realtime-session-harness.js";
import { resolveRealtimeVoiceInterruptResponseOnInputAudio } from "../../../talk/realtime-session-policy.js";
import type { TalkEventInput } from "../../../talk/talk-session-controller.js";
import {
  VOICE_TRANSCRIPT_QUEUE_POLICY,
  voiceTranscriptEventId,
} from "../../../talk/voice-transcript.js";
import { createTalkClientAgentConsultRunner } from "../client-agent-consult.js";
import { createTalkRealtimeRunControlOwner } from "../realtime-run-control.js";
import {
  assertTalkRelaySessionCapacity,
  closeExpiredTalkRelaySessions,
} from "../relay-session-lifecycle.js";
import { markTalkVoiceSessionReady } from "../voice-selection.js";
import { bindTalkRealtimeRelayAgentConsult } from "./agent-consult.js";
import {
  buildAlreadyDeliveredToolResult,
  scheduleForcedAgentConsult,
  submitRealtimeAgentConsultWorkingResponse,
} from "./forced-consults.js";
import { resolveTalkRealtimeRelayPresentation, UNCLASSIFIED_PROVIDER_ERROR } from "./issues.js";
import { RelayLateResults } from "./late-results.js";
import {
  adoptTalkRealtimeRelaySession,
  cancelTalkRealtimeRelayProviderToolCall,
  closeRelaySession,
  registerTalkRealtimeRelayAgentRun,
  prepareTalkRealtimeRelayAgentControl,
} from "./operations.js";
import { submitFinalProviderToolResult, suppressedToolResultOptions } from "./provider-results.js";
import {
  pruneInactiveRelayAgentRuns,
  resetTalkRealtimeRelayContinuity,
  RELAY_SESSION_TTL_MS,
  RELAY_TRANSCRIPT_ECHO_LOOKBACK_MS,
  adoptRelayProviderToolCallId,
  drainingRelaySessions,
  broadcastToOwner,
  ensureRelayTurn,
  relaySessions,
  type CreateTalkRealtimeRelaySessionParams,
  type RelayClearReason,
  type RelaySession,
  TalkRealtimeRelayOutputOwnership,
  type TalkRealtimeRelaySessionResult,
} from "./state.js";
import {
  MAX_RELAY_TOOL_CALL_IDENTITIES,
  MAX_RELAY_TOOL_CALL_IDENTITY_BYTES,
  RelayToolCallLedger,
} from "./tool-call-ledger.js";
import { enqueueRelayVoiceTranscript } from "./voice.js";

const RELAY_OUTPUT_AUDIO_FRAME_BYTES = 960;
const PROVIDER_CANCELLED_CONSULT_PROMPT = [
  "The earlier OpenClaw request was interrupted before it reported back, so its outcome is unknown; some steps may already have happened.",
  "Do not say it finished or that nothing happened. Check what was done before running it again.",
].join(" ");

export function createTalkRealtimeRelaySession(
  params: CreateTalkRealtimeRelaySessionParams,
): TalkRealtimeRelaySessionResult {
  closeExpiredTalkRelaySessions({
    sessions: relaySessions.values(),
    closeSession: (session) => void closeRelaySession(session, "completed"),
  });
  assertTalkRelaySessionCapacity(
    [...relaySessions.values(), ...drainingRelaySessions],
    params.connId,
    "realtime relay",
  );
  const { publicModel, publicError, reconnectFailureMessage, voice, ...voiceSelection } =
    resolveTalkRealtimeRelayPresentation(params);
  const relaySessionId = randomUUID();
  const expiresAtMs = Date.now() + RELAY_SESSION_TTL_MS;
  const harness = createRealtimeVoiceSessionHarness({
    talk: {
      sessionId: relaySessionId,
      mode: "realtime",
      transport: "gateway-relay",
      brain: params.controlSource === "none" ? "none" : "agent-consult",
      provider: params.provider.id,
      maxRecentEvents: 20,
    },
    talkPayloads: {
      turnStarted: () => ({}),
      turnEnded: (reason) => ({ reason }),
      inputAudioDelta: (audio) => ({ byteLength: audio.byteLength }),
      outputAudioStarted: () => ({}),
      outputAudioDelta: (audio) => ({ byteLength: audio.byteLength }),
      outputAudioDone: (reason) => ({ reason }),
    },
    transcriptLookbackMs: RELAY_TRANSCRIPT_ECHO_LOOKBACK_MS,
    captureBridgeEvents: false,
  });
  const eventOwner = {
    id: relaySessionId,
    context: params.context,
    connId: params.connId,
    harness,
  };
  const emit = (event: Parameters<typeof broadcastToOwner>[1], talkEvent?: TalkEventInput) =>
    broadcastToOwner(eventOwner, event, talkEvent);
  const realtimeRelayIssue = (message: string, phase: string) => ({
    code: "realtime_unavailable" as const,
    message,
    provider: params.provider.id,
    ...(publicModel ? { model: publicModel } : {}),
    transport: "gateway-relay" as const,
    phase,
  });
  const emitError = (issue: { message: string }) =>
    emit({ type: "error", ...issue }, { type: "session.error", payload: issue, final: true });
  let currentOutputItemId: string | undefined;
  let playbackTurnId: string | undefined;
  let ready = false;
  let continuityResetActive = false;
  let failureEmitted = false;
  let reconnecting = false;
  let dropExplained = false;
  let sessionFailureRequested = false;
  const constructionTerminal: {
    current?: { kind: "error"; error: Error } | { kind: "close"; reason: RealtimeVoiceCloseReason };
  } = {};
  const relayRef: { current?: RelaySession } = {};
  const getActiveRelay = (): RelaySession | undefined => {
    const relay = relayRef.current;
    return relay && relaySessions.get(relay.id) === relay ? relay : undefined;
  };
  const clearPlayback = (reason?: RelayClearReason) => {
    const turnId = playbackTurnId;
    playbackTurnId = undefined;
    outputOwnership.unplayedMarks.clear();
    const audioReason = reason === "session.continuity.reset" ? "clear" : (reason ?? "clear");
    emit(
      { type: "clear", ...(reason ? { reason } : {}) },
      turnId
        ? { type: "output.audio.done", turnId, payload: { reason: audioReason }, final: true }
        : undefined,
    );
  };
  const bridgeRef: { current?: ReturnType<typeof harness.createBridge> } = {};
  const outputOwnership = new TalkRealtimeRelayOutputOwnership(
    () => harness.talk.activeTurnId,
    () => harness.ensureTurn(),
    (message) => {
      const relay = getActiveRelay();
      relay?.failSession(message);
      if (!relay) {
        constructionTerminal.current ??= { kind: "error", error: new Error(message) };
      }
    },
    () => {
      const bridge = bridgeRef.current?.bridge;
      return bridge?.outputAudioMode === "continuous" || bridge?.announcesResponseStart === false;
    },
    () => bridgeRef.current?.bridge.isConnected() === true,
    (error, progress) =>
      progress
        ? params.context.logGateway.warn(
            `realtime relay progress update was not spoken; the closing answer still carries it: ${formatErrorMessage(error)}`,
          )
        : bridgeRequest.onError?.(toStringifiedError(error)),
  );
  const { agentId: relayAgentId, canonicalKey } = params.sessionTarget;
  const transcriptReadiness = createClientVoiceTranscriptReadiness({
    flushTranscript: async () => {
      await getActiveRelay()?.voiceTranscriptQueue.flush();
    },
  });
  const consultRunner = createTalkClientAgentConsultRunner({
    config: params.cfg ?? params.context.getRuntimeConfig(),
    context: params.context,
    sessionTarget: params.sessionTarget,
    ownerConnId: params.connId,
    authority: params.consultAuthority,
    runAuthority: params.runAuthority,
    getVoiceSessionId: () => relaySessionId,
    initialItems: params.initialItems ?? [],
    runIdPrefix: "talk-realtime-relay-consult",
    surface: "a gateway-relay Talk session",
    registerRun: async ({ runId, assertCurrent }) => {
      if (!getActiveRelay()) {
        throw new Error("Realtime gateway-relay session is closed");
      }
      const registration = await registerTalkRealtimeRelayAgentRun({
        relaySessionId,
        connId: params.connId,
        sessionKey: canonicalKey,
        runId,
        assertCurrent,
      });
      if (!getActiveRelay() || !registration.isCurrent()) {
        registration.release();
        throw new Error("Realtime gateway-relay session is closed");
      }
      return registration;
    },
  });
  const runAgentConsult = bindTalkRealtimeRelayAgentConsult(
    consultRunner.runPrompt,
    () => getActiveRelay() !== undefined,
    (signal) => transcriptReadiness.wait(signal),
  );
  const runControl = createTalkRealtimeRunControlOwner({
    controlSource: params.controlSource,
    supportsToolCalls: params.capabilities?.supportsToolCalls,
    hasActiveRun: () => {
      const relay = getActiveRelay();
      return Boolean(relay && pruneInactiveRelayAgentRuns(relay) > 0);
    },
    prepare: (args) => {
      const relay = getActiveRelay();
      if (!relay || !args || typeof args !== "object" || Array.isArray(args)) {
        throw new Error("Realtime relay control session is closed");
      }
      const text = (args as { text?: unknown }).text;
      if (typeof text !== "string") {
        throw new Error("Realtime relay control text is required");
      }
      return prepareTalkRealtimeRelayAgentControl({
        relaySessionId,
        connId: params.connId,
        text,
      });
    },
    speak: (message) => {
      if (getActiveRelay()) {
        outputOwnership.speak(() => bridgeRef.current?.sendUserMessage?.(message));
      }
    },
    warn: (message) => {
      if (getActiveRelay()) {
        params.context.logGateway.warn(message);
      }
    },
  });
  const bridgeRequest: Parameters<typeof harness.createBridge>[0] = {
    provider: outputOwnership.bind(
      params.provider,
      params.controlSource === "none" ? undefined : runAgentConsult,
    ),
    capabilities: params.capabilities,
    cfg: params.cfg,
    agentId: relayAgentId,
    providerConfig: params.providerConfig,
    audioFormat: REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
    instructions: params.instructions,
    language: params.language,
    autoRespondToAudio: params.forceAgentConsultOnFinalTranscript !== true,
    interruptResponseOnInputAudio: resolveRealtimeVoiceInterruptResponseOnInputAudio(
      params.providerConfig.interruptResponseOnInputAudio,
    ),
    tools: params.tools,
    ...(runControl.handleDelegationInput
      ? {
          handleDelegationInput: (text, respond) => {
            const relay = getActiveRelay();
            if (!relay) {
              return "control";
            }
            return runControl.handleDelegationInput!(text, (message) => {
              if (getActiveRelay() === relay) {
                respond(message);
              }
            });
          },
        }
      : {}),
    markStrategy: "transport",
    audioSink: {
      isOpen: () => Boolean(getActiveRelay()),
      sendAudio: (audio) => {
        if (!getActiveRelay() || outputOwnership.suppressingOutput) {
          return;
        }
        const outputTurnId = outputOwnership.resolve(true);
        if (!outputTurnId) {
          return;
        }
        const outputAudioTargetMs = bridgeRef.current?.bridge.outputAudioTargetMs;
        for (let offset = 0; offset < audio.byteLength; offset += RELAY_OUTPUT_AUDIO_FRAME_BYTES) {
          const frame = audio.subarray(
            offset,
            Math.min(offset + RELAY_OUTPUT_AUDIO_FRAME_BYTES, audio.byteLength),
          );
          playbackTurnId = outputTurnId;
          outputOwnership.heardTurnId = outputTurnId;
          emit(
            {
              type: "audio",
              audioBase64: frame.toString("base64"),
              ...(outputAudioTargetMs !== undefined ? { outputAudioTargetMs } : {}),
              ...(currentOutputItemId ? { itemId: currentOutputItemId } : {}),
              ...(outputOwnership.responseId ? { responseId: outputOwnership.responseId } : {}),
            },
            {
              type: "output.audio.delta",
              turnId: outputTurnId,
              payload: { byteLength: frame.byteLength },
            },
          );
        }
      },
      clearAudio: clearPlayback,
      sendMark: (markName) => {
        if (!getActiveRelay()) {
          return;
        }
        const outputTurnId = outputOwnership.resolve(false);
        if (!outputTurnId) {
          if (outputOwnership.phase !== "owned") {
            bridgeRef.current?.acknowledgeMark(markName);
          }
          return;
        }
        outputOwnership.unplayedMarks.add(markName);
        emit({ type: "mark", markName });
      },
    },
    onEvent: (event) => {
      const relay = getActiveRelay();
      if (!relay) {
        return;
      }
      if (event.direction === "client" && event.type === "session.continuity.reset") {
        if (continuityResetActive) {
          return;
        }
        continuityResetActive = true;
        ready = false;
        currentOutputItemId = undefined;
        outputOwnership.resetContinuity();
        const activeTurnId = relay.harness.talk.activeTurnId;
        if (!activeTurnId || (playbackTurnId && playbackTurnId !== activeTurnId)) {
          clearPlayback(activeTurnId ? undefined : event.type);
        }
        const talkEvent = resetTalkRealtimeRelayContinuity(relay, event.type);
        if (!getActiveRelay()) {
          return;
        }
        playbackTurnId = undefined;
        if (talkEvent) {
          emit({
            type: "clear",
            talkEvent,
          });
        }
        return;
      }
      if (event.direction !== "server") {
        if (event.type === "session.reconnect.scheduled") {
          reconnecting = true;
        } else if (event.type === "session.reconnect.ready") {
          reconnecting = false;
          dropExplained = false;
          outputOwnership.providerReady();
        } else if (
          !dropExplained &&
          (event.type === "session.reconnect.blocked" ||
            event.type === "session.reconnect.exhausted")
        ) {
          failureEmitted = true;
          emitError(realtimeRelayIssue(reconnectFailureMessage(event.detail), "stream"));
        }
        return;
      }
      if (event.type === "response.created") {
        const turnId = outputOwnership.resolve(false);
        if (turnId) {
          emit({ type: "responseStarted", turnId });
        }
        return;
      }
      if (event.type === "session.created") {
        continuityResetActive = false;
      }
      if (
        (event.type === "response.done" || event.type === "response.cancelled") &&
        outputOwnership.finish(event.responseId, true) === "cancelled"
      ) {
        currentOutputItemId = undefined;
        return;
      }
      if (event.type === "tool.call.cancelled" && event.itemId) {
        const relayCallId = cancelTalkRealtimeRelayProviderToolCall(relay, event.itemId);
        if (relayCallId) {
          emit({
            type: "toolCallCancelled",
            callId: relayCallId,
          });
          bridgeRef.current?.sendUserMessage?.(PROVIDER_CANCELLED_CONSULT_PROMPT);
        }
        return;
      }
      if (
        event.type === "conversation.output_audio.delta" ||
        event.type === "response.audio.delta" ||
        event.type === "response.output_audio.delta"
      ) {
        currentOutputItemId = event.itemId ?? currentOutputItemId;
        outputOwnership.responseId = event.responseId ?? outputOwnership.responseId;
      }
    },
    onResponseDone: (outcome) => {
      if (!getActiveRelay()) {
        return;
      }
      const responseId = outcome.responseId ?? outputOwnership.responseId;
      const interrupted =
        outcome.status === "cancelled" &&
        bridgeRef.current?.bridge.announcesResponseStart === false;
      const disposition = outputOwnership.finish(responseId, false, interrupted);
      if (disposition === "ignore") {
        return;
      }
      if (disposition === "cancelled") {
        currentOutputItemId = undefined;
        return;
      }
      const terminalTalkEvent = harness.talk.recentEvents.at(-1);
      emit({
        type: "audioDone",
        ...(currentOutputItemId ? { itemId: currentOutputItemId } : {}),
        ...(responseId ? { responseId } : {}),
        ...(terminalTalkEvent &&
        (terminalTalkEvent.type === "turn.ended" || terminalTalkEvent.type === "turn.cancelled")
          ? { talkEvent: terminalTalkEvent }
          : {}),
      });
      currentOutputItemId = undefined;
      if (outcome.status === "failed" || outcome.status === "incomplete") {
        const issue = realtimeRelayIssue(publicError(outcome.error ?? outcome).message, "response");
        const errorTalkEvent = harness.talk.recentEvents.findLast(
          (event) => event.type === "session.error" && event.payload === outcome,
        );
        emit({
          type: "error",
          ...issue,
          ...(errorTalkEvent ? { talkEvent: { ...errorTalkEvent, payload: issue } } : {}),
        });
      }
    },
    onTranscript: (role, text, final, metadata) => {
      const relay = getActiveRelay() ?? (relayRef.current?.closing ? relayRef.current : undefined);
      if (!relay || relay.voiceSessionClose) {
        return;
      }
      if (role === "assistant" && outputOwnership.suppressingOutput) {
        return;
      }
      const previousTranscriptSeq = relay.voiceTranscriptSeq;
      const enqueueTranscript = () => enqueueRelayVoiceTranscript(relay, role, text);
      if (
        final &&
        !(relay.closing?.runTranscript
          ? relay.closing.runTranscript(enqueueTranscript)
          : enqueueTranscript())
      ) {
        return;
      }
      const transcriptIdentity =
        relay.voiceTranscriptSeq > previousTranscriptSeq
          ? {
              transcriptId: voiceTranscriptEventId(relay.id, String(relay.voiceTranscriptSeq)),
            }
          : {};
      const transcriptEvent = {
        type: "transcript" as const,
        role,
        text,
        final,
        ...metadata,
        ...transcriptIdentity,
      };
      if (relay.closing) {
        emit(transcriptEvent);
        return;
      }
      if (role === "user" && final && !relay.harness.isLikelyAssistantEchoTranscript(text)) {
        relay.lateResults.resume();
      }
      const outputTurnId = role === "assistant" ? outputOwnership.resolve(true) : undefined;
      if (role === "assistant" && !outputTurnId) {
        return;
      }
      const turnId = outputTurnId ?? ensureRelayTurn(relay);
      const eventType =
        role === "assistant"
          ? final
            ? "output.text.done"
            : "output.text.delta"
          : final
            ? "transcript.done"
            : "transcript.delta";
      const payload = role === "assistant" ? { text } : { role, text };
      emit(transcriptEvent, { type: eventType, turnId, payload, final });
      if (params.controlSource === "transcript" && role === "user" && final && text.trim()) {
        const question = text.trim();
        if (relay.harness.isLikelyAssistantEchoTranscript(question)) {
          return;
        }
        if (isRealtimeVoiceAgentCancelRequest(question)) {
          relay.lateResults.discard();
          outputOwnership.stopQueuedSpeech();
        }
        if (runControl.handleSpoken(question)) {
          return;
        }
        if (params.forceAgentConsultOnFinalTranscript === true) {
          scheduleForcedAgentConsult(relay, question);
        }
      }
    },
    onToolCall: (toolCall) => {
      const relay = getActiveRelay();
      if (!relay || params.controlSource === "none" || outputOwnership.suppressingOutput) {
        return;
      }
      const outputTurnId = outputOwnership.resolve(true);
      if (!outputTurnId) {
        return;
      }
      const providerCallId = toolCall.callId;
      const relayCallId = adoptRelayProviderToolCallId(relay, providerCallId);
      if (!relayCallId) {
        return;
      }
      const stopped = outputOwnership.stoppedResponse;
      if (stopped) {
        relay.toolCalls.markStopped([relayCallId]);
      }
      let shouldSubmitWorkingResult = false;
      if (toolCall.name === REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME) {
        const forcedConsult = relay.harness.forcedConsults.recordNativeConsult(
          toolCall.args,
          providerCallId,
        );
        if (forcedConsult.kind === "in_flight" || forcedConsult.kind === "already_delivered") {
          if (forcedConsult.kind === "already_delivered") {
            const result = relay.harness.forcedConsults.isCancelled(forcedConsult.handle)
              ? buildRealtimeVoiceAgentCancelProviderResult(
                  "OpenClaw cancelled this consult before completion. Do not restart it.",
                )
              : buildAlreadyDeliveredToolResult();
            return submitFinalProviderToolResult({
              session: relay,
              callId: providerCallId,
              result,
              options: suppressedToolResultOptions(relay),
            });
          }
          if (relay.forcedTerminalProviderResults.has(forcedConsult.handle.id)) {
            return relay.pendingFinalToolResults.get(forcedConsult.handle.id);
          }
          return stopped
            ? undefined
            : submitRealtimeAgentConsultWorkingResponse(relay, relayCallId);
        }
        shouldSubmitWorkingResult = !stopped;
      }
      emit(
        {
          type: "toolCall",
          itemId: toolCall.itemId,
          callId: relayCallId,
          name: toolCall.name,
          args: toolCall.args,
        },
        {
          type: "tool.call",
          itemId: toolCall.itemId,
          callId: relayCallId,
          turnId: outputTurnId,
          payload: { name: toolCall.name, args: toolCall.args },
        },
      );
      if (shouldSubmitWorkingResult) {
        return submitRealtimeAgentConsultWorkingResponse(relay, relayCallId, outputTurnId);
      }
    },
    onReady: () => {
      if (!getActiveRelay()) {
        return;
      }
      ready = true;
      outputOwnership.providerReady();
      markTalkVoiceSessionReady(relaySessionId, params.connId, relayAgentId);
      continuityResetActive = false;
      emit({ type: "ready" }, { type: "session.ready", payload: null });
    },
    onError: (error) => {
      const active = getActiveRelay();
      if (!active) {
        if (!relayRef.current) {
          constructionTerminal.current ??= { kind: "error", error };
        }
        return;
      }
      const issue = realtimeRelayIssue(publicError(error).message, ready ? "stream" : "connect");
      failureEmitted = true;
      dropExplained = reconnecting && issue.message !== UNCLASSIFIED_PROVIDER_ERROR;
      emitError(issue);
    },
    onClose: (reason) => {
      void runControl.close();
      const active = getActiveRelay() ?? relayRef.current;
      if (!active) {
        constructionTerminal.current ??= { kind: "close", reason };
        return;
      }
      if (!active.closing && !ready && !failureEmitted) {
        const issue = realtimeRelayIssue(
          "Realtime provider closed before the session became ready.",
          "connect",
        );
        emitError(issue);
      }
      void closeRelaySession(active, reason);
    },
  };
  let bridge: ReturnType<typeof harness.createBridge>;
  try {
    bridge = harness.createBridge(bridgeRequest);
  } catch (error) {
    transcriptReadiness.close();
    throw publicError(error);
  }
  bridgeRef.current = bridge;
  if (bridge.bridge.announcesResponseStart === false) {
    outputOwnership.orderSpeech();
    outputOwnership.replyStartMaxMs = resolveTimeoutMs(
      "gateway.talk-reply-start",
      8_000,
      params.cfg,
    );
  }
  const earlyTerminal = constructionTerminal.current;
  if (earlyTerminal) {
    transcriptReadiness.close();
    harness.close();
    const reportCloseFailure = () =>
      params.context.logGateway.warn(
        "failed to close realtime relay bridge after provider terminated during creation: Realtime provider error.",
      );
    try {
      void Promise.resolve(bridge.close()).catch(reportCloseFailure);
    } catch {
      reportCloseFailure();
    }
    if (earlyTerminal.kind === "error") {
      throw publicError(earlyTerminal.error);
    }
    throw new Error(`Realtime provider closed during session creation: ${earlyTerminal.reason}`);
  }
  const failSession = (message: string) => {
    const active = relaySessions.get(relaySessionId);
    if (!active || sessionFailureRequested) {
      return;
    }
    sessionFailureRequested = true;
    if (!failureEmitted) {
      failureEmitted = true;
      emitError({ message });
    }
    void closeRelaySession(active, "error");
  };
  const lateResults = new RelayLateResults(getActiveRelay);
  outputOwnership.onIdle = () => lateResults.onIdle();
  outputOwnership.onReady = () => lateResults.onReady();
  outputOwnership.hasLateResult = () => lateResults.hasWaiting();
  const relay: RelaySession = {
    getToolAuthorityOverlay: consultRunner.getToolAuthorityOverlay,
    id: relaySessionId,
    connId: params.connId,
    context: params.context,
    bridge,
    harness,
    capabilities: params.capabilities,
    outputOwnership,
    sessionTarget: params.sessionTarget,
    expiresAtMs,
    cleanupTimer: setTimeout(() => {
      const active = relaySessions.get(relaySessionId);
      if (active) {
        void closeRelaySession(active, "completed");
      }
    }, RELAY_SESSION_TTL_MS),
    activeAgentRuns: new Map(),
    provider: params.provider.id,
    activeAgentToolCalls: new Map(),
    toolCalls: new RelayToolCallLedger({
      onOverflow: () =>
        failSession(
          `Realtime relay tool-call session limit exceeded (${MAX_RELAY_TOOL_CALL_IDENTITIES} identities or ${MAX_RELAY_TOOL_CALL_IDENTITY_BYTES} UTF-8 bytes)`,
        ),
    }),
    providerToolCallIds: new Map(),
    relayToolCallIdsByProviderId: new Map(),
    pendingFinalToolResults: new Map(),
    pendingProviderToolResults: new Map(),
    pendingWorkingToolResults: new Map(),
    forcedTerminalProviderResults: new Map(),
    toolResultEpoch: 0,
    lateResults,
    ...(params.cfg ? { voiceConfig: params.cfg } : {}),
    voiceSessionCreated: false,
    voiceTranscriptSeq: 0,
    voiceTranscriptQueue: VOICE_TRANSCRIPT_QUEUE_POLICY.createQueue(),
    transcriptReadiness,
    runAuthority: params.runAuthority,
    failSession,
  };
  relayRef.current = relay;
  adoptTalkRealtimeRelaySession(relay, {
    ...voiceSelection,
    voiceChangeId: params.voiceChangeId,
    providerReady: ready,
  });
  bridge.connect().catch((error: unknown) => {
    const active = relaySessions.get(relaySessionId);
    if (active !== relay) {
      return;
    }
    const issue = realtimeRelayIssue(publicError(error).message, "connect");
    failureEmitted = true;
    emitError(issue);
    void closeRelaySession(active, "error");
  });

  return {
    provider: params.provider.id,
    transport: "gateway-relay",
    relaySessionId,
    audio: {
      inputEncoding: "pcm16",
      inputSampleRateHz: REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ.sampleRateHz,
      outputEncoding: "pcm16",
      outputSampleRateHz: REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ.sampleRateHz,
    },
    ...(publicModel ? { model: publicModel } : {}),
    ...(voice ? { voice } : {}),
    expiresAt: Math.floor(expiresAtMs / 1000),
  };
}
