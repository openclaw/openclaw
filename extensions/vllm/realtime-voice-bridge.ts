import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import {
  REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
  type RealtimeVoiceBridge,
  type RealtimeVoiceBridgeCreateRequest,
} from "openclaw/plugin-sdk/realtime-voice";
import {
  canonicalizeBase64,
  createStreamingPcmResampler,
  mulawToPcm,
  RealtimeVoiceSessionLifecycle,
  RealtimeVoiceWebSocketTransport,
} from "openclaw/plugin-sdk/realtime-voice-provider";
import { normalizeResolvedSecretInputString } from "openclaw/plugin-sdk/secret-input-runtime";
import { isRecord, normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { WebSocket } from "openclaw/plugin-sdk/websocket-runtime";
import { VLLM_REALTIME_CONVERSATION_DEFAULTS } from "./model-profiles/realtime-conversation.generated.js";

const LABEL = "vLLM-Omni duplex";
const PCM_RATE = REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ.sampleRateHz;
const MAX_BUFFERED_AUDIO_BYTES = 1024 * 1024;

function invalid(field: string, expected: string): never {
  throw new Error(LABEL + " " + field + " must be " + expected);
}

function readObject(value: unknown, field: string): Record<string, unknown> {
  return value === undefined ? {} : isRecord(value) ? value : invalid(field, "an object");
}

function readInteger(
  value: unknown,
  field: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    return invalid(field, "an integer from " + min + " to " + max);
  }
  return value;
}

function readWireConfig(config: RealtimeVoiceBridgeCreateRequest["providerConfig"]) {
  const model = normalizeOptionalString(config.model) ?? invalid("model", "a model ID");
  const baseUrl = normalizeOptionalString(config.baseUrl);
  let url: URL;
  try {
    url = new URL(baseUrl ?? "");
  } catch {
    return invalid("baseUrl", "a full Realtime WebSocket URL");
  }
  if (!["ws:", "wss:"].includes(url.protocol) || url.username || url.password || url.hash) {
    return invalid("baseUrl", "a ws:// or wss:// URL without credentials or a fragment");
  }
  url.searchParams.set("duplex", "1");
  url.searchParams.set("autostart", "0");
  const apiKey = normalizeResolvedSecretInputString({
    value: config.apiKey,
    path: "talk.realtime.providers.*.apiKey",
  });
  const turnDetection = config.turnDetection ?? "none";
  if (turnDetection !== "none" && turnDetection !== "server-vad") {
    return invalid("turnDetection", '"none" or "server-vad"');
  }
  const audio = readObject(config.audio, "audio");
  const input = readObject(audio.input, "audio.input");
  const output = readObject(audio.output, "audio.output");
  const inputEncoding = input.encoding ?? VLLM_REALTIME_CONVERSATION_DEFAULTS.inputAudio.encoding;
  if (inputEncoding !== "pcm16" && inputEncoding !== "pcm_f32le") {
    return invalid("audio.input.encoding", '"pcm16" or "pcm_f32le"');
  }
  const outputEncoding =
    output.encoding ?? VLLM_REALTIME_CONVERSATION_DEFAULTS.outputAudio.encoding;
  if (outputEncoding !== "pcm16" && outputEncoding !== "g711_ulaw") {
    return invalid("audio.output.encoding", '"pcm16" or "g711_ulaw"');
  }
  const inputRate = readInteger(
    input.sampleRateHz,
    "audio.input.sampleRateHz",
    VLLM_REALTIME_CONVERSATION_DEFAULTS.inputAudio.sampleRateHz,
    8000,
    48000,
  );
  const outputRate = readInteger(
    output.sampleRateHz,
    "audio.output.sampleRateHz",
    outputEncoding === "g711_ulaw"
      ? 8000
      : VLLM_REALTIME_CONVERSATION_DEFAULTS.outputAudio.sampleRateHz,
    8000,
    48000,
  );
  if (outputEncoding === "g711_ulaw" && outputRate !== 8000) {
    return invalid("audio.output.sampleRateHz", "8000 for g711_ulaw");
  }
  const primeSamples = readInteger(
    input.primeSilenceSamples,
    "audio.input.primeSilenceSamples",
    0,
    0,
    inputRate,
  );
  const frameSamples = readInteger(input.frameSamples, "audio.input.frameSamples", 0, 1, inputRate);
  if (frameSamples && primeSamples % frameSamples !== 0) {
    return invalid("audio.input.primeSilenceSamples", "a multiple of audio.input.frameSamples");
  }
  return {
    url,
    apiKey,
    model,
    turnDetection,
    inputEncoding,
    outputEncoding,
    inputRate,
    outputRate,
    primeSamples,
    frameSamples,
  };
}

type WireEvent = {
  type: string;
  delta?: unknown;
  transcript?: unknown;
  item_id?: unknown;
  error?: unknown;
};

export function createVllmOmniVoiceBridge(
  request: RealtimeVoiceBridgeCreateRequest,
): RealtimeVoiceBridge {
  const wire = readWireConfig(request.providerConfig);
  if (request.autoRespondToAudio === false) {
    throw new Error("vLLM-Omni duplex Talk cannot force agent consult routing");
  }
  const lifecycle = new RealtimeVoiceSessionLifecycle(LABEL);
  const inputResampler =
    wire.inputRate === PCM_RATE ? undefined : createStreamingPcmResampler(PCM_RATE, wire.inputRate);
  let outputResampler: ReturnType<typeof createStreamingPcmResampler> | undefined;
  const inputSampleBytes = wire.inputEncoding === "pcm_f32le" ? 4 : 2;
  const inputFrame = wire.frameSamples
    ? Buffer.allocUnsafe(wire.frameSamples * inputSampleBytes)
    : undefined;
  let inputFrameBytes = 0;
  const isAudioBackpressured = () =>
    (transport.socket?.bufferedAmount ?? 0) > MAX_BUFFERED_AUDIO_BYTES;
  const emitAudio = (pcm: Buffer, itemId?: string) => {
    if (pcm.length) {
      request.onAudio(pcm, itemId ? { itemId } : undefined);
    }
  };
  const append = (audio: Buffer) => {
    if (audio.length) {
      transport.send({
        type: "input_audio_buffer.append",
        format: wire.inputEncoding,
        sample_rate_hz: wire.inputRate,
        audio: audio.toString("base64"),
      });
    }
  };
  const appendInput = (audio: Buffer) => {
    if (!inputFrame) {
      append(audio);
      return;
    }
    let offset = 0;
    while (offset < audio.length) {
      const bytes = audio.copy(inputFrame, inputFrameBytes, offset);
      offset += bytes;
      inputFrameBytes += bytes;
      if (inputFrameBytes === inputFrame.length) {
        inputFrameBytes = 0;
        if (isAudioBackpressured()) {
          request.onError?.(new Error("vLLM-Omni realtime input connection is too slow"));
          return;
        }
        append(inputFrame);
      }
    }
  };
  const sendAudio = (audio: Buffer) => {
    if (!transport.isConnected()) {
      return;
    }
    if (audio.length % 2 !== 0 || isAudioBackpressured()) {
      request.onError?.(
        new Error("vLLM-Omni realtime input is unaligned or the connection is too slow"),
      );
      return;
    }
    const pcm = inputResampler?.process(audio) ?? audio;
    if (wire.inputEncoding === "pcm16") {
      appendInput(pcm);
    } else {
      const floats = Buffer.allocUnsafe(pcm.length * 2);
      for (let i = 0; i < pcm.length; i += 2) {
        floats.writeFloatLE(pcm.readInt16LE(i) / 32768, i * 2);
      }
      appendInput(floats);
    }
  };
  const transport = new RealtimeVoiceWebSocketTransport<WireEvent>({
    providerId: "vllm-omni-duplex",
    label: LABEL,
    callbacks: request,
    lifecycle,
    resolveConnection: () => {
      const headers: Record<string, string> = {};
      if (wire.apiKey) {
        headers.Authorization = "Bearer " + wire.apiKey;
      }
      return { url: wire.url.toString(), headers };
    },
    createSocket: ({ url, headers }) => new WebSocket(url, { headers, maxPayload: 1024 * 1024 }),
    onOpen: () =>
      transport.send({
        type: "session.update",
        session: {
          model: wire.model,
          instructions: request.instructions,
          modalities: ["audio", "text"],
          input_audio_format: wire.inputEncoding,
          audio: {
            input: { sample_rate_hz: wire.inputRate },
            output: { format: { type: wire.outputEncoding, rate: wire.outputRate } },
          },
          turn_detection: wire.turnDetection === "server-vad" ? { type: "server_vad" } : null,
        },
      }),
    onEvent: (event, connection) => {
      if (event.type === "session.created" && lifecycle.ready(connection)) {
        if (wire.primeSamples) {
          appendInput(Buffer.alloc(wire.primeSamples * inputSampleBytes));
        }
        request.onReady?.();
      } else if (event.type === "response.output_audio.delta" && transport.isConnected()) {
        const base64 =
          typeof event.delta === "string" ? canonicalizeBase64(event.delta) : undefined;
        if (!base64) {
          throw new Error("vLLM-Omni returned malformed realtime audio");
        }
        const bytes = Buffer.from(base64, "base64");
        if (wire.outputEncoding === "pcm16" && bytes.length % 2 !== 0) {
          throw new Error("vLLM-Omni returned unaligned PCM16 audio");
        }
        const pcm = wire.outputEncoding === "g711_ulaw" ? mulawToPcm(bytes) : bytes;
        if (wire.outputRate !== PCM_RATE) {
          outputResampler ??= createStreamingPcmResampler(wire.outputRate, PCM_RATE);
        }
        emitAudio(
          outputResampler?.process(pcm) ?? pcm,
          typeof event.item_id === "string" ? event.item_id : undefined,
        );
      } else if (event.type === "response.output_audio.done") {
        if (outputResampler) {
          emitAudio(
            outputResampler.flush(),
            typeof event.item_id === "string" ? event.item_id : undefined,
          );
          outputResampler = undefined;
        }
      } else if (
        event.type === "response.output_audio_transcript.delta" &&
        typeof event.delta === "string"
      ) {
        request.onTranscript?.("assistant", event.delta, false);
      } else if (
        event.type === "response.output_audio_transcript.done" &&
        typeof event.transcript === "string"
      ) {
        request.onTranscript?.("assistant", event.transcript, true);
      } else if (event.type === "error") {
        throw new Error("vLLM-Omni rejected a realtime event");
      }
    },
    onReset: () => {
      inputFrameBytes = 0;
      outputResampler = undefined;
    },
    startupError: () =>
      new Error(
        "vLLM-Omni realtime session could not start; check the endpoint and its session configuration",
      ),
    fatalEventError: () => ({ code: 1011, reason: "Invalid realtime event" }),
    maxReconnectAttempts: 0,
    reconnectDelayMs: 1000,
    connectTimeoutMs: resolveTimeoutMs("plugin.vllm.realtime-connect", 10_000, request.cfg),
  });
  return {
    connect: () => transport.connect(),
    close: () => transport.close(),
    isConnected: () => transport.isConnected(),
    sendAudio,
    setMediaTimestamp: () => {},
    acknowledgeMark: () => {},
    submitToolResult: () => {
      throw new Error("vLLM-Omni duplex Talk does not support tools");
    },
  };
}
