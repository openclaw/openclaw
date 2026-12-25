import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { SchemaContract } from "../../packages/gateway-protocol/src/schema-contract.js";
import type { TalkClientCreateResult } from "../../packages/gateway-protocol/src/schema/channels.js";
import type { RealtimeVoiceAudioOutputPort } from "./audio-output-port.js";
import type { TalkTransport } from "./talk-events.js";

export type RealtimeVoiceProviderId = string;

export type RealtimeVoiceRole = "user" | "assistant";

export type RealtimeVoiceCloseReason = "completed" | "error";

export type RealtimeVoiceAudioFormat =
  | {
      encoding: "g711_ulaw";
      sampleRateHz: 8000;
      channels: 1;
    }
  | {
      encoding: "pcm16";
      sampleRateHz: 24000;
      channels: 1;
    };

export function realtimeVoiceAudioDurationMs(
  format: RealtimeVoiceAudioFormat,
  byteLength: number,
): number {
  const bytesPerSample = format.encoding === "pcm16" ? 2 : 1;
  return (byteLength * 1000) / (format.sampleRateHz * format.channels * bytesPerSample);
}

export type OpenAICompatibleRealtimeAudioFormat =
  | { type: "audio/pcm"; rate: 24000 }
  | { type: "audio/pcmu" };

export function toOpenAICompatibleRealtimeAudioFormat(
  format: RealtimeVoiceAudioFormat,
): OpenAICompatibleRealtimeAudioFormat {
  return format.encoding === "pcm16" ? { type: "audio/pcm", rate: 24000 } : { type: "audio/pcmu" };
}

export const REALTIME_VOICE_AUDIO_FORMAT_G711_ULAW_8KHZ: RealtimeVoiceAudioFormat = {
  encoding: "g711_ulaw",
  sampleRateHz: 8000,
  channels: 1,
};

export const REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ: RealtimeVoiceAudioFormat = {
  encoding: "pcm16",
  sampleRateHz: 24000,
  channels: 1,
};

export type RealtimeVoiceTool = {
  type: "function";
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
};

export type RealtimeVoiceToolCallEvent = {
  itemId: string;
  callId: string;
  name: string;
  args: unknown;
};

export type RealtimeVoiceToolResultOptions = {
  suppressResponse?: boolean;
  willContinue?: boolean;
};

export type RealtimeVoiceCloseDisposition = "abort" | "detach";

export type RealtimeVoiceCloseOptions = {
  disposition?: RealtimeVoiceCloseDisposition;
};

export type RealtimeVoiceBridgeEvent = {
  direction: "client" | "server";
  type: string;
  detail?: string;
  itemId?: string;
  responseId?: string;
  responseStatus?: RealtimeVoiceResponseOutcome["status"];
};

export type RealtimeVoiceResponseError = {
  code?: string;
  message?: string;
  type?: string;
};

type RealtimeVoiceResponseOutcomeBase = {
  responseId?: string;
};

export type RealtimeVoiceResponseOutcome =
  | (RealtimeVoiceResponseOutcomeBase & { status: "completed" })
  | (RealtimeVoiceResponseOutcomeBase & { status: "cancelled"; reason?: string })
  | (RealtimeVoiceResponseOutcomeBase & {
      status: "failed" | "incomplete";
      reason?: string;
      error?: RealtimeVoiceResponseError;
      message: string;
    });

export function normalizeRealtimeVoiceResponseOutcome(params: {
  providerLabel: string;
  response: unknown;
  responseId?: unknown;
}): RealtimeVoiceResponseOutcome {
  const response = isRecord(params.response) ? params.response : undefined;
  const details = isRecord(response?.status_details) ? response.status_details : undefined;
  const rawError = isRecord(details?.error) ? details.error : undefined;
  const code = normalizeOptionalString(rawError?.code);
  const errorMessage = normalizeOptionalString(rawError?.message);
  const errorType = normalizeOptionalString(rawError?.type);
  const error =
    code || errorMessage || errorType
      ? {
          ...(code ? { code } : {}),
          ...(errorMessage ? { message: errorMessage } : {}),
          ...(errorType ? { type: errorType } : {}),
        }
      : undefined;
  const reason = normalizeOptionalString(details?.reason);
  const responseId =
    normalizeOptionalString(response?.id) ?? normalizeOptionalString(params.responseId);
  const base = responseId ? { responseId } : {};
  switch (response?.status) {
    case "completed":
      return { ...base, status: "completed" };
    case "cancelled":
      return { ...base, status: "cancelled", ...(reason ? { reason } : {}) };
    case "failed":
    case "incomplete": {
      const status = response.status;
      const detail = [reason, errorMessage ?? code ?? errorType].filter(Boolean).join(": ");
      return {
        ...base,
        status,
        ...(reason ? { reason } : {}),
        ...(error ? { error } : {}),
        message: `${params.providerLabel} response ${status}${detail ? `: ${detail}` : ""}`,
      };
    }
    default: {
      const rawStatus = normalizeOptionalString(response?.status);
      const detail = rawStatus ? `invalid status ${rawStatus}` : "missing terminal status";
      return {
        ...base,
        status: "failed",
        reason: "invalid_response_status",
        error: { type: "invalid_response_status", message: detail },
        message: `${params.providerLabel} response failed: ${detail}`,
      };
    }
  }
}

export type RealtimeVoiceAudioClearReason = "barge-in";

export type RealtimeVoiceAudioChunkMetadata = {
  itemId: string;
  responseId?: string;
};

export type RealtimeVoicePlaybackItem = {
  itemId: string;
  audioEndMs: number;
};

export type RealtimeVoiceBridgeCallbacks = {
  onAudio: (audio: Buffer, metadata?: RealtimeVoiceAudioChunkMetadata) => void;
  getPlaybackState?: () => readonly RealtimeVoicePlaybackItem[];
  onClearAudio: (reason?: RealtimeVoiceAudioClearReason) => void;
  onMark?: (markName: string, acknowledge?: () => void) => void;
  onTranscript?: (
    role: RealtimeVoiceRole,
    text: string,
    isFinal: boolean,
    metadata?: { textMode: "snapshot" },
  ) => void;
  handleDelegationInput?: (
    text: string,
    respond: (message: string) => void,
  ) => "control" | "consult";
  onEvent?: (event: RealtimeVoiceBridgeEvent) => void;
  onResponseDone?: (outcome: RealtimeVoiceResponseOutcome) => void;
  onToolCall?: (event: RealtimeVoiceToolCallEvent) => void;
  onReady?: () => void;
  onError?: (error: Error) => void;
  onClose?: (reason: RealtimeVoiceCloseReason) => void;
};

export type RealtimeVoiceProviderConfig = Record<string, unknown>;

export type RealtimeVoiceProviderCapabilities = {
  transports: TalkTransport[];
  inputAudioFormats: RealtimeVoiceAudioFormat[];
  outputAudioFormats: RealtimeVoiceAudioFormat[];
  supportsBrowserSession?: boolean;
  supportsBargeIn?: boolean;
  handlesInputAudioBargeIn?: boolean;
  supportsToolCalls?: boolean;
  supportsActivationNameGating?: boolean;
  supportsVideoFrames?: boolean;
  supportsSessionResumption?: boolean;
};

export type RealtimeVoiceAgentConsultRunner = (params: {
  prompt: string;
  signal?: AbortSignal;
}) => Promise<{ text: string }>;

export type RealtimeVoiceGatewayControl = Omit<
  RealtimeVoiceBridgeCallbacks,
  "onAudio" | "onClearAudio" | "onMark" | "getPlaybackState"
> & {
  bindControl?: (
    control: Partial<Pick<RealtimeVoiceBridge, "submitToolResult" | "sendUserMessage">>,
  ) => void;
  /** @deprecated Stable 2026.8.1 SDK contract; remove only with a versioned SDK break. */
  bindBridge: (bridge: RealtimeVoiceBridge) => void;
};

export type RealtimeVoiceBrowserAudioContract = Extract<
  TalkClientCreateResult,
  { transport: "provider-websocket" }
>["audio"];

export type RealtimeVoiceBrowserSession = SchemaContract<
  | (Omit<
      Extract<TalkClientCreateResult, { transport: "webrtc" }>,
      "voiceSessionId" | "clientControl"
    > & { offerResponseMaxBytes?: number })
  | Omit<Extract<TalkClientCreateResult, { transport: "provider-websocket" }>, "voiceSessionId">
  | Omit<Extract<TalkClientCreateResult, { transport: "gateway-relay" }>, "voiceSessionId">
  | Omit<Extract<TalkClientCreateResult, { transport: "managed-room" }>, "voiceSessionId">
>;

export type RealtimeVoiceBridge = {
  setAudioOutputPort?(output: RealtimeVoiceAudioOutputPort): void;
  outputAudioMode?: "response" | "continuous";
  /** A continuous provider may ask playout sinks to compact digital silence beyond this lead. */
  outputAudioTargetMs?: number;
  announcesResponseStart?: boolean;
  pacesInputAudio?: boolean;
  supportsToolResultContinuation?: boolean;
  supportsToolResultSuppression?: boolean;
  handlesInputAudioBargeIn?: boolean;
  connect(): Promise<void>;
  sendAudio(audio: Buffer): void;
  setMediaTimestamp(ts: number): void;
  sendUserMessage?(
    text: string,
    options?: { toolChoice?: { type: "function"; name: string } },
  ): void;
  triggerGreeting?(
    instructions?: string,
    playback?: {
      signal: AbortSignal;
      interruptible: boolean;
      shouldReplyAfterPlayback?: () => boolean;
      hasPendingCallerSpeech?: () => boolean;
      onDispatch: (phase: "queued" | "requested") => void;
    },
  ): void;
  handleBargeIn?(options?: RealtimeVoiceBargeInOptions): void;
  submitToolResult(
    callId: string,
    result: unknown,
    options?: RealtimeVoiceToolResultOptions,
  ): void | Promise<void>;
  acknowledgeMark(markName?: string): void;
  close(options?: RealtimeVoiceCloseOptions): void | Promise<void>;
  isConnected(): boolean;
};

export type RealtimeVoiceBargeInOptions = {
  audioPlaybackActive?: boolean;
  force?: boolean;
};
