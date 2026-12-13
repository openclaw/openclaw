import { formatErrorMessage } from "../infra/errors.js";
import type { RealtimeTranscriptionProviderPlugin } from "../plugins/types.js";
import type { RealtimeTranscriptionSession } from "../realtime-transcription/provider-types.js";
import {
  convertMeetingTtsAudioForBridge,
  createMeetingCapture8kEncoder,
} from "./realtime-audio-format.js";
import {
  createMeetingRealtimeHarness,
  formatMeetingAgentAudioModelLog,
  normalizeMeetingTtsPromptText,
  resolveMeetingRealtimeTranscriptionProvider,
} from "./realtime-engine-support.js";
import type {
  MeetingRealtimeAudioEngineHandle,
  startMeetingRealtimeEngine,
} from "./realtime-engine.js";

export async function startMeetingAgentRealtimeEngine(
  params: Omit<
    Parameters<typeof startMeetingRealtimeEngine>[0],
    "providers" | "talkSessionId" | "talkContext" | "tools" | "handleToolCall"
  > & { providers?: RealtimeTranscriptionProviderPlugin[] },
): Promise<MeetingRealtimeAudioEngineHandle> {
  let stopped = false;
  let stopPromise: Promise<void> | undefined;
  let sttSession: RealtimeTranscriptionSession | null = null;
  let realtimeReady = false;
  let ttsQueue = Promise.resolve();
  const agentLogScope = params.logPrefix ? `${params.logPrefix} agent` : "agent";
  const resolved = await resolveMeetingRealtimeTranscriptionProvider({
    config: params.config,
    fullConfig: params.fullConfig,
    providers: params.providers,
  });
  const inputEncoder = createMeetingCapture8kEncoder(
    params.config.chrome.audioFormat,
    resolved.providerConfig.audioFormat === "pcm_8000" ? "pcm16" : "mulaw",
  );
  params.logger.info(
    formatMeetingAgentAudioModelLog({
      logScope: params.platform.logScope,
      provider: resolved.provider,
      providerConfig: resolved.providerConfig,
      audioFormat: params.config.chrome.audioFormat,
    }),
  );

  const sendInputAudio = (audio: Buffer) => {
    if (!harness.recordInputAudio(audio)) {
      return;
    }
    const encoded = inputEncoder?.process(audio) ?? audio;
    if (encoded.length > 0) {
      sttSession?.sendAudio(encoded);
    }
  };

  const stop = async (drainInput = true) => {
    if (stopped) {
      await stopPromise;
      return;
    }
    stopped = true;
    stopPromise = Promise.resolve().then(async () => {
      if (drainInput && realtimeReady) {
        try {
          const buffered = params.transport.drainInput?.();
          if (buffered?.length) {
            sendInputAudio(buffered);
          }
          const tail = inputEncoder?.drain();
          if (tail?.length) {
            sttSession?.sendAudio(tail);
          }
        } catch (error) {
          params.logger.warn(
            `${params.platform.logScope} ${agentLogScope} input drain failed: ${formatErrorMessage(error)}`,
          );
        }
      }
      harness.close();
      try {
        sttSession?.close();
      } catch (error) {
        params.logger.debug?.(
          `${params.platform.logScope} ${agentLogScope} transcription bridge close ignored: ${formatErrorMessage(error)}`,
        );
      }
      harness.finishOutputAudio("stopped");
      harness.endTurn("stopped");
      harness.emit({
        type: "session.closed",
        final: true,
        payload: { meetingSessionId: params.meetingSessionId },
      });
      try {
        await params.transport.stop();
      } finally {
        await params.transport.dispose();
      }
    });
    await stopPromise;
  };

  const stopAfterFailure = (source: string) => {
    void stop(false).catch((error: unknown) => {
      params.logger.warn(
        `${params.platform.logScope} ${agentLogScope} ${source} cleanup failed: ${formatErrorMessage(error)}`,
      );
    });
  };

  const writeOutputAudio = async (audio: Buffer) => {
    params.transport.beginOutput?.();
    harness.outputActivity.markPlaybackStarted();
    harness.recordOutputAudio(audio);
    await params.transport.writeOutput(audio);
  };

  const enqueueSpeakText = (text: string | undefined) => {
    const normalized = normalizeMeetingTtsPromptText(text);
    if (!normalized || stopped) {
      return;
    }
    ttsQueue = ttsQueue
      .then(async () => {
        if (stopped) {
          return;
        }
        harness.recordTranscript("assistant", normalized);
        const turnId = harness.ensureTurn();
        harness.emit({
          type: "output.text.done",
          turnId,
          final: true,
          payload: { meetingSessionId: params.meetingSessionId, text: normalized },
        });
        const result = await params.runtime.tts.textToSpeechTelephony({
          text: normalized,
          cfg: params.fullConfig,
        });
        if (stopped) {
          return;
        }
        if (!result.success || !result.audioBuffer || !result.sampleRate) {
          throw new Error(result.error ?? "TTS conversion failed");
        }
        await writeOutputAudio(
          convertMeetingTtsAudioForBridge(
            result.audioBuffer,
            result.sampleRate,
            params.config.chrome.audioFormat,
            result.outputFormat,
            params.platform.displayName,
          ),
        );
        if (stopped) {
          return;
        }
        harness.finishOutputAudio("completed");
        harness.endTurn();
      })
      .catch((error: unknown) => {
        if (stopped) {
          return;
        }
        // TTS and sink failures happen after a turn, and sometimes output, has started.
        // Close both spans so later input cannot inherit stale playback suppression.
        harness.finishOutputAudio("failed");
        harness.endTurn("failed");
        params.logger.warn(
          `${params.platform.logScope} ${agentLogScope} TTS failed: ${formatErrorMessage(error)}`,
        );
      });
  };

  const harness = createMeetingRealtimeHarness(params, {
    talk: {
      sessionId: `${params.platform.sessionIdPrefix}:${params.meetingSessionId}:agent`,
      mode: "stt-tts",
      transport: "gateway-relay",
      brain: "agent-consult",
      provider: resolved.provider.id,
      turnIdPrefix: `${params.platform.sessionIdPrefix}:${params.meetingSessionId}:turn`,
    },
    talkPayloads: {
      turnStarted: () => ({ meetingSessionId: params.meetingSessionId }),
      turnEnded: () => ({ meetingSessionId: params.meetingSessionId }),
      inputAudioDelta: (audio) => ({
        meetingSessionId: params.meetingSessionId,
        bytes: audio.byteLength,
      }),
      outputAudioStarted: () => ({ meetingSessionId: params.meetingSessionId }),
      outputAudioDelta: (audio) => ({
        meetingSessionId: params.meetingSessionId,
        bytes: audio.byteLength,
      }),
      outputAudioDone: () => ({ meetingSessionId: params.meetingSessionId }),
    },
    logPrefix: `${params.platform.logScope} ${agentLogScope}`,
    deliver: enqueueSpeakText,
  });

  params.transport.onFatal(() => {
    stopAfterFailure("audio transport");
  });
  // onFatal replays a pre-registration failure synchronously; abort before creating a
  // provider session that the already-completed stop() could never close.
  if (stopped) {
    throw new Error(
      `${params.platform.displayName} audio transport failed before transcription provider setup`,
    );
  }

  try {
    sttSession = resolved.provider.createSession({
      cfg: params.fullConfig,
      providerConfig: resolved.providerConfig,
      onTranscript: (text) => {
        const trimmed = text.trim();
        if (!trimmed || stopped) {
          return;
        }
        // Shipped Meet semantics keep assistant echoes in transcript history and events.
        // Echo suppression only prevents the recorded line from entering talkback.
        const turnId = harness.ensureTurn();
        harness.emit({
          type: "input.audio.committed",
          turnId,
          final: true,
          payload: { meetingSessionId: params.meetingSessionId },
        });
        harness.emit({
          type: "transcript.done",
          turnId,
          final: true,
          payload: { meetingSessionId: params.meetingSessionId, text: trimmed, role: "user" },
        });
        harness.recordTranscript("user", trimmed);
        if (harness.isLikelyAssistantEchoTranscript(trimmed)) {
          return;
        }
        harness.talkback?.enqueue(trimmed);
      },
      onError: (error, details) => {
        if (!details?.terminal) {
          // The provider session retries or recovers on its own.
          params.logger.warn(
            `${params.platform.logScope} ${agentLogScope} transcription provider error: ${formatErrorMessage(error)}`,
          );
          return;
        }
        params.logger.warn(
          `${params.platform.logScope} ${agentLogScope} transcription bridge failed: ${formatErrorMessage(error)}`,
        );
        harness.emit({
          type: "session.error",
          final: true,
          payload: { meetingSessionId: params.meetingSessionId, error: formatErrorMessage(error) },
        });
        stopAfterFailure("transcription bridge");
      },
    });

    harness.emit({
      type: "session.started",
      payload: { meetingSessionId: params.meetingSessionId, provider: resolved.provider.id },
    });
    // Drain transport input while connect() is pending so the capture pipe never backpressures;
    // chunks before session.ready are dropped instead of arriving later as a stale burst.
    params.transport.startInput((audio) => {
      if (stopped || !realtimeReady || audio.byteLength === 0) {
        return;
      }
      sendInputAudio(audio);
    });

    await sttSession.connect();
    if (!stopped) {
      // Discard browser samples buffered while the transcription provider was connecting.
      params.transport.drainInput?.();
    }
  } catch (error) {
    try {
      await stop(false);
    } catch (cleanupError) {
      params.logger.debug?.(
        `${params.platform.logScope} ${agentLogScope} failed-start cleanup ignored: ${formatErrorMessage(cleanupError)}`,
      );
    }
    throw error;
  }
  if (stopped) {
    throw new Error(
      `${params.platform.displayName} audio transport stopped during transcription provider setup`,
    );
  }
  realtimeReady = true;
  harness.emit({
    type: "session.ready",
    payload: { meetingSessionId: params.meetingSessionId },
  });

  return {
    providerId: resolved.provider.id,
    speak: enqueueSpeakText,
    getHealth: () => ({
      ...harness.getHealth({
        providerConnected: sttSession?.isConnected() ?? false,
        realtimeReady,
      }),
      ...params.transport.getHealth?.(),
      bridgeClosed: stopped,
    }),
    stop,
  };
}
