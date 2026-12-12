import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import type {
  RealtimeVoiceBridge,
  RealtimeVoiceBridgeCreateRequest,
  RealtimeVoiceCloseOptions,
} from "openclaw/plugin-sdk/realtime-voice";
import { attachAgentCallControl, createAgentCall } from "./realtime-agent-calls.js";
import {
  assertOpenAIQuicksilverPcmOutput,
  OPENAI_QUICKSILVER_RELAY_FRAME_BYTES,
} from "./realtime-quicksilver-audio-buffer.js";
import type { OpenAIQuicksilverAudioPeer } from "./realtime-quicksilver-peer.runtime.js";
import {
  releaseOpenAIQuicksilverSession,
  reserveOpenAIQuicksilverSession,
} from "./realtime-quicksilver-session-limit.js";
import { waitForOpenAIQuicksilverConnectStep } from "./realtime-quicksilver-sideband.js";

// Twenty 20 ms frames preserve short pauses even when the worker delivers several packets together.
const endOfOutputBytes = 20 * OPENAI_QUICKSILVER_RELAY_FRAME_BYTES;

function isIdlePcm(frame: Buffer): boolean {
  // Opus can decode idle RTP to sparse one-LSB samples (roughly -90 dBFS), even indefinitely.
  for (let offset = 0; offset < frame.length; offset += 2) {
    if (Math.abs(frame.readInt16LE(offset)) > 1) {
      return false;
    }
  }
  return true;
}

/** Terminates WebRTC on the Gateway for clients streaming PCM through Talk's existing relay. */
export function createAgentCallsRelay(
  request: RealtimeVoiceBridgeCreateRequest,
  options: {
    endpoint: string;
    model: string;
    voice?: string;
    resolveApiKey: () => Promise<string>;
  },
): RealtimeVoiceBridge {
  assertOpenAIQuicksilverPcmOutput(request.audioFormat);
  const runAgentConsult = request.runAgentConsult;
  if (!runAgentConsult) {
    throw new Error("Realtime agent calls require a Gateway agent consultation");
  }

  const lifetime = new AbortController();
  let peer: OpenAIQuicksilverAudioPeer | undefined;
  let silentBytes: number | undefined;
  let outputIdleTimer: NodeJS.Timeout | undefined;
  let control: ReturnType<typeof attachAgentCallControl> | undefined;
  let starting: Promise<void> | undefined;
  let answerApplied = false;
  let agentReady = false;
  let announced = false;

  function publishReadiness() {
    if (!announced && answerApplied && agentReady && !lifetime.signal.aborted) {
      announced = true;
      request.onReady?.();
    }
  }

  function stop(
    reason: "completed" | "error",
    error?: Error,
    closeOptions?: RealtimeVoiceCloseOptions,
  ) {
    if (lifetime.signal.aborted) {
      return;
    }
    lifetime.abort(error ?? new Error("Realtime agent call closed"));
    try {
      control?.close(closeOptions);
    } finally {
      peer?.close();
      clearTimeout(outputIdleTimer);
      releaseOpenAIQuicksilverSession(lifetime);
      try {
        if (error) {
          request.onError?.(error);
        }
      } finally {
        request.onClose?.(reason);
      }
    }
  }

  function finishOutput() {
    clearTimeout(outputIdleTimer);
    outputIdleTimer = undefined;
    if (silentBytes !== undefined && !lifetime.signal.aborted) {
      silentBytes = undefined;
      request.onResponseDone?.({ status: "completed" });
    }
  }

  function publishAudio(pcm: Buffer) {
    if (lifetime.signal.aborted) {
      return;
    }
    for (let offset = 0; offset < pcm.length; offset += OPENAI_QUICKSILVER_RELAY_FRAME_BYTES) {
      const frame = pcm.subarray(offset, offset + OPENAI_QUICKSILVER_RELAY_FRAME_BYTES);
      if (isIdlePcm(frame)) {
        if (silentBytes === undefined) {
          continue;
        }
        silentBytes += frame.length;
        if (silentBytes >= endOfOutputBytes) {
          finishOutput();
          continue;
        }
      } else {
        silentBytes = 0;
      }
      request.onAudio(frame);
    }
    // A peer using discontinuous transmission can stop sending RTP at the end of speech.
    if (silentBytes !== undefined) {
      if (outputIdleTimer) {
        outputIdleTimer.refresh();
      } else {
        outputIdleTimer = setTimeout(finishOutput, 1_000).unref();
      }
    }
  }

  const connect = async () => {
    reserveOpenAIQuicksilverSession(lifetime);
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(30_000)]);
    const apiKey = await waitForOpenAIQuicksilverConnectStep(options.resolveApiKey(), signal);
    signal.throwIfAborted();
    const { OpenAIQuicksilverAudioPeer } = await import("./realtime-quicksilver-peer.runtime.js");
    peer = await OpenAIQuicksilverAudioPeer.create({
      signal,
      callbacks: {
        onAudio: publishAudio,
        onError: (error) => stop("error", error),
        onRtpPacket: () => request.onEvent?.({ direction: "server", type: "output_audio.rtp" }),
      },
    });
    const offer = await waitForOpenAIQuicksilverConnectStep(peer.createOffer(), signal);
    const call = await createAgentCall({
      endpoint: options.endpoint,
      apiKey,
      model: options.model,
      voice: options.voice,
      sdp: offer,
      instructions: request.instructions,
      signal,
    });
    signal.throwIfAborted();
    const ready = createDeferred<void>();
    control = attachAgentCallControl({
      controlUrl: call.controlUrl,
      apiKey,
      runAgentConsult,
      handleDelegationInput: request.handleDelegationInput,
      onReady() {
        agentReady = true;
        ready.resolve();
        publishReadiness();
      },
      onUnavailable() {
        agentReady = false;
      },
      onError: (error) => stop("error", error),
      onClose: () => stop("completed"),
    });
    // The provider may only attach its controller once the peer starts ICE.
    // Apply the answer immediately and keep discarding microphone input until both are ready.
    await waitForOpenAIQuicksilverConnectStep(peer.applyAnswer(call.answerSdp), signal);
    answerApplied = true;
    publishReadiness();
    await waitForOpenAIQuicksilverConnectStep(ready.promise, signal);
  };

  return {
    outputAudioMode: "response",
    announcesResponseStart: false,
    pacesInputAudio: true,
    handlesInputAudioBargeIn: true,
    supportsToolResultContinuation: false,
    supportsToolResultSuppression: false,
    connect() {
      if (lifetime.signal.aborted) {
        return Promise.reject(lifetime.signal.reason);
      }
      starting ??= connect().catch((error: unknown) => {
        stop("error", error instanceof Error ? error : new Error("Realtime agent call failed"));
        throw error;
      });
      return starting;
    },
    isConnected: () => answerApplied && agentReady && !lifetime.signal.aborted,
    sendAudio(audio) {
      if (answerApplied && agentReady && !lifetime.signal.aborted) {
        peer?.sendAudio(audio);
      }
    },
    submitToolResult() {
      throw new Error("Realtime agent calls return tool results through the call controller");
    },
    setMediaTimestamp() {},
    acknowledgeMark() {},
    close: (closeOptions) => stop("completed", undefined, closeOptions),
  };
}
