import type {
  MediaUnderstandingDecision,
  MediaUnderstandingOutput,
} from "../../packages/media-understanding-common/src/types.js";
import type { TurnGrant } from "../agents/admitted-run-operator-authority.types.js";
import type { InboundEventKind } from "../channels/inbound-event/kind.js";
import type { ExternalReplyReference } from "../chat/external-reply.js";
import type { DmScope, ReplyToMode } from "../config/types.base.js";
import type { GroupToolPolicyConfig } from "../config/types.tools.js";
import type { GatewayUiCommandTarget } from "../gateway/ui-command-target.types.js";
import type { LegacyMediaContextKey, MediaFact } from "../media/media-facts.js";
import type { PluginHookChannelContext } from "../plugins/hook-channel-context.types.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import type { CommandTurnContext } from "./command-turn-context.js";
import type { CommandArgs } from "./commands-args.types.js";
import type { GroupThreadMentionFacts } from "./group-thread.types.js";
import type { HistoryEntry, HistoryStructuredContextEntry } from "./reply/history.types.js";
import type { ReplyThreadingPolicy } from "./types.js";

export type OriginatingChannelType = string & { readonly __originatingChannelBrand?: never };

export type MentionSource =
  | "explicit_bot"
  | "subteam"
  | "mention_pattern"
  | "implicit_thread"
  | "command_bypass"
  | "none";

export type InboundSourceModality = "text" | "voice" | "audio" | "image" | "video" | "document";

type StickerContextMetadata = {
  cachedDescription?: string;
  emoji?: string;
  setName?: string;
  description?: string;
  fileId?: string;
  fileUniqueId?: string;
  uniqueFileId?: string;
  isAnimated?: boolean;
  isVideo?: boolean;
} & Record<string, unknown>;

export type ChannelStructuredContextEntry = HistoryStructuredContextEntry & {
  sessionTranscriptMode?: "preserve";
  sessionTranscriptDedupeMessageIds?: string[];
  sessionTranscriptAssistantTextDedupeKeys?: string[];
};

export type SessionTranscriptContext = {
  chatWindow?: boolean;
  deliveryOnly?: boolean;
  historyLimit: number;
  historyKind?: "pending" | "recent";
  beforeTimestampMs?: number;
  minTimestampMs?: number;
  senderLabels?: { assistant: string; user: string };
};

/** @deprecated Use ChannelStructuredContextEntry. Removal: after 2026-09-08 (see sdk-untrusted-context-identifier-aliases). */
export type UntrustedStructuredContextEntry = ChannelStructuredContextEntry;

export type SupplementalContextFacts = {
  quote?: {
    id?: string;
    fullId?: string;
    body?: string;
    sender?: string;
    senderAllowed?: boolean;
    isExternal?: boolean;
    isQuote?: boolean;
    structuredContext?: ChannelStructuredContextEntry[];
  };
  forwarded?: {
    from?: string;
    fromType?: string;
    fromId?: string;
    date?: number;
    senderAllowed?: boolean;
  };
  thread?: {
    id?: string;
    starterBody?: string;
    historyBody?: string;
    label?: string;
    parentSessionKey?: string;
    modelParentSessionKey?: string;
    senderAllowed?: boolean;
  };
  channelStructuredContext?: ChannelStructuredContextEntry[];
  /** @deprecated Use channelStructuredContext. Removal: after 2026-09-08 (see sdk-untrusted-context-identifier-aliases). */
  untrustedContext?: ChannelStructuredContextEntry[];
  groupSystemPrompt?: string;
  untrustedGroupSystemPrompt?: string;
};

export type CanonicalInboundText = {
  commandText: string;
  agentText: string;
  rawText: string;
};

export type MsgContext = Partial<CanonicalInboundText> & {
  Body?: string;
  InboundEventKind?: InboundEventKind;
  BodyForAgent?: string;
  InboundHistory?: HistoryEntry[];
  SessionTranscriptContext?: SessionTranscriptContext;
  /**
   * @deprecated Use CommandBody.
   *
   * Raw message body without structural context (history, sender labels).
   * Legacy alias for CommandBody. Falls back to Body if not set.
   */
  RawBody?: string;
  CommandBody?: string;
  BodyForCommands?: string;
  CommandArgs?: CommandArgs;
  From?: string;
  To?: string;
  SessionKey?: string;
  AgentId?: string;
  GroupThread?: GroupThreadMentionFacts;
  DmScope?: DmScope;
  RuntimePolicySessionKey?: string;
  AccountId?: string;
  ParentSessionKey?: string;
  ModelParentSessionKey?: string;
  MessageSid?: string;
  MessageSidFull?: string;
  MessageSids?: string[];
  MessageSidFirst?: string;
  MessageSidLast?: string;
  AmbientTranscriptWatermarkKey?: string;
  AmbientTranscriptBody?: string;
  AmbientTranscriptMessageId?: string;
  AmbientTranscriptTimestampMs?: number;
  AmbientTranscriptPreviousMessageId?: string;
  AmbientTranscriptPreviousTimestampMs?: number;
  ReplyThreading?: ReplyThreadingPolicy;
  ReplyToMode?: ReplyToMode;
  ReplyToId?: string;
  RootMessageId?: string;
  ReplyToIdFull?: string;
  ReplyToBody?: string;
  ReplyToQuoteText?: string;
  ReplyToSender?: string;
  ReplyToStructuredContext?: ChannelStructuredContextEntry[];
  ExternalReply?: ExternalReplyReference;
  ReplyChain?: Array<{
    messageId?: string;
    threadId?: string;
    sender?: string;
    senderId?: string;
    senderUsername?: string;
    timestamp?: number;
    body?: string;
    isQuote?: boolean;
    mediaType?: string;
    mediaPath?: string;
    mediaRef?: string;
    replyToId?: string;
    forwardedFrom?: string;
    forwardedFromId?: string;
    forwardedFromUsername?: string;
    forwardedDate?: number;
  }>;
  ReplyToIsQuote?: boolean;
  ReplyToForwardedFrom?: string;
  ReplyToForwardedFromType?: string;
  ReplyToForwardedFromId?: string;
  ReplyToForwardedFromUsername?: string;
  ReplyToForwardedFromTitle?: string;
  ReplyToForwardedDate?: number;
  ForwardedFrom?: string;
  ForwardedFromType?: string;
  ForwardedFromId?: string;
  ForwardedFromUsername?: string;
  ForwardedFromTitle?: string;
  ForwardedFromSignature?: string;
  ForwardedFromChatType?: string;
  ForwardedFromMessageId?: number;
  ForwardedDate?: number;
  ThreadStarterBody?: string;
  ThreadHistoryBody?: string;
  ThreadHistoryBodyForReusedSession?: { sessionKey: string; body: string };
  IsFirstThreadTurn?: boolean;
  ThreadLabel?: string;
  /** @deprecated Use `media?.[0]?.path`. */
  MediaPath?: string;
  /** @deprecated Use `media?.[0]?.url`. */
  MediaUrl?: string;
  /** @deprecated Use `media?.[0]?.contentType` or `.kind`. */
  MediaType?: string;
  /** @deprecated Derive the directory from `media?.[0]?.path` at the consuming boundary. */
  MediaDir?: string;
  /** @deprecated Use `media?.map((entry) => entry.path)`. */
  MediaPaths?: string[];
  /** @deprecated Use `media?.map((entry) => entry.url)`. */
  MediaUrls?: string[];
  /** @deprecated Use `media?.map((entry) => entry.contentType ?? entry.kind)`. */
  MediaTypes?: string[];
  media?: MediaFact[];
  SourceModality?: InboundSourceModality;
  /** @deprecated Use each media fact's `workspaceDir`. */
  MediaWorkspaceDir?: string;
  /** @deprecated Use each media fact's `transcribed` field. */
  MediaTranscribedIndexes?: number[];
  /** @deprecated Use each media fact's `workspaceDir` or `staged` proof. */
  MediaStaged?: boolean;
  Sticker?: StickerContextMetadata;
  StickerMediaIncluded?: boolean;
  SkipStickerMediaUnderstanding?: boolean;
  OutputDir?: string;
  OutputBase?: string;
  MediaRemoteHost?: string;
  Transcript?: string;
  MediaUnderstanding?: MediaUnderstandingOutput[];
  MediaUnderstandingDecisions?: MediaUnderstandingDecision[];
  MediaUnderstandingTranscriptText?: string;
  LinkUnderstanding?: string[];
  Prompt?: string;
  MaxChars?: number;
  ChatType?: string;
  /** @deprecated Channel-configured snapshot for the original external request. Use the channel policy resolver; retained until a later stable release after an announced deprecation window and explicit maintainer approval. No removal date is set. */
  ConversationToolPolicy?: GroupToolPolicyConfig;
  ConversationLabel?: string;
  GroupSubject?: string;
  GroupChannel?: string;
  GroupSpace?: string;
  MemberRoleIds?: string[];
  GroupMembers?: string;
  GroupSystemPrompt?: string;
  SupplementalContext?: SupplementalContextFacts;
  ChannelPromptContext?: string[];
  /** @deprecated Use ChannelPromptContext. Removal: after 2026-09-08 (see sdk-untrusted-context-identifier-aliases). */
  UntrustedContext?: string[];
  ChannelStructuredContext?: ChannelStructuredContextEntry[];
  /** @deprecated Use ChannelStructuredContext. Removal: after 2026-09-08 (see sdk-untrusted-context-identifier-aliases). */
  UntrustedStructuredContext?: UntrustedStructuredContextEntry[];
  InputProvenance?: InputProvenance;
  InternalTurnSource?: "heartbeat" | "cron" | "exec" | "event" | "progress-card-refresh";
  OwnerAllowFrom?: Array<string | number>;
  SenderName?: string;
  SenderId?: string;
  SenderAliases?: string[];
  SenderTimeZone?: string | null;
  SessionCreation?: {
    skillLibrarySelections?: import("../../packages/gateway-protocol/src/schema/skill-library.js").SkillLibrarySelection[];
    via: import("../config/sessions/session-entry-provenance.js").SessionCreatedVia;
    actor?: import("../config/sessions/session-entry-provenance.js").SessionCreatedActor;
    sandbox?: "required";
  };
  SenderUsername?: string;
  SenderTag?: string;
  SenderE164?: string;
  SenderIsBot?: boolean;
  SenderIsSelf?: boolean;
  Timestamp?: number;
  LocationLat?: number;
  LocationLon?: number;
  LocationAccuracy?: number;
  LocationName?: string;
  LocationAddress?: string;
  LocationSource?: string;
  LocationIsLive?: boolean;
  LocationLivePeriodSeconds?: number;
  LocationCaption?: string;
  ProviderUpdateId?: string;
  ProviderUpdateKind?: string;
  ProviderMessageTimestamp?: number;
  ProviderEditTimestamp?: number;
  Provider?: string;
  Surface?: string;
  BotUsername?: string;
  WasMentioned?: boolean;
  /**
   * Gateway-validated agents the user addressed with `@agentId` in this turn.
   * Routing happens through the policy-gated agent-to-agent tool, never directly.
   */
  AgentMentions?: readonly { agentId: string; name?: string }[];
  /** Effective channel-owned mention policy before any plugin-binding bypass. */
  GroupRequireMention?: boolean;
  ExplicitlyMentionedBot?: boolean;
  MentionedUserIds?: string[];
  MentionedSubteamIds?: string[];
  ImplicitMentionKinds?: string[];
  MentionSource?: MentionSource;
  CommandAuthorized?: boolean;
  CommandTurn?: CommandTurnContext;
  CommandSource?: "text" | "native";
  CommandInterpretationSuppressed?: boolean;
  CommandTargetSessionKey?: string;
  CommandCancelledQueuedCount?: number;
  AcpDispatchTailAfterReset?: boolean;
  GatewayClientScopes?: string[];
  TurnGrant?: TurnGrant;
  GatewayClientCaps?: string[];
  GatewayUiCommandTarget?: GatewayUiCommandTarget;
  GatewayRunToolBindings?: Readonly<Record<string, unknown>>;
  ApprovalReviewerDeviceId?: string;
  MessageThreadId?: string | number;
  TransportThreadId?: string | number;
  NativeChannelId?: string;
  ConversationAvatar?: string;
  ChannelContext?: PluginHookChannelContext;
  ChatId?: string;
  NativeDirectUserId?: string;
  IsForum?: boolean;
  TopicName?: string;
  TopicRequiredButMissing?: boolean;
  OriginatingChannel?: OriginatingChannelType;
  OriginatingTo?: string;
  ExplicitDeliverRoute?: boolean;
  InboundAccessAuthorized?: boolean;
  ConversationRouteContextObserved?: boolean;
  ConversationRoutePeerId?: string;
  SuppressMessageReceivedHooks?: boolean;
  ThreadParentId?: string;
  HookMessages?: string[];
};

export type FinalizedMsgContext = Omit<MsgContext, "CommandAuthorized"> & {
  CommandAuthorized: boolean;
  CommandTurn?: CommandTurnContext;
};

export type RuntimeMsgContext = Omit<MsgContext, LegacyMediaContextKey> & {
  TypedInChatWindow?: true;
};

export type FinalizedRuntimeMsgContext = Omit<
  RuntimeMsgContext,
  "CommandAuthorized" | keyof CanonicalInboundText
> &
  CanonicalInboundText & {
    CommandAuthorized: boolean;
    CommandTurn: CommandTurnContext;
  };

type NonTemplateContextKey = "ConversationAvatar";

export type TemplateContext = Omit<RuntimeMsgContext, NonTemplateContextKey> & {
  BodyStripped?: string;
  SessionId?: string;
  IsNewSession?: string;
  AttachmentPath?: string;
  AttachmentUrl?: string;
  AttachmentContentType?: string;
  AttachmentDir?: string;
  AttachmentIndex?: number;
  /** @deprecated Use AttachmentPath. */
  MediaPath?: string;
  /** @deprecated Use AttachmentUrl. */
  MediaUrl?: string;
  /** @deprecated Use AttachmentContentType. */
  MediaType?: string;
  /** @deprecated Use AttachmentDir. */
  MediaDir?: string;
};

export type FinalizedTemplateContext = Omit<TemplateContext, keyof CanonicalInboundText> &
  CanonicalInboundText;

function formatTemplateScalar(value: unknown): string | undefined {
  return typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
    ? String(value)
    : undefined;
}

function formatTemplateValue(value: unknown): string {
  if (Array.isArray(value)) {
    return value
      .map(formatTemplateScalar)
      .filter((entry) => entry !== undefined)
      .join(",");
  }
  if (typeof value === "symbol" || typeof value === "function") {
    return value.toString();
  }
  return formatTemplateScalar(value) ?? "";
}

export function applyTemplate(str: string | undefined, ctx: TemplateContext) {
  if (!str) {
    return "";
  }
  return str.replace(/{{\s*(\w+)\s*}}/g, (_, key) => {
    if (key === "ConversationAvatar") {
      return "";
    }
    const value = ctx[key as keyof TemplateContext];
    return formatTemplateValue(value);
  });
}
