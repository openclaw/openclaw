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

export interface VoiceCallProvider {
  readonly name: ProviderName;

  setPublicUrl?(url: string): void;

  isConversationStreamConnectEnabled?(): boolean;

  verifyWebhook(ctx: WebhookContext): WebhookVerificationResult;

  parseWebhookEvent(ctx: WebhookContext, options?: WebhookParseOptions): ProviderWebhookParseResult;

  consumeInitialTwiML?: (ctx: WebhookContext) => string | null;

  initiateCall(input: InitiateCallInput): Promise<InitiateCallResult>;

  answerCall?: (input: AnswerCallInput) => Promise<void>;

  hangupCall(input: HangupCallInput): Promise<void>;

  playTts(input: PlayTtsInput): Promise<void | { interrupted: true }>;

  /**
   * The carrier can end the call itself once playback finishes. Set when playTts
   * resolves on request acceptance, so a local timer would cut the message off.
   */
  readonly hangsUpAfterPlayback?: boolean;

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
