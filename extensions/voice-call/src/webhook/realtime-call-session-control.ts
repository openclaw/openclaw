import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  buildRealtimeVoiceSpeakExactMessage,
  calculateMulawRms,
  type RealtimeVoiceAudioSink,
  type RealtimeVoiceBridgeSession,
  type RealtimeVoiceSessionHarness,
} from "openclaw/plugin-sdk/realtime-voice";
import { CallBriefSchema } from "../call-brief.js";
import { DEFAULT_VOICEMAIL_HOLD_OPENING_MAX_MS } from "../errand-config.js";
import type { CallRecord } from "../types.js";
import type { RealtimeAudioPacer } from "./realtime-audio-pacer.js";
import type { RealtimeReading } from "./realtime-reading.js";

const OUTBOUND_GREETING_FALLBACK_MS = 3_000;
export const REALTIME_MEDIA_INACTIVITY_TIMEOUT_MS = 30_000;
export const REALTIME_DISCONNECT_HANGUP_GRACE_MS = 2_000;
export const REALTIME_HOST_SPEECH_TIMEOUT_MS = 45_000;
const ASSISTANT_SPEECH_RMS_THRESHOLD = 0.035;
const ASSISTANT_ECHO_TAIL_MS = 400;

export type RealtimeCallControlResult = {
  success: boolean;
  error?: string;
};

export function speakOnRealtimeBridge(
  bridges: ReadonlyMap<string, Pick<RealtimeVoiceBridgeSession, "triggerGreeting">>,
  callId: string,
  instructions: string,
  startReading?: () => boolean,
): RealtimeCallControlResult {
  const bridge = bridges.get(callId);
  if (!bridge) {
    return { success: false, error: "No active realtime bridge for call" };
  }
  try {
    if (!startReading?.()) {
      bridge.triggerGreeting(instructions);
    }
    return { success: true };
  } catch (error) {
    return { success: false, error: formatErrorMessage(error) };
  }
}

export function buildForcedConsultSpeechPrompt(answers: readonly string[]): string {
  return [
    "Internal OpenClaw consult result is ready.",
    "Do not call tools for this internal result.",
    answers.length > 1
      ? "Speak each answer to the caller in order, briefly and naturally."
      : "Speak the following answer to the caller now, briefly and naturally:",
    answers.join("\n\n"),
  ].join("\n");
}

export function buildGreetingInstructions(
  baseInstructions: string | undefined,
  greeting: string | undefined,
): string | undefined {
  const trimmedGreeting = greeting?.trim();
  if (!trimmedGreeting) {
    return undefined;
  }
  const intro =
    "Start the call by greeting the caller naturally. Include this greeting in your first spoken reply:";
  return baseInstructions
    ? `${baseInstructions}\n\n${intro} "${trimmedGreeting}"`
    : `${intro} "${trimmedGreeting}"`;
}

export function buildVerbatimGreetingInstructions(
  baseInstructions: string | undefined,
  greeting: string | undefined,
): string | undefined {
  const trimmedGreeting = greeting?.trim();
  if (!trimmedGreeting) {
    return undefined;
  }
  const exactGreeting = [
    "For your first spoken reply, the first words must be the exact Answer below, verbatim and in its original language, with nothing before or after it.",
    "Then stop and listen.",
    buildRealtimeVoiceSpeakExactMessage({ text: trimmedGreeting, surfaceLabel: "the callee" }),
  ].join("\n");
  return baseInstructions ? `${baseInstructions}\n\n${exactGreeting}` : exactGreeting;
}

export function createOutboundGreetingController(params: {
  deferOpening: boolean;
  startReading?: () => boolean;
  instructions?: string;
  holdOpeningMaxMs?: number;
  call?: Pick<CallRecord, "direction" | "metadata">;
  acknowledge?: (instructions: string) => void;
}) {
  const waitForAnsweringMachine =
    params.call?.direction === "outbound" &&
    params.call.metadata?.voicemailManagedByHost &&
    params.call.metadata?.mode !== "notify"
      ? () => params.call?.metadata?.answeredBy
      : undefined;
  let speechMs = 0;
  let silenceMs = 0;
  let acknowledged = false;
  let claimed = false;
  let openingRequested = false;
  let closed = false;
  let waitingForAmd = Boolean(waitForAnsweringMachine);
  let machineDetected = false;
  let readySession: RealtimeVoiceBridgeSession | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clearTimer = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const speakOpening = (session: RealtimeVoiceBridgeSession) => {
    if (!params.startReading?.()) {
      session.triggerGreeting(params.instructions);
    }
  };
  const triggerOpening = () => {
    if (!closed && readySession && params.instructions && claim()) {
      speakOpening(readySession);
    }
  };
  const isBlocked = (): boolean => {
    const answeredBy = waitForAnsweringMachine?.();
    if (
      typeof answeredBy === "string" &&
      (answeredBy.startsWith("machine_") || answeredBy === "fax")
    ) {
      machineDetected = true;
      clearTimer();
    }
    if (machineDetected) {
      return true;
    }
    if (waitingForAmd && (answeredBy === "human" || answeredBy === "unknown")) {
      waitingForAmd = false;
      clearTimer();
      triggerOpening();
    }
    return waitingForAmd;
  };
  const claim = (): boolean => {
    if (closed || isBlocked() || claimed) {
      return false;
    }
    claimed = true;
    clearTimer();
    return true;
  };
  return {
    claim,
    isBlocked,
    noteInputAudio(audio: Buffer) {
      if (closed || !readySession || !isBlocked() || machineDetected || acknowledged) {
        return;
      }
      if (calculateMulawRms(audio) >= ASSISTANT_SPEECH_RMS_THRESHOLD) {
        speechMs += audio.length / 8;
        silenceMs = 0;
      } else {
        silenceMs += audio.length / 8;
        if (silenceMs >= 240) {
          speechMs = 0;
        }
      }
      if (speechMs <= 3_000) {
        return;
      }
      acknowledged = true;
      const brief = CallBriefSchema.safeParse(params.call?.metadata?.brief);
      const language = brief.success ? brief.data.language : undefined;
      params.acknowledge?.(
        [
          `Say only a short acknowledgement${language ? ` in ${JSON.stringify(language)}` : ""}, then stop and wait. Do not call tools.`,
          /^(es(?:[-_]|$)|spanish|español)/i.test(language ?? "")
            ? "Sí, un momento"
            : "Yes, one moment.",
        ].join("\n"),
      );
    },
    close() {
      closed = true;
      clearTimer();
    },
    resetSession() {
      readySession = undefined;
    },
    onReady(session: RealtimeVoiceBridgeSession) {
      if (!params.deferOpening && readySession === session) {
        return;
      }
      readySession = session;
      if (closed || machineDetected) {
        return;
      }
      if (isBlocked()) {
        if (!timer && !machineDetected) {
          timer = setTimeout(() => {
            if (isBlocked() && !machineDetected && !closed) {
              waitingForAmd = false;
              triggerOpening();
            }
          }, params.holdOpeningMaxMs ?? DEFAULT_VOICEMAIL_HOLD_OPENING_MAX_MS);
          timer.unref();
        }
        return;
      }
      if (!params.instructions || (claimed && (params.deferOpening || openingRequested))) {
        return;
      }
      if (!params.deferOpening) {
        openingRequested = true;
        speakOpening(session);
        return;
      }
      clearTimer();
      timer = setTimeout(() => {
        if (claim()) {
          speakOpening(session);
        }
      }, OUTBOUND_GREETING_FALLBACK_MS);
      timer.unref();
    },
  };
}

export type RealtimeCallCheckInDelivery = {
  startedAt: number;
  audible: boolean;
};

export type RealtimeCallIdleState = {
  callerPresent: boolean;
  checkIn?: RealtimeCallCheckInDelivery | "awaiting-answer";
  replyDeadline?: number;
};

export function createRealtimeCallActivityController(params: {
  idleHangupMs?: number;
  isPaused?: () => boolean;
  checkIn?: {
    state: RealtimeCallIdleState;
    canSpeak: () => boolean;
    speak: (instructions: string, delivery: RealtimeCallCheckInDelivery) => Promise<void>;
  };
  onCallerSpeech?: () => void;
  onIdle: () => void;
  onMediaWarning: () => void;
  onMediaTimeout: () => void;
}) {
  const pendingDelivery = params.checkIn?.state.checkIn;
  if (typeof pendingDelivery === "object" && pendingDelivery.audible) {
    pendingDelivery.startedAt = Date.now();
    pendingDelivery.audible = false;
  }
  let closed = false;
  let started = false;
  let consultsInFlight = 0;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let mediaTimer: ReturnType<typeof setTimeout> | undefined;
  const clearIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = undefined;
  };
  const clearMedia = () => {
    clearTimeout(mediaTimer);
    mediaTimer = undefined;
  };
  const handleIdle = () => {
    const checkIn = params.checkIn?.canSpeak() ? params.checkIn : undefined;
    let delivery = checkIn?.state.checkIn;
    if (checkIn && (typeof delivery === "object" || (checkIn.state.callerPresent && !delivery))) {
      if (typeof delivery !== "object") {
        delivery = { startedAt: Date.now(), audible: false };
        checkIn.state.checkIn = delivery;
      }
      void checkIn
        .speak(
          [
            "Say exactly the following line and nothing else.",
            "If the conversation is in another language, say the same line in that language instead.",
            "Do not describe what you are doing, do not add anything before or after it, and do not call any tools.",
            "Line: Hello? Are you still there?",
          ].join(" "),
          delivery,
        )
        .catch((error: unknown) => {
          if (closed || checkIn.state.checkIn !== delivery) {
            return;
          }
          if (consultsInFlight > 0) {
            checkIn.state.checkIn = "awaiting-answer";
          } else if (!params.isPaused?.()) {
            console.warn("[voice-call] Realtime idle check-in failed:", formatErrorMessage(error));
            params.onIdle();
          }
        });
      return;
    }
    params.onIdle();
  };
  const resetIdle = (replyDeadline?: number) => {
    clearIdle();
    if (
      closed ||
      !started ||
      !params.idleHangupMs ||
      consultsInFlight > 0 ||
      params.isPaused?.() === true
    ) {
      return;
    }
    const state = params.checkIn?.state;
    const delivery = state?.checkIn;
    if (state && delivery === "awaiting-answer") {
      const now = Date.now();
      state.replyDeadline = replyDeadline ?? now + params.idleHangupMs;
      idleTimer = setTimeout(params.onIdle, Math.max(0, state.replyDeadline - now)).unref();
      return;
    }
    idleTimer =
      typeof delivery !== "object"
        ? setTimeout(handleIdle, params.idleHangupMs).unref()
        : setTimeout(
            params.onIdle,
            delivery.audible
              ? params.idleHangupMs
              : Math.max(0, delivery.startedAt + REALTIME_HOST_SPEECH_TIMEOUT_MS - Date.now()),
          ).unref();
  };
  return {
    resumeCheckIn(this: void) {
      if (closed || consultsInFlight > 0) {
        return;
      }
      const delivery = params.checkIn?.state.checkIn;
      if (typeof delivery === "object" && !delivery.audible) {
        clearIdle();
        handleIdle();
      }
    },
    beginConsult(this: void) {
      consultsInFlight += 1;
      clearIdle();
    },
    close() {
      closed = true;
      clearIdle();
      clearMedia();
    },
    endConsult(this: void) {
      consultsInFlight = Math.max(0, consultsInFlight - 1);
      if (consultsInFlight === 0) {
        resetIdle();
      }
    },
    isPaused: () => consultsInFlight > 0,
    noteMedia(this: void) {
      if (closed) {
        return;
      }
      clearMedia();
      mediaTimer = setTimeout(() => {
        params.onMediaWarning();
        mediaTimer = setTimeout(params.onMediaTimeout, REALTIME_DISCONNECT_HANGUP_GRACE_MS).unref();
      }, REALTIME_MEDIA_INACTIVITY_TIMEOUT_MS);
      mediaTimer.unref();
    },
    noteCallerSpeech(this: void) {
      if (params.checkIn) {
        params.checkIn.state.callerPresent = true;
        params.checkIn.state.checkIn = undefined;
        params.checkIn.state.replyDeadline = undefined;
      }
      params.onCallerSpeech?.();
      resetIdle();
    },
    noteSpeech: resetIdle,
    start() {
      started = true;
      resetIdle(params.checkIn?.state.replyDeadline);
    },
  };
}

export function createRealtimeCallAudioController(params: {
  audioPacer: RealtimeAudioPacer;
  callId: string;
  harness: RealtimeVoiceSessionHarness;
  isOpen: () => boolean;
  isBlocked?: () => boolean;
  isOpening?: () => boolean;
  reading?: Pick<RealtimeReading, "isGreetingPlaying" | "isOpening" | "noteAudio">;
  pendingMarkAcks: Map<string, () => void>;
  providerCallId: string;
}) {
  let callerSpeechDetected = false;
  let greetingPending = true;
  let greetingResponseDone = false;
  const isGreetingPlaying = (): boolean => {
    const protectedOpening = params.reading?.isGreetingPlaying();
    if (protectedOpening !== undefined) {
      return protectedOpening;
    }
    const playing = params.harness.talk.outputAudioActive || params.audioPacer.hasPlaybackAudio(0);
    if (greetingResponseDone && !playing) {
      greetingPending = false;
    }
    return greetingPending && params.isOpening?.() === true && playing;
  };
  const canAcceptUserTranscript = () =>
    !isGreetingPlaying() &&
    (callerSpeechDetected || !params.audioPacer.hasPlaybackAudio(ASSISTANT_ECHO_TAIL_MS));
  const cancelOutputAudioForBargeIn = (
    source: "local" | "provider" | "host",
    interruptProvider?: (audioPlaybackActive: boolean) => void,
    clearedAudioBytes = 0,
  ): void => {
    if (source === "local" && params.reading?.isOpening()) {
      return;
    }
    if (source === "host") {
      callerSpeechDetected = false;
      if (params.isOpening?.()) {
        greetingPending = false;
      }
    }
    const outputAudioActive = params.harness.talk.outputAudioActive;
    const pendingTelephonyAudio = params.audioPacer.hasPendingAudio();
    if (
      source === "provider" &&
      !outputAudioActive &&
      !pendingTelephonyAudio &&
      clearedAudioBytes === 0
    ) {
      return;
    }
    const interruptedTurnId = params.harness.talk.activeTurnId;
    if (outputAudioActive || pendingTelephonyAudio) {
      interruptProvider?.(true);
    }
    const shouldClearTelephony = source !== "provider" || pendingTelephonyAudio;
    const clearedBytes =
      clearedAudioBytes + (shouldClearTelephony ? params.audioPacer.clearAudio() : 0);
    console.log(
      `[voice-call] realtime outbound audio cleared by ${source} barge-in callId=${params.callId} providerCallId=${params.providerCallId} queuedBytes=${clearedBytes}`,
    );
    if (!outputAudioActive || !interruptedTurnId) {
      return;
    }
    const reason = `${source}-barge-in`;
    params.harness.finishOutputAudio(reason);
    params.harness.talk.cancelTurn({
      turnId: interruptedTurnId,
      payload: { callId: params.callId, providerCallId: params.providerCallId, reason },
    });
  };
  const audioSink: RealtimeVoiceAudioSink = {
    isOpen: params.isOpen,
    sendAudio: (muLaw, metadata) => {
      if (params.isBlocked?.()) {
        return;
      }
      isGreetingPlaying();
      if (muLaw.length) {
        params.reading?.noteAudio(metadata?.responseId);
      }
      params.harness.recordOutputAudio(muLaw);
      params.audioPacer.sendAudio(muLaw, metadata);
    },
    getPlaybackState: () => params.audioPacer.getPlaybackState(),
    clearAudio: (reason) => {
      if (reason === "barge-in" && isGreetingPlaying()) {
        return;
      }
      params.harness.flushOutput(() => {
        greetingPending = false;
        const clearedBytes = params.audioPacer.clearAudio();
        if (reason === "barge-in") {
          callerSpeechDetected = true;
          cancelOutputAudioForBargeIn("provider", undefined, clearedBytes);
          return;
        }
        console.log(
          `[voice-call] realtime outbound audio clear requested callId=${params.callId} providerCallId=${params.providerCallId} queuedBytes=${clearedBytes}`,
        );
        params.harness.finishOutputAudio(reason ?? "clear");
      });
    },
    sendMark: (markName, acknowledge) => {
      params.audioPacer.sendMark(markName);
      if (markName && acknowledge) {
        params.pendingMarkAcks.set(markName, acknowledge);
      }
    },
  };
  return {
    audioSink,
    cancelOutputAudioForBargeIn,
    isGreetingPlaying,
    finishGreeting: () => {
      if (params.isOpening?.()) {
        greetingResponseDone = true;
      }
    },
    noteCallerSpeech: () => {
      callerSpeechDetected = true;
    },
    canAcceptUserTranscript,
    hasCallerSpeech: () => callerSpeechDetected,
    resetCallerSpeech: () => {
      callerSpeechDetected = false;
    },
    acceptUserTranscript(isFinal: boolean) {
      const accept = canAcceptUserTranscript();
      callerSpeechDetected = accept && !isFinal;
      return accept;
    },
  };
}
