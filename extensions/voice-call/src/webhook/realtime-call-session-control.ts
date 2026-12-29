import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  buildRealtimeVoiceSpeakExactMessage,
  calculateMulawRms,
  type RealtimeVoiceAudioSink,
  type RealtimeVoiceBridgeSession,
  type RealtimeVoiceSessionHarness,
} from "openclaw/plugin-sdk/realtime-voice";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { CallBriefSchema } from "../call-brief.js";
import { DEFAULT_VOICEMAIL_HOLD_OPENING_MAX_MS } from "../errand-config.js";
import type { CallRecord } from "../types.js";
import type { RealtimeAudioPacer } from "./realtime-audio-pacer.js";

export const isAudible = (audio: Buffer) => audio.length > 0 && calculateMulawRms(audio) >= 0.035;
const ASSISTANT_ECHO_TAIL_MS = 400;
// Continuous audio has no turn receipt. Wait for quiet after carrier speech,
// but bound the mute even if the bridge sends only silence.
const GREETING_QUIET_OUTPUT_MS = 1_500;
const GREETING_AUDIBLE_START_TIMEOUT_MS = 5_000;
// One byte per 8 kHz mu-law sample. Keep at most the last quiet window.
const MULAW_BYTES_PER_MS = 8;
const GREETING_HELD_CALLER_AUDIO_MAX_BYTES = MULAW_BYTES_PER_MS * GREETING_QUIET_OUTPUT_MS;
// Paced bridges queue at most five seconds, including bursts behind a replay.
const PACED_INPUT_QUEUE_MAX_MS = 5_000;

export type RealtimeCallControlResult = {
  success: boolean;
  error?: string;
};

export function speakOnRealtimeBridge(
  bridges: ReadonlyMap<string, Pick<RealtimeVoiceBridgeSession, "triggerGreeting">>,
  callId: string,
  instructions: string,
): RealtimeCallControlResult {
  const bridge = bridges.get(callId);
  if (!bridge) {
    return { success: false, error: "No active realtime bridge for call" };
  }
  try {
    bridge.triggerGreeting(instructions);
    return { success: true };
  } catch (error) {
    return { success: false, error: formatErrorMessage(error) };
  }
}

export function buildForcedConsultSpeechPrompt(result: string): string {
  return [
    "Internal OpenClaw consult result is ready.",
    "Do not call tools for this internal result.",
    "Speak the following answer to the caller now, briefly and naturally:",
    result,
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
  cfg?: OpenClawConfig;
  deferOpening: boolean;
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
  const triggerOpening = () => {
    if (!closed && readySession && params.instructions && claim()) {
      readySession.triggerGreeting(params.instructions);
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
      if (isAudible(audio)) {
        speechMs += audio.length / MULAW_BYTES_PER_MS;
        silenceMs = 0;
      } else {
        silenceMs += audio.length / MULAW_BYTES_PER_MS;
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
        session.triggerGreeting(params.instructions);
        return;
      }
      clearTimer();
      timer = setTimeout(
        () => {
          if (claim()) {
            session.triggerGreeting(params.instructions);
          }
        },
        resolveTimeoutMs("plugin.voice-call.realtime.outbound-greeting", 3_000, params.cfg),
      );
      timer.unref();
    },
  };
}

export function resolveRealtimeHostSpeechTimeoutMs(cfg?: OpenClawConfig): number {
  return resolveTimeoutMs("plugin.voice-call.realtime.host-speech", 45_000, cfg);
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
  hostSpeechTimeoutMs?: number;
  cfg?: OpenClawConfig;
  idleHangupMs?: number;
  isPaused?: () => boolean;
  checkIn?: {
    state: RealtimeCallIdleState;
    canSpeak: () => boolean;
    speak: (instructions: string, delivery: RealtimeCallCheckInDelivery) => Promise<void>;
  };
  onCallerSpeech?: () => void;
  onIdle: () => void;
  onMediaWarning: (timeoutMs: number, graceMs: number) => void;
  onMediaTimeout: () => void;
}) {
  const hostSpeechTimeoutMs =
    params.hostSpeechTimeoutMs ?? resolveRealtimeHostSpeechTimeoutMs(params.cfg);
  const mediaTimeoutMs = resolveTimeoutMs(
    "plugin.voice-call.realtime.media-inactivity",
    30_000,
    params.cfg,
  );
  const pendingDelivery = params.checkIn?.state.checkIn;
  if (typeof pendingDelivery === "object" && pendingDelivery.audible) {
    pendingDelivery.startedAt = Date.now();
    pendingDelivery.audible = false;
  }
  let closed = false;
  let started = false;
  let consultsInFlight = 0;
  // A paced bridge accepts the whole opening buffer synchronously, but plays
  // one frame at a time. Following input queues behind it until the gap drains.
  let replay: { queuedUntil: number; speechUntil: number } | undefined;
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
        ? setTimeout(
            handleIdle,
            params.idleHangupMs +
              (replay ? Math.max(0, replay.speechUntil - performance.now()) : 0),
          ).unref()
        : setTimeout(
            params.onIdle,
            delivery.audible
              ? params.idleHangupMs
              : Math.max(0, delivery.startedAt + hostSpeechTimeoutMs - Date.now()),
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
        const graceMs = resolveTimeoutMs(
          "plugin.voice-call.realtime.media-inactivity-grace",
          2_000,
          params.cfg,
        );
        params.onMediaWarning(mediaTimeoutMs, graceMs);
        mediaTimer = setTimeout(params.onMediaTimeout, graceMs).unref();
      }, mediaTimeoutMs);
      mediaTimer.unref();
    },
    notePacedReplay(frames: Buffer[]) {
      const bytes = frames.reduce((sum, frame) => sum + frame.length, 0);
      const queuedUntil = performance.now() + bytes / MULAW_BYTES_PER_MS;
      replay = { queuedUntil, speechUntil: queuedUntil };
      resetIdle();
    },
    resetPacedReplay() {
      // A continuity reset discards input, but isn't speech. Keep the armed deadline.
      replay = undefined;
    },
    noteInputAudio(bytes: number, audible: boolean) {
      if (replay) {
        const now = performance.now();
        if (replay.queuedUntil <= now) {
          replay = undefined;
        } else {
          // Silence occupies the queue, but must never renew the idle timer.
          replay.queuedUntil = Math.min(
            now + PACED_INPUT_QUEUE_MAX_MS,
            replay.queuedUntil + bytes / MULAW_BYTES_PER_MS,
          );
          if (audible) {
            replay.speechUntil = replay.queuedUntil;
          }
        }
      }
      if (audible) {
        resetIdle();
      }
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
  replayCallerAudio?: (frames: Buffer[]) => void;
  onOpeningGateChange?: () => void;
  pendingMarkAcks: Map<string, () => void>;
  providerCallId: string;
}) {
  let callerSpeechDetected = false;
  let greetingPending = true;
  let greetingResponseDone = false;
  let greetingQuietTimer: ReturnType<typeof setTimeout> | undefined;
  let greetingAudible = false;
  let heldCallerAudio: Buffer[] = [];
  let heldCallerAudioBytes = 0;
  let loggedHeldCallerSpeechDrop = false;

  const takeHeldCallerAudio = () => {
    const held = heldCallerAudio;
    heldCallerAudio = [];
    heldCallerAudioBytes = 0;
    return held;
  };

  const finishQuietOpening = () => {
    // A long pause can already have speech queued behind it. Keep the gate
    // armed until that speech reaches the carrier or playback resets.
    if (params.audioPacer.hasPendingAudio(isAudible)) {
      return;
    }
    // Retire the opening before replay re-enters the normal input gate. A caller
    // who has finished answering may never send another frame to wake it up.
    greetingQuietTimer = undefined;
    greetingPending = false;
    const held = takeHeldCallerAudio();
    params.onOpeningGateChange?.();
    if (!params.isOpen() || !params.isOpening?.()) {
      return;
    }
    const reason = greetingAudible ? "quiet output" : "no audible output";
    console.log(
      `[voice-call] realtime opening greeting finished (${reason}) callId=${params.callId} providerCallId=${params.providerCallId}`,
    );
    if (held.length > 0) {
      console.log(
        `[voice-call] realtime replaying caller audio held during the opening callId=${params.callId} providerCallId=${params.providerCallId} frames=${held.length}`,
      );
      params.replayCallerAudio?.(held);
    }
  };

  const isGreetingPlaying = (): boolean => {
    if (greetingQuietTimer) {
      return true;
    }
    const playing = params.harness.talk.outputAudioActive || params.audioPacer.hasPlaybackAudio(0);
    if (greetingResponseDone && !playing) {
      greetingPending = false;
    }
    return greetingPending && params.isOpening?.() === true && playing;
  };
  const cancelOutputAudioForBargeIn = (
    source: "local" | "provider" | "host",
    interruptProvider?: (audioPlaybackActive: boolean) => void,
    clearedAudioBytes = 0,
  ): void => {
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
    // The pacer reports sent audio, not model output queued ahead of the call.
    noteContinuousOutput(audible: boolean) {
      if (!greetingPending || !params.isOpening?.() || (!audible && greetingQuietTimer)) {
        return;
      }
      if (audible) {
        // Anything held before this frame overlaps the greeting, including a
        // pause in the middle of a sentence. Report only the first speech loss.
        if (heldCallerAudioBytes > 0) {
          const held = takeHeldCallerAudio();
          if (!loggedHeldCallerSpeechDrop && held.some(isAudible)) {
            loggedHeldCallerSpeechDrop = true;
            const reason = greetingAudible ? "opening resumed" : "opening started";
            console.log(
              `[voice-call] realtime dropped held caller audio (${reason}) callId=${params.callId} providerCallId=${params.providerCallId}`,
            );
          }
        }
        greetingAudible = true;
      }
      clearTimeout(greetingQuietTimer);
      greetingQuietTimer = setTimeout(
        finishQuietOpening,
        audible ? GREETING_QUIET_OUTPUT_MS : GREETING_AUDIBLE_START_TIMEOUT_MS,
      ).unref();
      // Audible frames already reset the idle clock in the playback handler.
      if (!audible) {
        params.onOpeningGateChange?.();
      }
    },
    waitsForOpeningQuiet: () => Boolean(greetingQuietTimer),
    holdCallerAudio(audio: Buffer) {
      if (!greetingQuietTimer || !audio.length) {
        return;
      }
      // An oversized carrier frame must not pin its original backing buffer.
      const frame = Buffer.from(audio.subarray(-GREETING_HELD_CALLER_AUDIO_MAX_BYTES));
      heldCallerAudio.push(frame);
      heldCallerAudioBytes += frame.length;
      let first = heldCallerAudio[0];
      while (first && heldCallerAudioBytes > GREETING_HELD_CALLER_AUDIO_MAX_BYTES) {
        const excess = heldCallerAudioBytes - GREETING_HELD_CALLER_AUDIO_MAX_BYTES;
        if (excess < first.length) {
          heldCallerAudio[0] = first.subarray(excess);
          heldCallerAudioBytes -= excess;
        } else {
          heldCallerAudio.shift();
          heldCallerAudioBytes -= first.length;
          first = heldCallerAudio[0];
        }
      }
    },
    // A playback reset includes host interruption, continuity loss and close.
    // An AMD acknowledgement before the opening has no timer to retire.
    resetQuietOpening() {
      if (greetingQuietTimer) {
        clearTimeout(greetingQuietTimer);
        greetingQuietTimer = undefined;
        greetingPending = false;
        takeHeldCallerAudio();
        params.onOpeningGateChange?.();
      }
    },
    noteCallerSpeech: () => {
      callerSpeechDetected = true;
    },
    acceptUserTranscript(isFinal: boolean) {
      const accept =
        !isGreetingPlaying() &&
        (callerSpeechDetected || !params.audioPacer.hasPlaybackAudio(ASSISTANT_ECHO_TAIL_MS));
      callerSpeechDetected = accept && !isFinal;
      return accept;
    },
  };
}
