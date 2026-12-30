import { randomUUID } from "node:crypto";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  isRealtimeVoiceAudioAudible,
  REALTIME_VOICE_AUDIO_FORMAT_G711_ULAW_8KHZ,
  type RealtimeVoiceBridgeSession,
  type RealtimeVoiceSessionHarness,
} from "openclaw/plugin-sdk/realtime-voice";
import type { InternalRealtimeVoiceProviderCapabilities } from "openclaw/plugin-sdk/realtime-voice-provider";
import { WebSocket } from "openclaw/plugin-sdk/websocket-runtime";
import type { CallRecord } from "../types.js";
import { RealtimeAudioPacer } from "./realtime-audio-pacer.js";
import {
  createOutboundGreetingController,
  createRealtimeCallAudioController,
  createRealtimeCallActivityController,
  isAudible,
  REALTIME_MEDIA_INACTIVITY_TIMEOUT_MS,
  REALTIME_DISCONNECT_HANGUP_GRACE_MS,
  REALTIME_HOST_SPEECH_TIMEOUT_MS,
  type RealtimeCallIdleState,
  type RealtimeCallCheckInDelivery,
} from "./realtime-call-session-control.js";
import { createRealtimeEndCallDrain } from "./realtime-end-call.js";
import type { StreamFrameAdapter } from "./stream-frame-adapter.js";

const MAX_REALTIME_WS_BUFFERED_BYTES = 1024 * 1024;
const HOST_SPEECH_QUIET_MS = 1_500;

function trimReplaySilence(frames: Buffer[]): Buffer[] {
  const hasSound = (audio: Buffer) =>
    isRealtimeVoiceAudioAudible(audio, REALTIME_VOICE_AUDIO_FORMAT_G711_ULAW_8KHZ);
  const first = frames.findIndex(hasSound);
  return first < 0 ? [] : frames.slice(first, frames.findLastIndex(hasSound) + 1);
}

export function createRealtimeCallPlayback(params: {
  ws: WebSocket;
  callRecord: CallRecord;
  callSid: string;
  adapter: StreamFrameAdapter;
  harness: RealtimeVoiceSessionHarness;
  capabilities?: InternalRealtimeVoiceProviderCapabilities;
  initialGreetingInstructions?: string;
  hostOwnsOpening: boolean;
  holdOpeningMaxMs?: number;
  idleHangupMs?: number;
  idleState: RealtimeCallIdleState;
  getSession: () => RealtimeVoiceBridgeSession | undefined;
  isClosed: () => boolean;
  closeForInactivity: () => void;
}) {
  const { ws, callRecord, callSid, adapter, harness, initialGreetingInstructions } = params;
  const callId = callRecord.callId;
  const checkBackpressure = (phase: "before" | "after"): boolean => {
    if (ws.bufferedAmount > MAX_REALTIME_WS_BUFFERED_BYTES) {
      console.warn(
        `[voice-call] realtime outbound websocket backpressure ${phase} send callId=${callId} providerCallId=${callSid} bufferedBytes=${ws.bufferedAmount}`,
      );
      ws.close(1013, "Backpressure: send buffer exceeded");
      return false;
    }
    return true;
  };
  const sendString = (message: string): boolean => {
    if (ws.readyState !== WebSocket.OPEN || !checkBackpressure("before")) {
      return false;
    }
    ws.send(message);
    return checkBackpressure("after");
  };
  const pendingMarkAcks = new Map<string, () => void>();
  const endCallDrain = createRealtimeEndCallDrain({
    getEstimatedCarrierBufferedMs: () => audioPacer.getEstimatedCarrierBufferedMs(),
    pendingMarkAcks,
    sendMark: (name, onSent) => audioPacer.sendMark(name, onSent),
  });
  const audioPacer = new RealtimeAudioPacer({
    getOutputAudioTargetMs: () => params.getSession()?.bridge.outputAudioTargetMs,
    onPlaybackReset: () => {
      pendingMarkAcks.clear();
      audioController.resetQuietOpening();
      hostSpeech.onPlaybackReset();
      endCallDrain.onPlaybackReset();
    },
    onAudioSent: (audio) => {
      const audible = isAudible(audio);
      if (params.getSession()?.bridge.outputAudioMode === "continuous") {
        audioController.noteContinuousOutput(audible);
      }
      if (audible) {
        outboundGreeting.claim();
        hostSpeech.noteAudibleOutput();
        activity.noteSpeech();
      }
    },
    send: sendString,
    serializer: adapter,
    onBackpressure: () => {
      console.warn(
        `[voice-call] realtime paced audio backpressure callId=${callId} providerCallId=${callSid}`,
      );
      if (ws.readyState === WebSocket.OPEN) {
        ws.close(1013, "Backpressure: paced audio queue exceeded");
      }
    },
  });
  const outboundGreeting = createOutboundGreetingController({
    deferOpening: params.hostOwnsOpening,
    instructions: initialGreetingInstructions,
    call: callRecord,
    holdOpeningMaxMs: params.holdOpeningMaxMs,
    acknowledge:
      params.capabilities?.supportsPromptedSpeech === false
        ? undefined
        : (instructions) => {
            void hostSpeech.speak(instructions).catch((error: unknown) => {
              console.warn("[voice-call] AMD acknowledgement failed:", formatErrorMessage(error));
            });
          },
  });
  const hostSpeech = (() => {
    let closed = false;
    let pending:
      | {
          resolve: () => void;
          reject: (error: Error) => void;
          checkIn?: RealtimeCallCheckInDelivery;
          canRetry: boolean;
          playbackMark?: { name: string; completed: boolean };
        }
      | undefined;
    let quietTimer: ReturnType<typeof setTimeout> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const hasResponseTurns = () =>
      Boolean(pending?.checkIn) && params.getSession()?.bridge.outputAudioMode !== "continuous";
    const finish = (error?: Error) => {
      const current = pending;
      pending = undefined;
      if (current?.playbackMark) {
        pendingMarkAcks.delete(current.playbackMark.name);
      }
      clearTimeout(quietTimer);
      quietTimer = undefined;
      clearTimeout(deadline);
      if (error) {
        current?.reject(error);
      } else {
        current?.resolve();
      }
      if (current) {
        activity.noteSpeech();
      }
    };
    const finishPlayback = () => {
      if (pending?.playbackMark?.completed) {
        params.idleState.checkIn = "awaiting-answer";
      }
      finish();
    };
    const onDeadline = () => {
      const checkIn = pending?.checkIn;
      if (!checkIn || (!checkIn.audible && !audioPacer.hasPendingAudio(isAudible))) {
        finish(new Error("Realtime speech did not finish within 45 seconds"));
      } else if (audioPacer.hasPlaybackAudio(HOST_SPEECH_QUIET_MS)) {
        deadline = setTimeout(onDeadline, HOST_SPEECH_QUIET_MS).unref();
      } else {
        finishPlayback();
      }
    };
    const markPlayback = (completed: boolean) => {
      const current = pending;
      if (!current?.checkIn || current.playbackMark) {
        return;
      }
      audioPacer.sendMark(() => {
        if (pending !== current || !current.checkIn?.audible || current.playbackMark) {
          return undefined;
        }
        const name = `openclaw-host-speech-${randomUUID()}`;
        current.playbackMark = { name, completed };
        pendingMarkAcks.set(name, finishPlayback);
        clearTimeout(deadline);
        deadline = setTimeout(onDeadline, HOST_SPEECH_QUIET_MS).unref();
        return name;
      });
    };
    return {
      isActive: () => Boolean(pending),
      blocksInput: () => Boolean(pending && !pending.checkIn),
      speak(
        this: void,
        instructions: string,
        checkIn?: RealtimeCallCheckInDelivery,
      ): Promise<void> {
        if (closed) {
          return Promise.reject(new Error("Realtime bridge is closed"));
        }
        const session = params.getSession();
        const timeoutMs =
          REALTIME_HOST_SPEECH_TIMEOUT_MS - (checkIn ? Date.now() - checkIn.startedAt : 0);
        if (checkIn && pending?.checkIn === checkIn) {
          if (pending.canRetry && idleHangupMs && hasResponseTurns() && !quietTimer) {
            const current = pending;
            quietTimer = setTimeout(
              () => {
                quietTimer = undefined;
                if (
                  !session?.bridge.isConnected() ||
                  activity.isPaused() ||
                  audioPacer.hasPlaybackAudio(0)
                ) {
                  return;
                }
                current.canRetry = false;
                try {
                  session.triggerGreeting(instructions);
                } catch (error) {
                  finish(error instanceof Error ? error : new Error(String(error)));
                }
              },
              Math.min(idleHangupMs, timeoutMs / 2),
            ).unref();
          }
          return Promise.resolve();
        }
        if (checkIn && !session?.bridge.isConnected()) {
          activity.noteSpeech();
          return Promise.resolve();
        }
        if (timeoutMs <= 0) {
          return Promise.reject(new Error("Realtime speech did not finish within 45 seconds"));
        }
        if (!checkIn && typeof params.idleState.checkIn === "object") {
          params.idleState.checkIn = "awaiting-answer";
        }
        finish(new Error("Host speech replaced"));
        return new Promise<void>((resolve, reject) => {
          try {
            session?.handleBargeIn({ audioPlaybackActive: true, force: true });
            audioController.cancelOutputAudioForBargeIn("host");
            if (closed) {
              throw new Error("Realtime bridge is closed");
            }
            pending = { resolve, reject, checkIn, canRetry: Boolean(checkIn) };
            activity.noteSpeech();
            deadline = setTimeout(onDeadline, timeoutMs).unref();
            if (!session) {
              throw new Error("No active realtime bridge for call");
            }
            session.triggerGreeting(instructions);
          } catch (error) {
            const rejection = error instanceof Error ? error : new Error(String(error));
            finish(rejection);
            reject(rejection);
          }
        });
      },
      noteCallerSpeech(this: void) {
        if (pending?.checkIn) {
          finish();
        }
      },
      noteAudibleOutput() {
        if (!pending) {
          return;
        }
        if (pending.checkIn) {
          pending.checkIn.audible = true;
        }
        if (quietTimer) {
          clearTimeout(quietTimer);
          quietTimer = undefined;
        }
        if (!hasResponseTurns()) {
          const current = pending;
          if (current.playbackMark) {
            pendingMarkAcks.delete(current.playbackMark.name);
            current.playbackMark = undefined;
            clearTimeout(deadline);
          }
          quietTimer = setTimeout(() => {
            if (pending !== current) {
              return;
            }
            if (current.checkIn) {
              markPlayback(false);
            } else {
              finish();
            }
          }, HOST_SPEECH_QUIET_MS).unref();
        }
      },
      onPlaybackReset() {
        if (pending?.checkIn) {
          finish();
        }
      },
      onResponseDone(completed: boolean) {
        if (pending && hasResponseTurns()) {
          pending.canRetry = false;
          clearTimeout(quietTimer);
          markPlayback(completed);
        }
      },
      close() {
        closed = true;
        finish(new Error("Realtime bridge closed during host speech"));
      },
    };
  })();
  const audioController = createRealtimeCallAudioController({
    audioPacer,
    callId,
    harness,
    isOpen: () => !params.isClosed() && ws.readyState === WebSocket.OPEN,
    // A pending end-call drain fences new model audio behind the terminal mark.
    isBlocked: () =>
      endCallDrain.isOutputFenced() || (outboundGreeting.isBlocked() && !hostSpeech.isActive()),
    isOpening: () => Boolean(initialGreetingInstructions) && !outboundGreeting.isBlocked(),
    // A short idle deadline must not hang up or replace an answer waiting
    // for the greeting to finish. Restart the clock when the gate opens.
    onOpeningGateChange: (): void => activity.noteSpeech(),
    replayCallerAudio: (held) => {
      const session = params.getSession();
      if (!session) {
        return;
      }
      // A paced bridge never catches up, so replayed silence would delay the whole call.
      const frames = session.bridge.pacesInputAudio ? trimReplaySilence(held) : held;
      // Timer delivery runs outside the websocket's input error handler.
      try {
        for (const frame of frames) {
          session.sendAudio(frame);
        }
        if (session.bridge.pacesInputAudio && frames.length > 0) {
          activity.notePacedReplay(frames);
        }
      } catch (error) {
        console.error(
          "[voice-call] Failed to deliver held caller audio:",
          formatErrorMessage(error),
        );
        if (ws.readyState === WebSocket.OPEN) {
          ws.close(1011, "Caller audio delivery failed");
        }
      }
    },
    pendingMarkAcks,
    providerCallId: callSid,
  });
  const idleHangupMs =
    params.idleHangupMs ?? (callRecord.direction === "outbound" ? 30_000 : undefined);
  const activity = createRealtimeCallActivityController({
    idleHangupMs,
    isPaused: (): boolean =>
      outboundGreeting.isBlocked() ||
      hostSpeech.isActive() ||
      audioController.waitsForOpeningQuiet(),
    checkIn: {
      state: params.idleState,
      canSpeak: () =>
        params.capabilities?.supportsPromptedSpeech !== false &&
        typeof params.getSession()?.bridge.triggerGreeting === "function",
      speak: hostSpeech.speak,
    },
    onCallerSpeech: hostSpeech.noteCallerSpeech,
    onIdle: () => {
      console.warn(
        `[voice-call] Realtime speech idle timeout callId=${callId} providerCallId=${callSid} timeoutMs=${idleHangupMs}`,
      );
      params.closeForInactivity();
      if (ws.readyState === WebSocket.OPEN) {
        ws.close(1000, "Speech inactivity");
      }
    },
    onMediaWarning: () => {
      console.warn(
        `[voice-call] Realtime media inactive callId=${callId} providerCallId=${callSid} timeoutMs=${REALTIME_MEDIA_INACTIVITY_TIMEOUT_MS} graceMs=${REALTIME_DISCONNECT_HANGUP_GRACE_MS}`,
      );
    },
    onMediaTimeout: () => {
      params.closeForInactivity();
      if (ws.readyState === WebSocket.OPEN) {
        ws.close(1000, "Media inactivity");
      }
    },
  });
  return {
    audioPacer,
    endCallDrain,
    pendingMarkAcks,
    outboundGreeting,
    audioController,
    activity,
    hostSpeech,
  };
}
