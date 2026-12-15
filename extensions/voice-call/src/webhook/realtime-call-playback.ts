import { randomUUID } from "node:crypto";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  calculateMulawRms,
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
  REALTIME_MEDIA_INACTIVITY_TIMEOUT_MS,
  REALTIME_DISCONNECT_HANGUP_GRACE_MS,
  REALTIME_HOST_SPEECH_TIMEOUT_MS,
  type RealtimeCallIdleState,
  type RealtimeCallCheckInDelivery,
} from "./realtime-call-session-control.js";
import type { StreamFrameAdapter } from "./stream-frame-adapter.js";

const MAX_REALTIME_WS_BUFFERED_BYTES = 1024 * 1024;
const HOST_SPEECH_QUIET_MS = 1_500;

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
  const audioPacer = new RealtimeAudioPacer({
    onPlaybackReset: () => {
      pendingMarkAcks.clear();
      hostSpeech.onPlaybackReset();
    },
    onAudioSent: (audio) => {
      if (calculateMulawRms(audio) >= 0.035) {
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
    enabled: params.hostOwnsOpening,
    instructions: initialGreetingInstructions,
    call: callRecord,
    holdOpeningMaxMs: params.holdOpeningMaxMs,
    acknowledge: (instructions) => {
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
          playbackMark?: { name: string; completed: boolean };
        }
      | undefined;
    let quietTimer: ReturnType<typeof setTimeout> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const waitsForResponse = () => {
      const bridge = params.getSession()?.bridge;
      return (
        Boolean(pending?.checkIn) &&
        bridge?.outputAudioMode !== "continuous" &&
        bridge?.announcesResponseStart !== false
      );
    };
    const finish = (error?: Error) => {
      const current = pending;
      pending = undefined;
      if (current?.playbackMark) {
        pendingMarkAcks.delete(current.playbackMark.name);
      }
      clearTimeout(quietTimer);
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
      if (!pending?.checkIn?.audible) {
        finish(new Error("Realtime speech did not finish within 45 seconds"));
      } else if (audioPacer.hasPlaybackAudio(HOST_SPEECH_QUIET_MS)) {
        deadline = setTimeout(onDeadline, HOST_SPEECH_QUIET_MS).unref();
      } else {
        finishPlayback();
      }
    };
    const armPlaybackFallback = () => {
      if (pending?.playbackMark && pending.checkIn?.audible) {
        clearTimeout(deadline);
        deadline = setTimeout(onDeadline, HOST_SPEECH_QUIET_MS).unref();
      }
    };
    const markPlayback = (completed: boolean) => {
      const current = pending;
      if (
        !current?.checkIn ||
        current.playbackMark ||
        (!current.checkIn.audible && !audioPacer.hasPendingAudio())
      ) {
        return;
      }
      const markName = `openclaw-host-speech-${randomUUID()}`;
      current.playbackMark = { name: markName, completed };
      pendingMarkAcks.set(markName, () => {
        if (pending !== current || current.playbackMark?.name !== markName) {
          return;
        }
        if (!current.checkIn?.audible) {
          current.playbackMark = undefined;
          return;
        }
        finishPlayback();
      });
      audioPacer.sendMark(markName);
      armPlaybackFallback();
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
        const timeoutMs =
          REALTIME_HOST_SPEECH_TIMEOUT_MS - (checkIn ? Date.now() - checkIn.startedAt : 0);
        if (timeoutMs <= 0) {
          return Promise.reject(new Error("Realtime speech did not finish within 45 seconds"));
        }
        if (!checkIn && typeof params.idleState.checkIn === "object") {
          params.idleState.checkIn = "awaiting-answer";
        }
        finish(new Error("Host speech replaced"));
        return new Promise<void>((resolve, reject) => {
          try {
            params.getSession()?.handleBargeIn({ audioPlaybackActive: true, force: true });
            audioController.cancelOutputAudioForBargeIn("host");
            if (closed) {
              throw new Error("Realtime bridge is closed");
            }
            pending = { resolve, reject, checkIn };
            activity.noteSpeech();
            deadline = setTimeout(onDeadline, timeoutMs).unref();
            const session = params.getSession();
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
        if (pending.checkIn && !pending.checkIn.audible) {
          pending.checkIn.audible = true;
          armPlaybackFallback();
        }
        if (!waitsForResponse()) {
          const current = pending;
          if (current.playbackMark) {
            pendingMarkAcks.delete(current.playbackMark.name);
            current.playbackMark = undefined;
            clearTimeout(deadline);
          }
          clearTimeout(quietTimer);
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
      onResponseStart() {
        if (pending?.playbackMark && !pending.checkIn?.audible) {
          pendingMarkAcks.delete(pending.playbackMark.name);
          pending.playbackMark = undefined;
        }
      },
      onResponseDone(completed: boolean) {
        if (waitsForResponse()) {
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
    isBlocked: () => outboundGreeting.isBlocked() && !hostSpeech.isActive(),
    isOpening: () => Boolean(initialGreetingInstructions) && !outboundGreeting.isBlocked(),
    onAudibleOutput: outboundGreeting.claim,
    pendingMarkAcks,
    providerCallId: callSid,
  });
  const idleHangupMs =
    params.idleHangupMs ?? (callRecord.direction === "outbound" ? 30_000 : undefined);
  const activity = createRealtimeCallActivityController({
    idleHangupMs,
    isPaused: () => outboundGreeting.isBlocked() || hostSpeech.isActive(),
    checkIn:
      params.capabilities?.supportsPromptedSpeech === false
        ? undefined
        : { state: params.idleState, speak: hostSpeech.speak },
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
    pendingMarkAcks,
    outboundGreeting,
    audioController,
    activity,
    hostSpeech,
  };
}
