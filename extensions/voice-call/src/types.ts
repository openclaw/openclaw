import type { SessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { z } from "zod";
import type { CallBrief } from "./call-brief-schema.js";
import type { CallMode, VoiceCallConfig, VoiceCallTtsConfig } from "./config.js";

const ProviderNameSchema = z.enum(["telnyx", "twilio", "plivo", "mock"]);
export type ProviderName = z.infer<typeof ProviderNameSchema>;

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
  dedupeKey?: string | undefined;
  callId: string;
  providerCallId?: string | undefined;
  timestamp: number;
  answeredBy?: string | undefined;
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
  | { type: "call.error"; error: string; retryable?: boolean | undefined }
  | { type: "call.media-failed"; error: string }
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
  isReplay?: boolean;
  verifiedRequestKey?: string;
  releaseReplay?: () => void;
};

export type WebhookParseOptions = {
  verifiedRequestKey?: string;
  deferInboundCallState?: boolean;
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
  inboundBusy?: boolean;
  /** Registers inbound call state and renders the response that depends on it. */
  acceptInboundCall?: () => string;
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
  inlineTwiml?: string;
  preConnectTwiml?: string;
  streamUrl?: string;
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
  issueStream?: () => { streamUrl: string; streamAuthToken: string } | undefined;
};

export type PlayTtsInput = CallControlInput & {
  text: string;
  voice?: string;
  tts?: VoiceCallTtsConfig;
  locale?: string;
  listenAfterPlayback?: boolean;
  turnToken?: string;
};

export type SendDtmfInput = CallControlInput & {
  digits: string;
};

export type StartListeningInput = CallControlInput & {
  language?: string;
  turnToken?: string;
};

export type StopListeningInput = CallControlInput;

export type GetCallStatusInput = Pick<CallControlInput, "providerCallId">;

export type GetCallStatusResult = {
  status: string;
  isTerminal: boolean;
  isUnknown?: boolean;
};

export type OutboundCallOptions = {
  brief?: CallBrief;
  message?: string;
  mode?: CallMode;
  dtmfSequence?: string;
  requesterSessionKey?: string;
  /** The live call whose agent turn is placing this call. */
  placingCallId?: string;
  /** Trusted placing turn; only an explicit non-owner restriction carries forward. */
  senderIsOwner?: boolean;
  agentId?: string;
  sessionCreation?: CallSessionCreation;
};

export type CallSessionCreation = {
  actor?: SessionEntry["createdActor"];
  sandbox: "required";
};
