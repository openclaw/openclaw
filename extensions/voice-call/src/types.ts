import type { SessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { z } from "zod";
import type { CallBrief } from "./call-brief-schema.js";
import type { CallMode, VoiceCallConfig, VoiceCallTtsConfig } from "./config.js";

const ProviderNameSchema = z.enum(["telnyx", "twilio", "plivo", "mock"]);
export type ProviderName = z.infer<typeof ProviderNameSchema>;

/** Internal call identifier (UUID) */
export type CallId = string;

const EndReasonSchema = z.enum([
  "completed",
  "hangup-user",
  "hangup-bot",
  "timeout",
  "error",
  "failed",
  "no-answer",
  "busy",
  "voicemail",
]);
export type EndReason = z.infer<typeof EndReasonSchema>;

const CallStateSchema = z.enum([
  "initiated",
  "ringing",
  "answered",
  "active",
  "speaking",
  "listening",
  ...EndReasonSchema.options,
]);
export type CallState = z.infer<typeof CallStateSchema>;

export const TerminalStates = new Set<CallState>(EndReasonSchema.options);

export type NormalizedEvent = {
  id: string;
  // Stable provider-derived key for idempotency/replay dedupe.
  dedupeKey?: string | undefined;
  callId: string;
  providerCallId?: string | undefined;
  timestamp: number;
  answeredBy?: string | undefined;
  // Optional per-turn nonce for speech events (Twilio <Gather> replay hardening).
  turnToken?: string | undefined;
  direction?: "inbound" | "outbound" | undefined;
  from?: string | undefined;
  to?: string | undefined;
} & (
  | { type: "call.initiated" }
  | { type: "call.ringing" }
  | { type: "call.answered" }
  | { type: "call.active" }
  | { type: "call.speaking"; text: string }
  | { type: "call.assistant-speech"; transcript: string }
  | {
      type: "call.speech";
      transcript: string;
      isFinal: boolean;
      confidence?: number | undefined;
    }
  | { type: "call.silence"; durationMs: number }
  | { type: "call.dtmf"; digits: string }
  | { type: "call.amd"; answeredBy: string }
  | { type: "call.ended"; reason: EndReason }
  | {
      type: "call.error";
      error: string;
      retryable?: boolean | undefined;
      /**
       * The carrier still holds the call (for example its media stream failed after answer), so
       * the manager hangs it up instead of leaving the caller on a silent line.
       */
      hangup?: boolean | undefined;
    }
);

const CallDirectionSchema = z.enum(["outbound", "inbound"]);

const TranscriptEntrySchema = z.object({
  timestamp: z.number(),
  speaker: z.enum(["bot", "user"]),
  text: z.string(),
  isFinal: z.boolean().default(true),
});

export const CallRecordSchema = z.object({
  callId: z.string(),
  providerCallId: z.string().optional(),
  provider: ProviderNameSchema,
  direction: CallDirectionSchema,
  state: CallStateSchema,
  from: z.string(),
  to: z.string(),
  sessionKey: z.string().optional(),
  /** Agent selected when the call was created; optional only for retained history. */
  agentId: z.string().optional(),
  startedAt: z.number(),
  answeredAt: z.number().optional(),
  endedAt: z.number().optional(),
  endReason: EndReasonSchema.optional(),
  transcript: z.array(TranscriptEntrySchema).default([]),
  processedEventIds: z.array(z.string()).default([]),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type CallRecord = z.infer<typeof CallRecordSchema>;

export type WebhookVerificationResult = {
  ok: boolean;
  reason?: string;
  /** Signature is valid, but request was seen before within replay window. */
  isReplay?: boolean;
  /** Stable key derived from authenticated request material. */
  verifiedRequestKey?: string;
  /** Release only this delivery's replay reservation when processing fails. */
  releaseReplay?: () => void;
};

export type WebhookParseOptions = {
  /** Stable request key from verifyWebhook. */
  verifiedRequestKey?: string;
};

export type WebhookContext = {
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
  url: string;
  method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH";
  query?: Record<string, string | string[] | undefined>;
  remoteAddress?: string;
};

export type ToolHandlerContext = {
  partialUserTranscript?: string;
  abortSignal?: AbortSignal;
};

export type ProviderWebhookParseResult = {
  events: NormalizedEvent[];
  providerResponseBody?: string;
  providerResponseHeaders?: Record<string, string>;
  statusCode?: number;
};

export type InitiateCallInput = {
  callId: CallId;
  from: string;
  to: string;
  webhookUrl: string;
  /** Inline TwiML to execute without fetching webhook TwiML. */
  inlineTwiml?: string;
  /** TwiML to serve once before normal webhook-driven call handling resumes. */
  preConnectTwiml?: string;
  /**
   * Optional `wss://` URL the carrier should open for bidirectional Media
   * Streaming on call connect. Used by carriers (e.g. Telnyx) that attach
   * streaming at dial time. Twilio learns the URL from TwiML so it ignores
   * this field.
   */
  streamUrl?: string;
  /** Per-call auth token the carrier echoes back on the WS upgrade. */
  streamAuthToken?: string;
  voicemail?: Omit<VoiceCallConfig["voicemail"], "holdOpeningMaxMs">;
};

export type InitiateCallResult = {
  providerCallId: string;
  status: "initiated" | "queued";
};

type CallControlInput = {
  callId: CallId;
  providerCallId: string;
};

export type HangupCallInput = CallControlInput & {
  reason: EndReason;
};

export type AnswerCallInput = CallControlInput & {
  /**
   * Issues the `wss://` URL the carrier should open for bidirectional Media Streaming, and the
   * per-call auth token it echoes back on the WS upgrade. Used by carriers (e.g. Telnyx) that
   * attach streaming themselves; Twilio learns the URL from TwiML so it ignores this field.
   *
   * The token is short-lived, so the carrier calls this once, right before the request that
   * carries the stream fields, never ahead of earlier steps such as the answer itself.
   * Returns `undefined` when no stream session is available.
   */
  issueStream?: () => { streamUrl: string; streamAuthToken: string } | undefined;
};

export type PlayTtsInput = CallControlInput & {
  text: string;
  voice?: string;
  /** The call's TTS config, with any number route merged over the global voice-call TTS. */
  tts?: VoiceCallTtsConfig;
  locale?: string;
  /** Keep collecting speech after playback when the provider owns the listening XML. */
  listenAfterPlayback?: boolean;
  /** Correlate speech gathered after playback with an explicit conversation turn. */
  turnToken?: string;
};

export type SendDtmfInput = CallControlInput & {
  digits: string;
};

export type StartListeningInput = CallControlInput & {
  language?: string;
  /** Optional per-turn nonce for provider callbacks (replay hardening). */
  turnToken?: string;
};

export type StopListeningInput = CallControlInput;

export type GetCallStatusInput = Pick<CallControlInput, "providerCallId">;

export type GetCallStatusResult = {
  /** Provider-specific status string (e.g. "completed", "in-progress") */
  status: string;
  /** True when the provider confirms the call has ended */
  isTerminal: boolean;
  /** True when the status could not be determined (transient error) */
  isUnknown?: boolean;
};

export type OutboundCallOptions = {
  /** Task, facts and permissions for this call only. */
  brief?: CallBrief;
  /** Message to speak when call connects */
  message?: string;
  /** Call mode (overrides config default) */
  mode?: CallMode;
  /** DTMF digits to send after the call is connected */
  dtmfSequence?: string;
  /** Session that initiated the call, used for agent context/delegated message routing */
  requesterSessionKey?: string;
  /** Agent selected for this call instead of the plugin default. */
  agentId?: string;
  /** Required sandbox of whoever placed the call; its turns' session must carry it. */
  sessionCreation?: CallSessionCreation;
};

/** Creator and required sandbox a call's agent session owes whoever placed the call. */
export type CallSessionCreation = {
  actor?: SessionEntry["createdActor"];
  sandbox: "required";
};
