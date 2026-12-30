import crypto from "node:crypto";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import type { TelnyxConfig } from "../config.js";
import type {
  AnswerCallInput,
  EndReason,
  GetCallStatusInput,
  GetCallStatusResult,
  HangupCallInput,
  InitiateCallInput,
  InitiateCallResult,
  NormalizedEvent,
  PlayTtsInput,
  ProviderWebhookParseResult,
  StartListeningInput,
  StopListeningInput,
  WebhookContext,
  WebhookParseOptions,
  WebhookVerificationResult,
} from "../types.js";
import { verifyTelnyxWebhook } from "../webhook-security.js";
import {
  assertVoiceCallProviderSetting,
  CallNeedsHangupError,
  ProviderHttpError,
  type VoiceCallProvider,
} from "./base.js";
import { createCarrierApi } from "./shared/carrier-api.js";

interface TelnyxProviderOptions {
  ringTimeoutSec?: number;
  skipVerification?: boolean;
}

const NOISE_SUPPRESSION_START_TIMEOUT_MS = 5_000;

const NOISE_SUPPRESSION_START_FIELDS = {
  direction: "outbound",
  noise_suppression_engine: "Krisp",
  noise_suppression_engine_config: { model: "krisp-viva-tel-v2.kef" },
} as const;

const HANGUP_REASONS = new Map<string, EndReason>([
  ["normal_clearing", "completed"],
  ["normal_unspecified", "completed"],
  ["originator_cancel", "hangup-bot"],
  ["call_rejected", "busy"],
  ["user_busy", "busy"],
  ["no_answer", "no-answer"],
  ["no_user_response", "no-answer"],
  ["destination_out_of_order", "failed"],
  ["network_out_of_order", "failed"],
  ["service_unavailable", "failed"],
  ["recovery_on_timer_expire", "failed"],
  ["machine_detected", "voicemail"],
  ["fax_detected", "voicemail"],
  ["user_hangup", "hangup-user"],
  ["subscriber_absent", "hangup-user"],
]);

function normalizeTelnyxDirection(
  direction: string | undefined,
): "inbound" | "outbound" | undefined {
  if (direction === "incoming" || direction === "inbound") {
    return "inbound";
  }
  if (direction === "outgoing" || direction === "outbound") {
    return "outbound";
  }
  return undefined;
}

function normalizeBase64ForCompare(value: string): string {
  return value.replace(/[=]+$/u, "").replace(/-/gu, "+").replace(/_/gu, "/");
}

function decodeClientStateBase64(value: string): string | null {
  const buffer = Buffer.from(value, "base64");
  if (normalizeBase64ForCompare(buffer.toString("base64")) !== normalizeBase64ForCompare(value)) {
    return null;
  }
  return buffer.toString("utf8");
}

export class TelnyxProvider implements VoiceCallProvider {
  readonly name = "telnyx" as const;

  private readonly connectionId: string;
  private readonly publicKey: string | undefined;
  private readonly noiseSuppression: boolean;
  private readonly options: TelnyxProviderOptions;
  private readonly api: ReturnType<typeof createCarrierApi>;

  constructor(config: TelnyxConfig, options: TelnyxProviderOptions = {}) {
    assertVoiceCallProviderSetting(config.apiKey, "Telnyx API key is required");
    assertVoiceCallProviderSetting(config.connectionId, "Telnyx connection ID is required");

    this.connectionId = config.connectionId;
    this.publicKey = config.publicKey;
    this.noiseSuppression = config.noiseSuppression === true;
    this.options = options;
    this.api = createCarrierApi("Telnyx", "https://api.telnyx.com/v2", `Bearer ${config.apiKey}`, {
      statusContentType: "application/json",
    });
  }

  verifyWebhook(ctx: WebhookContext): WebhookVerificationResult {
    return verifyTelnyxWebhook(ctx, this.publicKey, {
      skipVerification: this.options.skipVerification,
    });
  }

  parseWebhookEvent(
    ctx: WebhookContext,
    options?: WebhookParseOptions,
  ): ProviderWebhookParseResult {
    try {
      const payload = JSON.parse(ctx.rawBody);
      const data = payload.data;

      if (!data || !data.event_type) {
        return { events: [], statusCode: 200 };
      }

      const event = this.normalizeEvent(data, options?.verifiedRequestKey);
      return {
        events: event ? [event] : [],
        statusCode: 200,
      };
    } catch {
      return { events: [], statusCode: 400 };
    }
  }

  private normalizeEvent(data: TelnyxEvent, dedupeKey?: string): NormalizedEvent | null {
    let callId = "";
    if (data.payload?.client_state) {
      callId = decodeClientStateBase64(data.payload.client_state) ?? data.payload.client_state;
    }
    if (!callId) {
      callId = data.payload?.call_control_id || "";
    }

    const baseEvent = {
      id: data.id || crypto.randomUUID(),
      dedupeKey,
      callId,
      providerCallId: data.payload?.call_control_id,
      timestamp: Date.now(),
      direction: normalizeTelnyxDirection(data.payload?.direction),
      from: data.payload?.from,
      to: data.payload?.to,
    };

    switch (data.event_type) {
      case "call.initiated":
      case "call.ringing":
      case "call.answered":
        return { ...baseEvent, type: data.event_type };

      case "call.bridged":
        return { ...baseEvent, type: "call.active" };

      case "call.speak.started":
        return {
          ...baseEvent,
          type: "call.speaking",
          text: data.payload?.text || "",
        };

      case "call.transcription": {
        const transcript =
          data.payload?.transcription_data?.transcript ?? data.payload?.transcription ?? "";
        if (!transcript.trim()) {
          return null;
        }
        return {
          ...baseEvent,
          type: "call.speech",
          transcript,
          isFinal: data.payload?.transcription_data?.is_final ?? data.payload?.is_final ?? true,
        };
      }

      case "call.hangup":
        return {
          ...baseEvent,
          type: "call.ended",
          reason: this.mapHangupCause(data.payload?.hangup_cause),
        };

      case "call.dtmf.received":
        return {
          ...baseEvent,
          type: "call.dtmf",
          digits: data.payload?.digit || "",
        };

      case "streaming.failed":
        return {
          ...baseEvent,
          type: "call.media-failed",
          error: `Telnyx media stream failed: ${data.payload?.failure_reason || "no reason given"}`,
        };

      default:
        return null;
    }
  }

  private mapHangupCause(cause?: string): EndReason {
    const reason = cause && HANGUP_REASONS.get(cause);
    if (reason) {
      return reason;
    }
    if (cause) {
      console.warn(`[telnyx] Unknown hangup cause: ${cause}`);
    }
    return "completed";
  }

  getResolvedRingTimeoutMs(): number {
    return (this.options.ringTimeoutSec ?? 30) * 1_000;
  }

  async initiateCall(input: InitiateCallInput): Promise<InitiateCallResult> {
    const body: Record<string, unknown> = {
      connection_id: this.connectionId,
      to: input.to,
      from: input.from,
      webhook_url: input.webhookUrl,
      webhook_url_method: "POST",
      client_state: Buffer.from(input.callId).toString("base64"),
      timeout_secs: this.options.ringTimeoutSec ?? 30,
      ...buildTelnyxStreamingFields(input.streamUrl, input.streamAuthToken),
    };
    const result = await this.api.request<TelnyxCallResponse>("/calls", body);

    return {
      providerCallId: result.data.call_control_id,
      status: "initiated",
    };
  }

  isDefinitiveCallPlacementFailure(error: unknown): boolean {
    return error instanceof ProviderHttpError && error.status >= 400 && error.status < 500;
  }

  async hangupCall(input: HangupCallInput): Promise<void> {
    await this.api.request(
      `/calls/${input.providerCallId}/actions/hangup`,
      { command_id: crypto.randomUUID() },
      { allowNotFound: true },
    );
  }

  async answerCall(input: AnswerCallInput): Promise<void> {
    const issueStreamingFields = () => {
      const stream = input.issueStream?.();
      return buildTelnyxStreamingFields(stream?.streamUrl, stream?.streamAuthToken);
    };
    const suppression = this.noiseSuppression && input.issueStream !== undefined;
    let answerStreamingFields: Record<string, unknown> = {};
    if (!suppression) {
      if (input.issueStream !== undefined) {
        const stream = input.issueStream();
        if (!stream?.streamUrl) {
          throw new CallNeedsHangupError(
            "Telnyx realtime stream capacity is unavailable before answer",
          );
        }
        answerStreamingFields = buildTelnyxStreamingFields(
          stream.streamUrl,
          stream.streamAuthToken,
        );
      } else {
        answerStreamingFields = issueStreamingFields();
      }
    }
    try {
      await this.api.request(`/calls/${input.providerCallId}/actions/answer`, {
        command_id: `openclaw-answer-${input.callId}`,
        ...answerStreamingFields,
      });
    } catch (err) {
      if (suppression || this.isDefinitiveCallPlacementFailure(err)) {
        throw new CallNeedsHangupError(
          `Telnyx answer failed before media started: ${formatErrorMessage(err)}`,
          { cause: err },
        );
      }
      throw err;
    }
    if (!suppression) {
      return;
    }
    const suppressionRequestedAt = Date.now();
    try {
      await this.api.request(
        `/calls/${input.providerCallId}/actions/suppression_start`,
        { command_id: `openclaw-suppression-${input.callId}`, ...NOISE_SUPPRESSION_START_FIELDS },
        { timeoutMs: NOISE_SUPPRESSION_START_TIMEOUT_MS },
      );
      console.log(
        `[telnyx] Noise suppression started for call ${input.callId} (providerCallId=${input.providerCallId})`,
      );
    } catch (err) {
      const timedOut = Date.now() - suppressionRequestedAt >= NOISE_SUPPRESSION_START_TIMEOUT_MS;
      const call = `call ${input.callId} (providerCallId=${input.providerCallId})`;
      console.warn(
        timedOut
          ? `[telnyx] Noise suppression unconfirmed for ${call}: no reply from Telnyx within ${NOISE_SUPPRESSION_START_TIMEOUT_MS / 1000}s; streaming on: ${formatErrorMessage(err)}`
          : `[telnyx] Noise suppression failed to start for ${call}; streaming without it: ${formatErrorMessage(err)}`,
      );
    }
    try {
      const streaming = issueStreamingFields();
      if (!("stream_url" in streaming)) {
        throw new Error("no realtime stream session was issued");
      }
      await this.api.request(`/calls/${input.providerCallId}/actions/streaming_start`, {
        command_id: `openclaw-streaming-${input.callId}`,
        ...streaming,
      });
    } catch (err) {
      throw new CallNeedsHangupError(
        `call answered but Telnyx streaming_start failed: ${formatErrorMessage(err)}`,
        { cause: err },
      );
    }
  }

  async playTts(input: PlayTtsInput): Promise<void> {
    await this.api.request(`/calls/${input.providerCallId}/actions/speak`, {
      command_id: crypto.randomUUID(),
      payload: input.text,
      voice: input.voice || "female",
      language: input.locale || "en-US",
    });
  }

  async startListening(input: StartListeningInput): Promise<void> {
    await this.api.request(`/calls/${input.providerCallId}/actions/transcription_start`, {
      command_id: crypto.randomUUID(),
      language: input.language || "en",
    });
  }

  async stopListening(input: StopListeningInput): Promise<void> {
    await this.api.request(
      `/calls/${input.providerCallId}/actions/transcription_stop`,
      { command_id: crypto.randomUUID() },
      { allowNotFound: true },
    );
  }

  async getCallStatus(input: GetCallStatusInput): Promise<GetCallStatusResult> {
    return this.api.getCallStatus<{ data?: { state?: string; is_alive?: boolean } }>(
      `/calls/${input.providerCallId}`,
      (data) => {
        const status = data.data?.state ?? "unknown";
        const isAlive = data.data?.is_alive;
        return isAlive === undefined
          ? { status, isTerminal: false, isUnknown: true }
          : { status, isTerminal: !isAlive };
      },
    );
  }
}

function buildTelnyxStreamingFields(
  streamUrl: string | undefined,
  streamAuthToken: string | undefined,
): Record<string, unknown> {
  if (!streamUrl) {
    return {};
  }
  return {
    stream_url: streamUrl,
    stream_track: "inbound_track",
    stream_codec: "PCMU",
    stream_bidirectional_mode: "rtp",
    stream_bidirectional_codec: "PCMU",
    stream_bidirectional_sampling_rate: 8000,
    stream_bidirectional_target_legs: "self",
    ...(streamAuthToken ? { stream_auth_token: streamAuthToken } : {}),
  };
}

interface TelnyxEvent {
  id?: string;
  event_type: string;
  payload?: {
    call_control_id?: string;
    client_state?: string;
    direction?: string;
    from?: string;
    to?: string;
    text?: string;
    transcription?: string;
    is_final?: boolean;
    confidence?: number;
    failure_reason?: string;
    transcription_data?: {
      transcript?: string;
      is_final?: boolean;
      confidence?: number;
    };
    hangup_cause?: string;
    digit?: string;
    [key: string]: unknown;
  };
}

interface TelnyxCallResponse {
  data: {
    call_control_id: string;
  };
}
