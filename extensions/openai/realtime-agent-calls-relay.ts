import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import type {
  RealtimeVoiceAudioOutputPort,
  RealtimeVoiceBridge,
  RealtimeVoiceBridgeCreateRequest,
} from "openclaw/plugin-sdk/realtime-voice";
import { attachAgentCallControl, createAgentCall } from "./realtime-agent-calls.js";
import {
  assertOpenAIQuicksilverPcmOutput,
  closeOpenAIQuicksilverAudioOutput,
} from "./realtime-quicksilver-audio-buffer.js";
import type { OpenAIQuicksilverAudioPeer } from "./realtime-quicksilver-peer.runtime.js";
import {
  releaseOpenAIQuicksilverSession,
  reserveOpenAIQuicksilverSession,
} from "./realtime-quicksilver-session-limit.js";
import { waitForOpenAIQuicksilverConnectStep } from "./realtime-quicksilver-sideband.js";

/** Terminates WebRTC on the Gateway for clients streaming PCM through Talk's existing relay. */
export function createAgentCallsRelay(
  request: RealtimeVoiceBridgeCreateRequest,
  options: { endpoint: string; model: string; resolveApiKey: () => Promise<string> },
): RealtimeVoiceBridge {
  assertOpenAIQuicksilverPcmOutput(request.audioFormat);
  const runAgentConsult = request.runAgentConsult;
  if (!runAgentConsult) {
    throw new Error("Realtime agent calls require a Gateway agent consultation");
  }

  const lifetime = new AbortController();
  let peer: OpenAIQuicksilverAudioPeer | undefined;
  let output: RealtimeVoiceAudioOutputPort | undefined;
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

  function stop(reason: "completed" | "error", error?: Error) {
    if (lifetime.signal.aborted) {
      return;
    }
    lifetime.abort(error ?? new Error("Realtime agent call closed"));
    try {
      control?.close();
    } finally {
      peer?.close();
      output = closeOpenAIQuicksilverAudioOutput(output);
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

  const connect = async () => {
    reserveOpenAIQuicksilverSession(lifetime);
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(30_000)]);
    const apiKey = await waitForOpenAIQuicksilverConnectStep(options.resolveApiKey(), signal);
    signal.throwIfAborted();
    const { OpenAIQuicksilverAudioPeer } = await import("./realtime-quicksilver-peer.runtime.js");
    peer = await OpenAIQuicksilverAudioPeer.create({
      signal,
      output,
      callbacks: {
        onAudio: (pcm) => request.onAudio(pcm),
        onError: (error) => stop("error", error),
        onRtpPacket: () => request.onEvent?.({ direction: "server", type: "output_audio.rtp" }),
      },
    });
    const offer = await waitForOpenAIQuicksilverConnectStep(peer.createOffer(), signal);
    const call = await createAgentCall({
      endpoint: options.endpoint,
      apiKey,
      model: options.model,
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
    outputAudioMode: "continuous",
    pacesInputAudio: true,
    handlesInputAudioBargeIn: true,
    supportsToolResultContinuation: false,
    supportsToolResultSuppression: false,
    setAudioOutputPort(port) {
      if (starting || lifetime.signal.aborted) {
        throw new Error("Configure the realtime audio output before starting the call");
      }
      output = closeOpenAIQuicksilverAudioOutput(output);
      output = port;
    },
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
    close: () => stop("completed"),
  };
}
