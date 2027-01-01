import type { TSchema } from "typebox";
import type { AgentTool, AgentToolResult } from "../../../packages/agent-core/src/types.js";
import type {
  GatewayClientMode,
  GatewayClientName,
} from "../../../packages/gateway-protocol/src/client-info.js";
import type { SchemaContract } from "../../../packages/gateway-protocol/src/schema-contract.js";
import type { ChannelsStatusResult } from "../../../packages/gateway-protocol/src/schema/channels.js";
import type { ReplyDeliveryContext, ReplyPayload } from "../../auto-reply/reply-payload.js";
import type { MsgContext } from "../../auto-reply/templating.js";
import type { MarkdownTableMode, ReplyToMode } from "../../config/types.base.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type {
  ConversationRef,
  SessionBindingInspection,
} from "../../infra/outbound/session-binding.types.js";
import type { MessagePresentation } from "../../interactive/payload.js";
import type { OutboundMediaAccess } from "../../media/load-options.js";
import type { ChatType } from "../chat-type.js";
import type { InboundEventKind } from "../inbound-event/kind.js";
import type { IdentifierAuthentication } from "../message-access/identifier-authentication.js";
import type {
  ChannelMessageSendPollContext,
  MessageReceipt,
  MessageReceiptSourceResult,
  OutboundReplyFacts,
} from "../message/types.js";
import type { ChannelProgressDraftCompositorSnapshot } from "../progress-draft-compositor.types.js";
import type { ChannelId } from "./channel-id.types.js";
import type { ConversationReadInvocationOrigin } from "./conversation-read-origin.js";
import type { ChannelMessageActionName, ChannelThreadActions } from "./message-action-names.js";
import type { ChannelMessageCapability } from "./message-capabilities.js";

export type { ChannelId } from "./channel-id.types.js";
export type { ChannelMeta } from "./channel-meta.types.js";
export type { ChannelLegacyStateMigrationPlan } from "./legacy-state-migration.types.js";
export type { ChannelSetupInput } from "./setup-input.js";

export type ChannelOutboundTargetMode = "explicit" | "implicit" | "heartbeat";

export type ChannelAgentTool = AgentTool;

export type ChannelAgentToolFactory = (params: { cfg?: OpenClawConfig }) => ChannelAgentTool[];

export type ChannelMessageActionDiscoveryContext = {
  cfg: OpenClawConfig;
  chatType?: ChatType | null;
  currentChannelId?: string | null;
  currentChannelProvider?: string | null;
  currentThreadTs?: string | null;
  currentMessageId?: string | number | null;
  accountId?: string | null;
  sessionKey?: string | null;
  sessionId?: string | null;
  agentId?: string | null;
  requesterSenderId?: string | null;
  senderIsOwner?: boolean;
};

export type ChannelMessageToolSchemaContribution = {
  properties: Record<string, TSchema>;
  actions?: readonly ChannelMessageActionName[] | null;
  visibility?: "current-channel" | "all-configured";
};

export type ChannelMessageToolDiscovery = {
  actions?: readonly ChannelMessageActionName[] | null;
  capabilities?: readonly ChannelMessageCapability[] | null;
  schema?: ChannelMessageToolSchemaContribution | ChannelMessageToolSchemaContribution[] | null;
  mediaSourceParams?:
    | readonly string[]
    | Partial<Record<ChannelMessageActionName, readonly string[]>>
    | null;
};

export type ChannelStatusIssue = SchemaContract<
  Omit<NonNullable<ChannelsStatusResult["statusIssues"]>[number], "channel">
> & {
  channel: ChannelId;
};

export type ChannelAccountState =
  | "linked"
  | "not linked"
  | "configured"
  | "not configured"
  | "enabled"
  | "disabled";

export type ChannelHeartbeatDeps = {
  webAuthExists?: () => Promise<boolean>;
  hasActiveWebListener?: (accountId?: string) => boolean;
};

export type ChannelAccountSnapshot = SchemaContract<
  Omit<
    ChannelsStatusResult["channelAccounts"][string][number],
    "healthState" | "credentialSource" | "audienceType" | "audience" | "webhookPath" | "webhookUrl"
  >
> & {
  statusState?: string;
  restartPending?: boolean;
  lastDisconnect?:
    | string
    | {
        at: number;
        status?: number;
        error?: string;
        loggedOut?: boolean;
      }
    | null;
  lastMessageAt?: number | null;
  lastEventAt?: number | null;
  lastDirectDispatchAt?: number | null;
  stateReason?: string;
  healthState?: string;
  lifecycle?: "starting" | "ready" | "recovering" | "blocked" | "stopped";
  ingressUnavailable?: true;
  terminalDisconnect?: boolean;
  userTokenSource?: string;
  signingSecretSource?: string;
  tokenStatus?: string;
  botTokenStatus?: string;
  appTokenStatus?: string;
  signingSecretStatus?: string;
  userTokenStatus?: string;
  apiCredentialStatus?: "available" | "configured_unavailable" | "missing";
  identity?: string;
  credentialSource?: string;
  secretSource?: string;
  audienceType?: string;
  audience?: string;
  webhookPath?: string;
  webhookUrl?: string;
  bot?: unknown;
  publicKey?: string | null;
  profile?: unknown;
  channelAccessToken?: string;
  channelSecret?: string;
};

export type ChannelLogSink = {
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error: (msg: string) => void;
  debug?: (msg: string) => void;
};

export type ChannelGroupContext = {
  cfg: OpenClawConfig;
  groupId?: string | null;
  /** Conversation the thread in `groupId` belongs to, when the channel reported one. */
  groupParentId?: string | null;
  groupChannel?: string | null;
  groupSpace?: string | null;
  accountId?: string | null;
  senderPolicyMode?: "always" | "never";
  senderId?: string | null;
  senderAliases?: readonly string[];
  senderName?: string | null;
  senderUsername?: string | null;
  senderE164?: string | null;
};

export type ChannelDirectToolPolicyContext = Omit<
  ChannelGroupContext,
  "groupId" | "groupParentId" | "groupChannel" | "groupSpace"
> & {
  conversationId: string;
};

export type ChannelTtsVoiceDeliveryCapabilities = {
  synthesisTarget: "audio-file" | "voice-note";
  transcodesAudio?: boolean;
  audioFileFormats?: readonly string[];
  captionedFinalText?: boolean;
  preferAudioFileFormat?: "caf";
};

export type ChannelCapabilities = {
  chatTypes: Array<ChatType | "thread">;
  polls?: boolean;
  reactions?: boolean;
  reactionSlots?: "single" | "multiple";
  edit?: boolean;
  unsend?: boolean;
  reply?: boolean;
  effects?: boolean;
  groupManagement?: boolean;
  threads?: boolean;
  media?: boolean;
  mediaMaxMb?: { inbound?: number };
  tts?: {
    voice?: ChannelTtsVoiceDeliveryCapabilities;
  };
  nativeCommands?: boolean;
  blockStreaming?: boolean;
};

export type ChannelSecurityDmPolicy = {
  policy: string;
  allowFrom?: Array<string | number> | null;
  policyPath?: string;
  allowFromPath: string;
  approveHint: string;
  normalizeEntry?: (raw: string) => string;
  classifyEntryAuthentication?: (raw: string) => IdentifierAuthentication | undefined;
};

export type ChannelSecurityContext<ResolvedAccount = unknown> = {
  cfg: OpenClawConfig;
  accountId?: string | null;
  account: ResolvedAccount;
};

export type ChannelDisplayMention = {
  start: number;
  end: number;
  senderId: string;
  fallbackLabel?: string;
};

export type ChannelMentionAdapter = {
  readDisplayMentions?: (text: string) => readonly ChannelDisplayMention[];
  stripRegexes?: (params: {
    ctx: MsgContext;
    cfg: OpenClawConfig | undefined;
    agentId?: string;
  }) => RegExp[];
  stripPatterns?: (
    params: Parameters<NonNullable<ChannelMentionAdapter["stripRegexes"]>>[0],
  ) => string[];
  stripMentions?: (
    params: Parameters<NonNullable<ChannelMentionAdapter["stripRegexes"]>>[0] & { text: string },
  ) => string;
};

export type ChannelStreamingAdapter = {
  blockStreamingCoalesceDefaults?: {
    minChars: number;
    idleMs: number;
  };
};

export type ChannelStructuredComponents = unknown[];

export type ChannelOutboundSessionRoute = {
  sessionKey: string;
  baseSessionKey: string;
  recipientSessionExact?: boolean | "direct-alias" | "delivery-identity";
  peer: {
    kind: ChatType;
    id: string;
  };
  chatType: ChatType;
  from: string;
  to: string;
  threadId?: string | number;
  /** Opaque thread namespace. Use null for the default namespace and omit if unknown. */
  threadOwnerId?: string | null;
};

export type { ChannelThreadActions };

export type ChannelThreadOperations = Omit<ChannelThreadActions, "reply"> & {
  reply?: {
    action: NonNullable<ChannelThreadActions["reply"]>;
    resolveTarget: (input: { target: string; threadId?: string; replyTo?: string }) => {
      target: string;
      threadId?: string;
      messageId?: string;
    };
  };
};

type ChannelThreadIdResolver = {
  (to: string): string | number;
  readonly scopedThreadId?: string;
};

export type ChannelThreadingAdapter = {
  operations?: ChannelThreadOperations;
  discovery?: { source: "native" | "known"; scope: "parent" | "guild" | "current" };
  threadAddressing?: "address" | "message";
  acceptsThreadId?: boolean;
  isThreadAddressedByTarget?: (params: { to: string; threadId: string | number }) => boolean;
  getThreadPreviewWarning?: (params: {
    to: string;
    threadId: string | number;
  }) => string | undefined;
  prepareThreadUpload?: (params: {
    cfg: OpenClawConfig;
    accountId?: string;
    to: string;
    threadId: string | number;
    signal?: AbortSignal;
    assertCurrent?: () => void;
  }) => Promise<(<T>(deliver: () => Promise<T>) => Promise<T>) | undefined>;
  matchesToolContextTarget?: (params: {
    target: string;
    toolContext: ChannelThreadingToolContext;
  }) => boolean;
  resolveReplyToMode?: (params: {
    cfg: OpenClawConfig;
    accountId?: string | null;
    chatType?: string | null;
  }) => ReplyToMode;
  allowExplicitReplyTagsWhenOff?: boolean;
  /**
   * @deprecated Use allowExplicitReplyTagsWhenOff.
   *
   * Deprecated alias for allowExplicitReplyTagsWhenOff.
   * Kept for compatibility with older plugin surfaces.
   */
  allowTagsWhenOff?: boolean;
  buildToolContext?: (params: {
    cfg: OpenClawConfig;
    accountId?: string | null;
    context: ChannelThreadingContext;
    hasRepliedRef?: { value: boolean };
  }) => ChannelThreadingToolContext | undefined;
  /** Select before binding. Return a resolver only for a thread scoped to a recipient. */
  deliveryThreadIds?: Partial<
    Record<
      ChannelMessageActionName,
      (
        args: Readonly<Record<string, unknown>>,
        source?: "action" | "transport",
      ) => string | number | undefined | ChannelThreadIdResolver
    >
  >;
  resolveAutoThreadId?: (params: {
    cfg: OpenClawConfig;
    accountId?: string | null;
    to: string;
    toolContext?: ChannelThreadingToolContext;
    replyToId?: string | null;
  }) => string | undefined;
  resolveCurrentChannelId?: (params: {
    to: string;
    threadId?: string | number | null;
  }) => string | undefined;
  resolveReplyTransport?: (params: {
    cfg: OpenClawConfig;
    accountId?: string | null;
    to?: string;
    sessionKey?: string;
    currentMessageId?: string;
    threadId?: string | number | null;
    replyToId?: string | null;
    replyToIsExplicit?: boolean;
    replyToCurrent?: boolean;
    replyDelivery?: ReplyDeliveryContext;
  }) => {
    replyToId?: string | null;
    replyToIdSource?: "implicit";
    threadId?: string | number | null;
  } | null;
  resolveFocusedBinding?: (params: {
    cfg: OpenClawConfig;
    accountId?: string | null;
    context: ChannelThreadingContext;
  }) => {
    conversationId: string;
    parentConversationId?: string;
    placement: "current" | "child";
    labelNoun: string;
  } | null;
};

export type ChannelThreadingContext = {
  Channel?: string;
  From?: string;
  To?: string;
  ChatType?: string;
  CurrentMessageId?: string | number;
  ReplyToMode?: MsgContext["ReplyToMode"];
  ReplyToId?: string;
  ReplyToIdFull?: string;
  ThreadLabel?: string;
  MessageThreadId?: string | number;
  TransportThreadId?: string | number;
  NativeChannelId?: string;
};

export type ChannelThreadingToolContext = {
  currentChannelId?: string;
  currentChatType?: ChatType;
  currentMessagingTarget?: string;
  currentGraphChannelId?: string;
  currentChannelProvider?: ChannelId;
  currentThreadTs?: string;
  currentMessageId?: string | number;
  replyToMode?: ReplyToMode;
  hasRepliedRef?: { value: boolean };
  sameChannelThreadRequired?: boolean;
  skipCrossContextDecoration?: boolean;
};

export type ChannelDirectTarget = {
  kind: "direct";
  to: string;
  threadId?: string | number;
};

type ChannelDirectTargetResolution =
  | ChannelDirectTarget
  | {
      kind: "unreachable";
      reason: string;
    };

export type ChannelMessagingAdapter = {
  resolveDirectTarget?: (params: {
    cfg: OpenClawConfig;
    accountId?: string | null;
    senderId: string;
  }) => ChannelDirectTargetResolution | undefined;
  describeDirectSendFailure?: (params: {
    cfg: OpenClawConfig;
    accountId?: string | null;
    error: unknown;
  }) => string | undefined;
  targetPrefixes?: readonly string[];
  /** @deprecated Use prepareConversationRouteOwnersAsync for worker-backed route ownership. */
  resolveConversationRouteOwner?: (params: {
    cfg: OpenClawConfig;
    accountId: string;
    conversation: {
      kind: ChatType;
      peerId: string;
      target?: string;
      threadId?: string;
      threadOwnerId?: string;
      /** A saved record can predate thread ownership. A live route need not be registered. */
      fromRegistry?: true;
      nativeChannelId?: string;
      context?: {
        parentPeerId?: string;
        guildId?: string;
        teamId?: string;
        memberRoleIds?: string[];
      };
    };
  }) =>
    | { kind: "agent"; agentId: string }
    | { kind: "plugin"; pluginId: string; fallbackAgentId: string }
    | { kind: "unavailable" }
    | null
    | undefined;
  prepareConversationRouteOwnersAsync?: (
    params: readonly Parameters<
      NonNullable<ChannelMessagingAdapter["resolveConversationRouteOwner"]>
    >[0][],
    inspectBindings: (
      refs: readonly ConversationRef[],
    ) => Promise<() => readonly SessionBindingInspection[]>,
  ) => Promise<readonly NonNullable<ChannelMessagingAdapter["resolveConversationRouteOwner"]>[]>;
  captureBoundConversationPermissions?: (params: {
    cfg: OpenClawConfig;
    accountId: string;
    agentId: string;
    hasActivePluginClaimOwner: (pluginId: string) => boolean;
  }) => Promise<Record<string, boolean>>;
  prepareOutboundConversationPermissionKeys?: (params: {
    to: string;
    params: Record<string, unknown>;
    toolContext?: ChannelThreadingToolContext;
  }) => readonly string[];
  directTargetStyle?: "user-prefixed";
  targetIdComparison?: "case-sensitive" | "lowercase";
  /**
   * Bare numeric `<chat>:<topic>` shorthand is valid for this channel.
   * @deprecated Implement `resolveSessionConversation`; core honors this only when that hook is absent.
   */
  numericTopicShorthand?: true;
  normalizeTarget?: (raw: string) => string | undefined;
  defaultMarkdownTableMode?: MarkdownTableMode;
  normalizeExplicitSessionKey?: (params: {
    sessionKey: string;
    ctx: MsgContext;
  }) => string | undefined;
  deriveLegacySessionChatType?: (sessionKey: string) => ChatType | undefined;
  isLegacyGroupSessionKey?: (key: string) => boolean;
  canonicalizeLegacySessionKey?: (params: {
    key: string;
    agentId: string;
  }) => string | null | undefined;
  resolveLegacyGroupSessionKey?: (ctx: MsgContext) => {
    key: string;
    channel: string;
    id: string;
    chatType: "group" | "channel";
  } | null;
  resolveInboundAttachmentRoots?: (params: {
    cfg: OpenClawConfig;
    accountId?: string | null;
  }) => string[];
  resolveRemoteInboundAttachmentRoots?: NonNullable<
    ChannelMessagingAdapter["resolveInboundAttachmentRoots"]
  >;
  resolveInboundConversation?: (params: {
    from?: string;
    to?: string;
    conversationId?: string;
    threadId?: string | number;
    threadParentId?: string | number;
    isGroup: boolean;
  }) => {
    conversationId?: string;
    parentConversationId?: string;
  } | null;
  resolveDeliveryTarget?: (params: { conversationId: string; parentConversationId?: string }) => {
    to?: string;
    threadId?: string;
  } | null;
  resolveSessionConversation?: (params: { kind: "group" | "channel"; rawId: string }) => {
    id: string;
    threadId?: string | null;
    baseConversationId?: string | null;
    parentConversationCandidates?: string[];
  } | null;
  /**
   * @deprecated Return parentConversationCandidates from resolveSessionConversation.
   *
   * Legacy compatibility hook for parent fallbacks when a plugin does not need
   * to customize `id` or `threadId`. Core only uses this when
   * `resolveSessionConversation(...)` does not return
   * `parentConversationCandidates`.
   */
  resolveParentConversationCandidates?: (
    params: Parameters<NonNullable<ChannelMessagingAdapter["resolveSessionConversation"]>>[0],
  ) => string[] | null;
  resolveSessionTarget?: (params: {
    kind: "group" | "channel";
    id: string;
    threadId?: string | null;
  }) => string | undefined;
  inferTargetChatType?: (params: { to: string }) => ChatType | undefined;
  preserveHeartbeatThreadIdForGroupRoute?: boolean;
  buildCrossContextPresentation?: (params: {
    originLabel: string;
    message: string;
    cfg: OpenClawConfig;
    accountId?: string | null;
  }) => MessagePresentation;
  transformReplyPayload?: (params: {
    payload: ReplyPayload;
    cfg: OpenClawConfig;
    accountId?: string | null;
  }) => ReplyPayload | null;
  hasStructuredReplyPayload?: (params: { payload: ReplyPayload }) => boolean;
  targetResolver?: {
    looksLikeId?: (raw: string, normalized?: string) => boolean;
    hint?: string;
    reservedLiterals?: readonly string[];
    resolveTarget?: (params: {
      cfg: OpenClawConfig;
      accountId?: string | null;
      input: string;
      normalized: string;
      preferredKind?: ChannelDirectoryEntryKind | "channel";
    }) => Promise<{
      to: string;
      kind: ChannelDirectoryEntryKind | "channel";
      display?: string;
      source?: "normalized" | "directory";
    } | null>;
  };
  formatTargetDisplay?: (params: {
    target: string;
    threadId?: string | number;
    display?: string;
    kind?: ChannelDirectoryEntryKind;
  }) => string;
  resolveOutboundSessionRoute?: (params: {
    cfg: OpenClawConfig;
    agentId: string;
    accountId?: string | null;
    target: string;
    deliveryPurpose?: "heartbeat-owner";
    currentSessionKey?: string;
    resolvedTarget?: {
      to: string;
      kind: ChannelDirectoryEntryKind | "channel";
      display?: string;
      source: "normalized" | "directory";
    };
    replyToId?: string | null;
    threadId?: string | number | null;
    assertDirectAdapterHandoff?: () => void;
  }) => ChannelOutboundSessionRoute | Promise<ChannelOutboundSessionRoute | null> | null;
};

export type ChannelAgentPromptAdapter = {
  questionInputMode?: "buttons";
  customInlineButtonHint?: boolean;
  messageToolHints?: (params: { cfg: OpenClawConfig; accountId?: string | null }) => string[];
  messageToolCapabilities?: (
    params: Parameters<NonNullable<ChannelAgentPromptAdapter["messageToolHints"]>>[0],
  ) => string[] | undefined;
  inboundFormattingHints?: (params: { cfg: OpenClawConfig; accountId?: string | null }) =>
    | {
        text_markup: string;
        rules: string[];
      }
    | undefined;
  reactionGuidance?: (
    params: Parameters<NonNullable<ChannelAgentPromptAdapter["messageToolHints"]>>[0],
  ) => { level: "minimal" | "extensive"; channelLabel?: string } | undefined;
};

export type ChannelDirectoryEntryKind = "user" | "group" | "channel";

export type ChannelDirectoryEntry = {
  kind: ChannelDirectoryEntryKind;
  id: string;
  /** Match the listing owner when a general search also returns a scoped thread. */
  threadOwnerId?: string;
  name?: string;
  handle?: string;
  avatarUrl?: string;
  rank?: number;
  raw?: unknown;
};

export type ChannelMessageActionContext = {
  channel: ChannelId;
  action: ChannelMessageActionName;
  cfg: OpenClawConfig;
  params: Record<string, unknown>;
  progressSnapshot?: ChannelProgressDraftCompositorSnapshot;
  reply?: OutboundReplyFacts;
  mediaAccess?: OutboundMediaAccess;
  mediaLocalRoots?: readonly string[];
  mediaReadFile?: (filePath: string) => Promise<Buffer>;
  accountId?: string | null;
  requesterAccountId?: string | null;
  requesterSenderId?: string | null;
  senderIsOwner?: boolean;
  conversationReadOrigin?: ConversationReadInvocationOrigin;
  sessionKey?: string | null;
  sessionId?: string | null;
  inboundEventKind?: InboundEventKind;
  agentId?: string | null;
  gateway?: {
    url?: string;
    token?: string;
    timeoutMs?: number;
    clientName: GatewayClientName;
    clientDisplayName?: string;
    mode: GatewayClientMode;
  };
  toolContext?: ChannelThreadingToolContext;
  dryRun?: boolean;
  gatewayClientScopes?: readonly string[];
  deliveryRetryOwner?: "caller";
  onPlatformSendDispatch?: () => Promise<void>;
  assertDirectAdapterHandoff?: () => void;
  abortSignal?: AbortSignal;
  skipQueue?: boolean;
};

export type ChannelToolSend = {
  to: string;
  accountId?: string | null;
  threadId?: string | null;
  threadImplicit?: boolean;
  threadSuppressed?: boolean;
};

export type ChannelMessageActionAdapter = {
  describeOperatorThreadActions?: (
    context: Pick<ChannelMessageActionDiscoveryContext, "cfg" | "accountId">,
  ) => readonly ChannelMessageActionName[];
  describeMessageTool: (
    params: ChannelMessageActionDiscoveryContext,
  ) => ChannelMessageToolDiscovery | null | undefined;
  describeMessageToolAsync?: (
    params: ChannelMessageActionDiscoveryContext,
  ) => Promise<ChannelMessageToolDiscovery | null | undefined>;
  providerOwnedReadGates?: true | readonly ChannelMessageActionName[];
  readAuthorityActions?: readonly ChannelMessageActionName[];
  writeAuthorityActions?: readonly ChannelMessageActionName[];
  supportsAction?: (params: { action: ChannelMessageActionName }) => boolean;
  resolveExecutionMode?: (params: {
    action: ChannelMessageActionName;
    args?: Readonly<Record<string, unknown>>;
  }) => "local" | "gateway";
  resolveCliActionRequest?: (params: {
    action: ChannelMessageActionName;
    args: Record<string, unknown>;
  }) => {
    action: ChannelMessageActionName;
    args: Record<string, unknown>;
  };
  messageActionTargetAliases?: Partial<
    Record<
      ChannelMessageActionName,
      {
        aliases: string[];
        deliveryTargetAliases?: string[];
        resolveDeliveryTarget?: (params: { args: Record<string, unknown> }) => string | undefined;
        /**
         * Prove that provider-native aliases name the trusted current conversation.
         * Core consults this only for host-owned bundled registrations.
         * @deprecated Prefer matchesCurrentConversationAsync for storage-backed matching.
         * Keep this callback synchronous for hosts that predate the async companion.
         */
        matchesCurrentConversation?: (params: {
          args: Record<string, unknown>;
          accountId: string;
          toolContext: ChannelThreadingToolContext;
        }) => boolean;
        matchesCurrentConversationAsync?: (params: {
          args: Record<string, unknown>;
          accountId: string;
          toolContext: ChannelThreadingToolContext;
        }) => Promise<boolean>;
      }
    >
  >;
  requiresTrustedRequesterSender?: (params: {
    action: ChannelMessageActionName;
    toolContext?: ChannelThreadingToolContext;
  }) => boolean;
  isToolDeliveryAction?: (params: { args: Record<string, unknown> }) => boolean;
  extractToolSend?: (params: { args: Record<string, unknown> }) => ChannelToolSend | null;
  extractToolSendResult?: (params: {
    result: unknown;
    send: ChannelToolSend;
  }) => ChannelToolSend | null;
  prepareSendPayload?: (params: {
    ctx: ChannelMessageActionContext;
    to: string;
    payload: ReplyPayload;
    replyToId?: string | null;
    replyToIdSource?: "explicit" | "implicit";
    threadId?: string | number | null;
  }) => ReplyPayload | null | undefined | Promise<ReplyPayload | null | undefined>;
  handleAction?: (ctx: ChannelMessageActionContext) => Promise<AgentToolResult<unknown>>;
};

export type ChannelPollResult = Pick<
  MessageReceiptSourceResult,
  "messageId" | "toJid" | "channelId" | "conversationId" | "pollId"
> & {
  messageId: string;
  receipt?: MessageReceipt;
};

export type ChannelPollContext = Pick<
  ChannelMessageSendPollContext,
  | "cfg"
  | "to"
  | "poll"
  | "accountId"
  | "threadId"
  | "silent"
  | "isAnonymous"
  | "gatewayClientScopes"
  | "signal"
  | "onPlatformSendDispatch"
  | "assertDirectAdapterHandoff"
> & {
  content?: string;
  sessionKey?: string;
  inboundEventKind?: InboundEventKind;
};

export type BaseProbeResult<TError = string | null> = {
  ok: boolean;
  error?: TError;
};

export type BaseTokenResolution = {
  token: string;
  source: string;
};
