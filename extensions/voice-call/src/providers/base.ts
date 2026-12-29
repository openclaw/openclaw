import type {
  AnswerCallInput,
  GetCallStatusInput,
  GetCallStatusResult,
  HangupCallInput,
  InitiateCallInput,
  InitiateCallResult,
  PlayTtsInput,
  ProviderName,
  SendDtmfInput,
  WebhookParseOptions,
  ProviderWebhookParseResult,
  StartListeningInput,
  StopListeningInput,
  WebhookContext,
  WebhookVerificationResult,
} from "../types.js";

export class CallNeedsHangupError extends Error {}

export const VOICE_CALL_PROVIDER_API_TIMEOUT_MS = 30_000;

export class ProviderHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ProviderHttpError";
    this.status = status;
  }
}

export interface VoiceCallProvider {
  readonly name: ProviderName;

  setPublicUrl?(url: string): void;

  isConversationStreamConnectEnabled?(): boolean;

  /** The ring deadline actually sent to the carrier, after provider-specific resolution. */
  getResolvedRingTimeoutMs?(): number;

  verifyWebhook(ctx: WebhookContext): WebhookVerificationResult;

  parseWebhookEvent(ctx: WebhookContext, options?: WebhookParseOptions): ProviderWebhookParseResult;

  consumeInitialTwiML?: (ctx: WebhookContext) => string | null;

  initiateCall(input: InitiateCallInput): Promise<InitiateCallResult>;

  isDefinitiveCallPlacementFailure?(error: unknown): boolean;

  answerCall?: (input: AnswerCallInput) => Promise<void>;

  hangupCall(input: HangupCallInput): Promise<void>;

  playTts(input: PlayTtsInput): Promise<void | { interrupted: true }>;

  playMessageAndHangup?(input: PlayTtsInput): Promise<void>;

  sendDtmf?: (input: SendDtmfInput) => Promise<void>;

  startListening(input: StartListeningInput): Promise<void>;

  stopListening(input: StopListeningInput): Promise<void>;

  getCallStatus(input: GetCallStatusInput): Promise<GetCallStatusResult>;
}

export function assertVoiceCallProviderSetting(value: unknown, message: string): asserts value {
  if (!value) {
    throw new Error(message);
  }
}
