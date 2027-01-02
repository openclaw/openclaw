import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ChannelApprovalKind } from "../../infra/approval-types.js";
import type { OutboundDeliveryResult } from "../../infra/outbound/deliver-types.js";
import type { DeliveryPlacementEvidence } from "../../infra/outbound/delivery-placement-evidence.types.js";
import type { OutboundDeliveryFormattingOptions } from "../../infra/outbound/formatting.js";
import type { OutboundIdentity } from "../../infra/outbound/identity-types.js";
import type { MessagePresentation, ReplyPayloadDeliveryPin } from "../../interactive/payload.js";
import type {
  ChannelMessageSendMediaContext,
  DurableFinalDeliveryRequirementMap,
} from "../message/types.js";
import type {
  ChannelOutboundTargetMode,
  ChannelPollContext,
  ChannelPollResult,
} from "./types.core.js";

export type ChannelOutboundContext = Omit<
  ChannelMessageSendMediaContext,
  "mediaUrl" | "onDeliveryResult"
> & {
  mediaUrl?: string;
  formatting?: OutboundDeliveryFormattingOptions;
  identity?: OutboundIdentity;
  /** @internal Report each completed platform sub-send before starting another fallible step. */
  onDeliveryResult?: (result: OutboundDeliveryResult) => Promise<void> | void;
};

export type ChannelOutboundPayloadContext = ChannelOutboundContext & {
  payload: ReplyPayload;
};

export type ChannelPresentationCapabilities = {
  supported?: boolean;
  buttons?: boolean;
  selects?: boolean;
  context?: boolean;
  divider?: boolean;
  charts?: boolean;
  tables?: boolean;
  titleLinks?: boolean;
  limits?: {
    actions?: {
      maxActions?: number;
      maxActionsPerRow?: number;
      maxRows?: number;
      maxLabelLength?: number;
      maxValueBytes?: number;
      supportsStyles?: boolean;
      supportsDisabled?: boolean;
      supportsLayoutHints?: boolean;
    };
    selects?: {
      maxOptions?: number;
      maxLabelLength?: number;
      maxValueBytes?: number;
    };
    text?: {
      maxLength?: number;
      encoding?: "characters" | "utf8-bytes" | "utf16-units";
      markdownDialect?: "plain" | "markdown" | "html" | "slack-mrkdwn" | "discord-markdown";
      supportsEdit?: boolean;
    };
  };
};

export type ChannelDeliveryCapabilities = {
  pin?: boolean;
  durableFinal?: DurableFinalDeliveryRequirementMap;
};

export type ChannelOutboundPayloadHint =
  | {
      kind: "approval-pending";
      approvalKind: ChannelApprovalKind;
      nativeRouteActive?: boolean;
    }
  | { kind: "approval-resolved"; approvalKind: ChannelApprovalKind };

export type ChannelOutboundTargetRef = {
  channel: string;
  to: string;
  accountId?: string | null;
  threadId?: string | number | null;
};

type ChannelOutboundFormattedContext = ChannelOutboundContext & {
  abortSignal?: AbortSignal;
};

type ChannelOutboundChunkContext = Pick<ChannelOutboundContext, "formatting">;

type ChannelOutboundNormalizePayloadParams = {
  payload: ReplyPayload;
  cfg: OpenClawConfig;
  accountId?: string | null;
};

type ChannelOutboundNormalizePayloadBatchParams = Omit<
  ChannelOutboundNormalizePayloadParams,
  "payload"
> & {
  payloads: readonly { index: number; payload: ReplyPayload }[];
};

export type ChannelOutboundAdapter = {
  deliveryMode: "direct" | "gateway" | "hybrid";
  chunker?: ((text: string, limit: number, ctx?: ChannelOutboundChunkContext) => string[]) | null;
  chunkerMode?: "text" | "markdown";
  chunkedTextFormatting?: OutboundDeliveryFormattingOptions;
  extractMarkdownImages?: boolean;
  preserveMarkdownDetails?: (params: { cfg: OpenClawConfig; accountId?: string | null }) => boolean;
  textChunkLimit?: number;
  prepareConversationTurnMessageId?: (
    params: Pick<ChannelOutboundContext, "cfg" | "to" | "text" | "accountId" | "threadId">,
  ) => string;
  sanitizeText?: (params: {
    text: string;
    payload: ReplyPayload;
    cfg?: OpenClawConfig;
    accountId?: string;
  }) => string;
  pollMaxOptions?: number;
  supportsPollDurationSeconds?: boolean;
  supportsAnonymousPolls?: boolean;
  normalizePayload?: (params: ChannelOutboundNormalizePayloadParams) => ReplyPayload | null;
  normalizePayloadBatch?: (
    params: ChannelOutboundNormalizePayloadBatchParams,
  ) => ReadonlyArray<ReplyPayload | null>;
  sendTextOnlyErrorPayloads?: boolean;
  sendPayloadGroupsMedia?: boolean;
  shouldSkipPlainTextSanitization?: (params: { payload: ReplyPayload }) => boolean;
  resolveEffectiveTextChunkLimit?: (params: {
    cfg: OpenClawConfig;
    accountId?: string | null;
    fallbackLimit?: number;
    formatting?: OutboundDeliveryFormattingOptions;
  }) => number | undefined;
  shouldSuppressLocalPayloadPrompt?: (
    params: ChannelOutboundNormalizePayloadParams & { hint?: ChannelOutboundPayloadHint },
  ) => boolean;
  shouldSuppressLocalPayloadPromptAsync?: (
    params: ChannelOutboundNormalizePayloadParams & { hint?: ChannelOutboundPayloadHint },
  ) => Promise<boolean>;
  beforeDeliverPayload?: (params: {
    cfg: OpenClawConfig;
    target: ChannelOutboundTargetRef;
    payload: ReplyPayload;
    hint?: ChannelOutboundPayloadHint;
  }) => Promise<void> | void;
  afterDeliverPayload?: (params: {
    cfg: OpenClawConfig;
    target: ChannelOutboundTargetRef;
    payload: ReplyPayload;
    results: readonly OutboundDeliveryResult[];
  }) => Promise<void> | void;
  adoptTargetFromDelivery?: (params: {
    cfg: OpenClawConfig;
    target: ChannelOutboundTargetRef;
    result: OutboundDeliveryResult;
  }) => { threadId: string | number } | null | undefined;
  presentationCapabilities?: ChannelPresentationCapabilities;
  resolvePresentationCapabilities?: (
    params: Pick<ChannelOutboundContext, "cfg" | "accountId" | "formatting">,
  ) => ChannelPresentationCapabilities;
  deliveryCapabilities?: ChannelDeliveryCapabilities;
  deliveryPlacement?: {
    captureTransportContext?: (result: {
      meta?: Record<string, unknown>;
    }) => Readonly<Record<string, string | number | undefined>> | undefined;
    resolveDeliveryPlacement: (params: {
      intended: {
        channel: string;
        to: string;
        accountId?: string | null;
        threadId?: string | number | null;
      };
      reported: DeliveryPlacementEvidence;
      contexts: readonly Readonly<Record<string, string | number | undefined>>[];
    }) => { canonicalTo?: string } | undefined;
  };
  renderPresentation?: (params: {
    payload: ReplyPayload;
    presentation: MessagePresentation;
    sourcePresentation?: MessagePresentation;
    ctx: ChannelOutboundPayloadContext;
  }) => Promise<ReplyPayload | null> | ReplyPayload | null;
  pinDeliveredMessage?: (params: {
    cfg: OpenClawConfig;
    target: ChannelOutboundTargetRef;
    messageId: string;
    pin: ReplyPayloadDeliveryPin;
    gatewayClientScopes?: readonly string[];
    /** @internal Revalidate the delivery owner after preparation and before each provider request. */
    assertDirectAdapterHandoff?: () => void;
  }) => Promise<void> | void;
  /**
   * @deprecated Use shouldTreatDeliveredTextAsVisible instead.
   */
  shouldTreatRoutedTextAsVisible?: NonNullable<
    ChannelOutboundAdapter["shouldTreatDeliveredTextAsVisible"]
  >;
  shouldTreatDeliveredTextAsVisible?: (params: {
    kind: "tool" | "block" | "final";
    text?: string;
  }) => boolean;
  preferFinalAssistantVisibleText?: boolean;
  /**
   * @deprecated Core compares routes through `messaging.resolveInboundConversation`.
   */
  targetsMatchForReplySuppression?: (params: {
    originTarget: string;
    targetKey: string;
    targetThreadId?: string;
  }) => boolean;
  resolveTarget?: (params: {
    cfg?: OpenClawConfig;
    to?: string;
    allowFrom?: string[];
    accountId?: string | null;
    mode?: ChannelOutboundTargetMode;
  }) => { ok: true; to: string } | { ok: false; error: Error };
  sendPayload?: (ctx: ChannelOutboundPayloadContext) => Promise<OutboundDeliveryResult>;
  sendFormattedText?: (ctx: ChannelOutboundFormattedContext) => Promise<OutboundDeliveryResult[]>;
  sendFormattedMedia?: (
    ctx: ChannelOutboundFormattedContext & { mediaUrl: string },
  ) => Promise<OutboundDeliveryResult>;
  sendText?: (ctx: ChannelOutboundContext) => Promise<OutboundDeliveryResult>;
  sendMedia?: (ctx: ChannelOutboundContext) => Promise<OutboundDeliveryResult>;
  sendPoll?: (ctx: ChannelPollContext) => Promise<ChannelPollResult>;
};
