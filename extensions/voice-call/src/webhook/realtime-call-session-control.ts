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

const OUTBOUND_GREETING_FALLBACK_MS = 3_000;
export const REALTIME_MEDIA_INACTIVITY_TIMEOUT_MS = 30_000;
export const REALTIME_DISCONNECT_HANGUP_GRACE_MS = 2_000;
const ASSISTANT_SPEECH_RMS_THRESHOLD = 0.035;
const ASSISTANT_ECHO_TAIL_MS = 400;
// Models without response receipts (GPT-Live) stream continuous audio, so the opening ends on played-out quiet.
const GREETING_QUIET_OUTPUT_MS = 1_500;
const GREETING_AUDIBLE_START_TIMEOUT_MS = 5_000;
// Caller audio in that quiet wait is held, then replayed once the opening ends (8 kHz mu-law).
const GREETING_HELD_CALLER_AUDIO_MAX_BYTES = 8 * GREETING_QUIET_OUTPUT_MS;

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
  enabled: boolean;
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
  let claimed = !params.enabled;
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
    onReady(session: RealtimeVoiceBridgeSession) {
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
      if (!params.enabled || !params.instructions || claimed) {
        return;
      }
      clearTimer();
      timer = setTimeout(() => {
        if (claim()) {
          session.triggerGreeting(params.instructions);
        }
      }, OUTBOUND_GREETING_FALLBACK_MS);
      timer.unref();
    },
  };
}

export function createRealtimeCallActivityController(params: {
  idleHangupMs?: number;
  /** While true (for example an answering-machine hold), speech idle is not timed. */
  isPaused?: () => boolean;
  onIdle: () => void;
  onMediaWarning: () => void;
  onMediaTimeout: () => void;
}) {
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
  const resetIdle = () => {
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
    idleTimer = setTimeout(params.onIdle, params.idleHangupMs).unref();
  };
  return {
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
    noteSpeech: resetIdle,
    start() {
      started = true;
      resetIdle();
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
  onAudibleOutput?: () => void;
  pendingMarkAcks: Map<string, () => void>;
  providerCallId: string;
  /** Finish the opening from played-out audio instead of a response receipt. */
  finishGreetingOnQuietOutput?: boolean;
}) {
  let callerSpeechDetected = false;
  let greetingPending = true;
  let greetingResponseDone = false;
  let greetingAudible = false;
  let greetingQuietTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let heldCallerAudio: Buffer[] = [];
  let heldCallerAudioBytes = 0;
  let heldCallerSpeech = false;
  let loggedHeldCallerSpeechDrop = false;
  const dropHeldCallerAudio = (reason?: string) => {
    // Held line silence is routine; the first dropped caller speech per call is worth a line.
    if (reason && heldCallerSpeech && !loggedHeldCallerSpeechDrop) {
      loggedHeldCallerSpeechDrop = true;
      console.log(
        `[voice-call] realtime dropped held caller audio (${reason}) callId=${params.callId} providerCallId=${params.providerCallId} bytes=${heldCallerAudioBytes}`,
      );
    }
    heldCallerAudio = [];
    heldCallerAudioBytes = 0;
    heldCallerSpeech = false;
  };
  const scheduleQuietGreetingFinish = (delayMs: number, reason: string) => {
    clearTimeout(greetingQuietTimer);
    greetingQuietTimer = setTimeout(() => {
      if (!greetingPending) {
        return;
      }
      greetingPending = false;
      console.log(
        `[voice-call] realtime opening greeting finished (${reason}) callId=${params.callId} providerCallId=${params.providerCallId}`,
      );
    }, delayMs);
    greetingQuietTimer.unref?.();
  };
  const isGreetingPlaying = (): boolean => {
    const playing = params.harness.talk.outputAudioActive || params.audioPacer.hasPlaybackAudio(0);
    if (greetingResponseDone && !playing) {
      greetingPending = false;
    }
    return greetingPending && params.isOpening?.() === true && playing;
  };
  const cancelOutputAudioForBargeIn = (
    source: "local" | "provider",
    interruptProvider?: (audioPlaybackActive: boolean) => void,
    clearedAudioBytes = 0,
  ): void => {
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
    const shouldClearTelephony = source === "local" || pendingTelephonyAudio;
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
      // Retire a drained opening before admitting audio for a later response.
      isGreetingPlaying();
      // Silent model frames do not count as the assistant speaking.
      if (muLaw.length > 0 && calculateMulawRms(muLaw) >= ASSISTANT_SPEECH_RMS_THRESHOLD) {
        params.onAudibleOutput?.();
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
    /** Played-out carrier audio; native-delegation openings end after audible speech goes quiet. */
    noteCarrierAudio(audible: boolean) {
      if (
        closed ||
        !params.finishGreetingOnQuietOutput ||
        !greetingPending ||
        params.isOpening?.() !== true
      ) {
        return;
      }
      if (audible) {
        // Speech held before or inside the opening overlapped it.
        dropHeldCallerAudio(greetingAudible ? "opening resumed" : "opening started");
        greetingAudible = true;
        scheduleQuietGreetingFinish(GREETING_QUIET_OUTPUT_MS, "quiet output");
      } else if (!greetingAudible && !greetingQuietTimer) {
        scheduleQuietGreetingFinish(GREETING_AUDIBLE_START_TIMEOUT_MS, "no audible output");
      }
    },
    noteCallerSpeech: () => {
      callerSpeechDetected = true;
    },
    /** Hold caller audio withheld while a quiet-output opening waits to end. */
    holdCallerAudio(audio: Buffer) {
      if (closed || !params.finishGreetingOnQuietOutput) {
        return;
      }
      heldCallerAudio.push(audio);
      heldCallerAudioBytes += audio.length;
      heldCallerSpeech ||= calculateMulawRms(audio) >= ASSISTANT_SPEECH_RMS_THRESHOLD;
      while (
        heldCallerAudioBytes > GREETING_HELD_CALLER_AUDIO_MAX_BYTES &&
        heldCallerAudio.length > 1
      ) {
        heldCallerAudioBytes -= heldCallerAudio.shift()?.length ?? 0;
      }
    },
    /** Held caller audio, in arrival order, for replay once input is admitted again. */
    takeHeldCallerAudio(): Buffer[] {
      const held = heldCallerAudio;
      if (held.length > 0) {
        console.log(
          `[voice-call] realtime replaying caller audio held during the opening callId=${params.callId} providerCallId=${params.providerCallId} bytes=${heldCallerAudioBytes}`,
        );
      }
      dropHeldCallerAudio();
      return held;
    },
    /** Idempotent; call teardown must not leave the opening timer armed. */
    close() {
      closed = true;
      clearTimeout(greetingQuietTimer);
      greetingQuietTimer = undefined;
      dropHeldCallerAudio();
    },
    acceptUserTranscript(isFinal: boolean) {
      const accept =
        !isGreetingPlaying() &&
        (callerSpeechDetected || !params.audioPacer.hasPlaybackAudio(ASSISTANT_ECHO_TAIL_MS));
      // Keep a caller who started before playback eligible until their final arrives.
      callerSpeechDetected = accept && !isFinal;
      return accept;
    },
  };
}
