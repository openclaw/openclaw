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
import type { ChannelMessageActionName } from "./message-action-names.js";
import type { ChannelMessageCapability } from "./message-capabilities.js";

export type { ChannelId } from "./channel-id.types.js";
export type { ChannelMeta } from "./channel-meta.types.js";
export type { ChannelLegacyStateMigrationPlan } from "./legacy-state-migration.types.js";
export type { ChannelSetupInput } from "./setup-input.js";

export type ChannelOutboundTargetMode = "explicit" | "implicit" | "heartbeat";

export type ChannelAgentTool = AgentTool;

/** Lazy agent-tool factory used when tool availability depends on config. */
export type ChannelAgentToolFactory = (params: { cfg?: OpenClawConfig }) => ChannelAgentTool[];

/**
 * Discovery-time inputs passed to channel action adapters when the core is
 * asking what an agent should be allowed to see. This is intentionally
 * smaller than execution context: it carries routing/account scope, but no
 * tool params or runtime handles.
 */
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

/**
 * Plugin-owned schema fragments for the shared `message` tool.
 * `current-channel` means expose the fields only when that provider is the
 * active runtime channel. `all-configured` keeps the fields visible even while
 * another configured channel is active, which is useful for cross-channel
 * sends from cron or isolated agents.
 */
export type ChannelMessageToolSchemaContribution = {
  properties: Record<string, TSchema>;
  /**
   * Actions whose validation depends on this schema fragment. Cross-channel
   * discovery can hide only these actions when the fragment is current-channel
   * scoped. A non-empty list also omits the fragment when none of these actions
   * is advertised in the final tool schema. Omit to keep the legacy
   * conservative behavior.
   */
  actions?: readonly ChannelMessageActionName[] | null;
  visibility?: "current-channel" | "all-configured";
};

export type ChannelMessageToolDiscovery = {
  actions?: readonly ChannelMessageActionName[] | null;
  capabilities?: readonly ChannelMessageCapability[] | null;
  schema?: ChannelMessageToolSchemaContribution | ChannelMessageToolSchemaContribution[] | null;
  /**
   * Plugin-owned message-tool params that carry media sources.
   * Core uses this to derive sandbox path normalization and host media-access
   * hints without hardcoding plugin-specific param names. Prefer scoping keys
   * by action so unrelated actions do not inherit another action's media args.
   */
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

/** Snapshot row returned by channel status and lifecycle surfaces. */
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
  /** WhatsApp: the last direct message the agent finished handling. */
  lastDirectDispatchAt?: number | null;
  stateReason?: string;
  /**
   * Legacy channel-authored health label; channel plugins should publish `lifecycle` instead.
   * Core-derived policy writes remain supported. There is no removal date; removal awaits
   * external plugin adoption.
   */
  healthState?: string;
  /**
   * Recorded account lifecycle, independent of inferred transport health.
   * Optional so channels that never publish lifecycle remain unaffected.
   */
  lifecycle?: "starting" | "ready" | "recovering" | "blocked" | "stopped";
  /**
   * Inbound admission, which is a different failure domain from `connected`.
   * Optional-`true` on purpose: there is no `false` to mistake for "unknown",
   * so the 20+ channels that never report ingress at all stay unaffected.
   */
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
  /** Human label for channel-like group conversations (e.g. #general). */
  groupChannel?: string | null;
  groupSpace?: string | null;
  accountId?: string | null;
  /** Trusted host instruction to ignore toolsBySender for non-ingress work. */
  senderPolicyMode?: "always" | "never";
  senderId?: string | null;
  senderName?: string | null;
  senderUsername?: string | null;
  senderE164?: string | null;
};

/** Authenticated direct-conversation facts evaluated against an admitted config snapshot. */
export type ChannelDirectToolPolicyContext = Omit<
  ChannelGroupContext,
  "groupId" | "groupChannel" | "groupSpace"
> & {
  conversationId: string;
};

export type ChannelTtsVoiceDeliveryCapabilities = {
  synthesisTarget: "audio-file" | "voice-note";
  transcodesAudio?: boolean;
  audioFileFormats?: readonly string[];
  /** Voice notes can carry the final reply text as a visible caption. */
  captionedFinalText?: boolean;
  /**
   * Preferred file-extension token, without a leading dot, for host pre-transcoding.
   * Conversion requires an available transcoder (e.g. `afconvert` on macOS).
   * iMessage uses CAF for native voice memos to avoid a downstream conversion/upload race.
   * New formats require a matching host transcoder recipe.
   */
  preferAudioFileFormat?: "caf";
};

export type ChannelCapabilities = {
  chatTypes: Array<ChatType | "thread">;
  polls?: boolean;
  reactions?: boolean;
  /** Bot reactions per message; omitted means multiple independent emoji. */
  reactionSlots?: "single" | "multiple";
  edit?: boolean;
  unsend?: boolean;
  reply?: boolean;
  effects?: boolean;
  groupManagement?: boolean;
  threads?: boolean;
  media?: boolean;
  /**
   * Largest file, in MB, the platform lets a bot download. Applies when neither the
   * channel/account nor `agents.defaults` sets `mediaMaxMb`.
   */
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

/** Display-only native references; never recipients, routing, or sender authority. */
export type ChannelDisplayMention = {
  start: number;
  end: number;
  senderId: string;
  fallbackLabel?: string;
};

export type ChannelMentionAdapter = {
  /** Return ordered, non-overlapping native ranges using canonical sender IDs. */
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

// Keep core transport-agnostic. Plugins can carry richer component types on
// their side and cast at the boundary.
export type ChannelStructuredComponents = unknown[];

export type ChannelOutboundSessionRoute = {
  sessionKey: string;
  baseSessionKey: string;
  /** Route authority for explicit recipient session selection. */
  recipientSessionExact?: boolean | "direct-alias" | "delivery-identity";
  peer: {
    kind: ChatType;
    id: string;
  };
  chatType: ChatType;
  from: string;
  to: string;
  threadId?: string | number;
};

export type ChannelThreadingAdapter = {
  /**
   * Where the transport keeps thread identity.
   * "address" (default): the thread is part of the routing address (own channel id, topic id
   * in the target tuple), fully known before send.
   * "message": thread identity lives on a message (e.g. Slack thread_ts) — replying to a
   * message enters its thread, and routes can discover a session-scoping thread only after
   * target lookup.
   */
  threadAddressing?: "address" | "message";
  /** True only if omitting this thread id sends to the exact same transport destination. */
  isThreadAddressedByTarget?: (params: { to: string; threadId: string | number }) => boolean;
  matchesToolContextTarget?: (params: {
    target: string;
    toolContext: ChannelThreadingToolContext;
  }) => boolean;
  resolveReplyToMode?: (params: {
    cfg: OpenClawConfig;
    accountId?: string | null;
    chatType?: string | null;
  }) => ReplyToMode;
  /**
   * When replyToMode is "off", allow explicit reply tags/directives to keep replyToId.
   *
   * Default in shared reply flow: true for known providers; per-channel opt-out supported.
   */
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
  resolveAutoThreadId?: (params: {
    cfg: OpenClawConfig;
    accountId?: string | null;
    to: string;
    toolContext?: ChannelThreadingToolContext;
    replyToId?: string | null;
  }) => string | undefined;
  /** Effective conversation for an outbound target with attached thread metadata. */
  resolveCurrentChannelId?: (params: {
    to: string;
    threadId?: string | number | null;
  }) => string | undefined;
  resolveReplyTransport?: (params: {
    cfg: OpenClawConfig;
    accountId?: string | null;
    /** Original destination and session when routing a reply back to its source. */
    to?: string;
    sessionKey?: string;
    /** Originating inbound message in this routed channel; not an explicit reply target. */
    currentMessageId?: string;
    threadId?: string | number | null;
    replyToId?: string | null;
    /** True when replyToId came from an explicit payload target or reply tag. */
    replyToIsExplicit?: boolean;
    /** Existing payload intent to reply to the current conversation, not an arbitrary target. */
    replyToCurrent?: boolean;
    replyDelivery?: ReplyDeliveryContext;
  }) => {
    replyToId?: string | null;
    /** Mark a channel-inferred target so outbound delivery can consume first-mode replies. */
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
  /** Effective channel reply mode prepared for this turn. */
  ReplyToMode?: MsgContext["ReplyToMode"];
  ReplyToId?: string;
  ReplyToIdFull?: string;
  ThreadLabel?: string;
  MessageThreadId?: string | number;
  TransportThreadId?: string | number;
  /** Platform-native channel/conversation id (e.g. Slack DM channel "D…" id). */
  NativeChannelId?: string;
};

export type ChannelThreadingToolContext = {
  currentChannelId?: string;
  /** Trusted normalized conversation kind for the active inbound turn. */
  currentChatType?: ChatType;
  /** Routable messaging target when it differs from the platform-native channel id. */
  currentMessagingTarget?: string;
  currentGraphChannelId?: string;
  currentChannelProvider?: ChannelId;
  currentThreadTs?: string;
  currentMessageId?: string | number;
  replyToMode?: ReplyToMode;
  hasRepliedRef?: { value: boolean };
  /** True when posting at the parent conversation root would leak a thread-originated reply. */
  sameChannelThreadRequired?: boolean;
  /**
   * When true, skip cross-context decoration (e.g., "[from X]" prefix).
   * Use this for direct tool invocations where the agent is composing a new message,
   * not forwarding/relaying a message from another conversation.
   */
  skipCrossContextDecoration?: boolean;
};

/** Outbound target that opens a direct message with one channel user. */
export type ChannelDirectTarget = {
  kind: "direct";
  /** Channel-native `to` accepted by this channel's outbound send. */
  to: string;
  threadId?: string | number;
};

/** Result of mapping a channel user id to a direct-message target. */
type ChannelDirectTargetResolution =
  | ChannelDirectTarget
  | {
      /** The id names a user this channel knows it cannot message directly. */
      kind: "unreachable";
      reason: string;
    };

/** @internal A channel may keep the requested address and reuse its lookup during the send. */
export type PreparedQueuedRecipient =
  | string
  | { to: string; run: <T>(send: () => Promise<T>) => Promise<T> };

/** Channel-owned messaging helpers for target parsing, routing, and payload shaping. */
export type ChannelMessagingAdapter = {
  /**
   * Map a channel user id, in the form inbound messages report as the sender,
   * to the outbound target for a direct message with that user. Config-only:
   * resolving a target does not prove a send will succeed, since some channels
   * deliver only to a DM that already exists. Return `undefined` when the id
   * is not a user this channel can address.
   */
  resolveDirectTarget?: (params: {
    cfg: OpenClawConfig;
    accountId?: string | null;
    senderId: string;
  }) => ChannelDirectTargetResolution | undefined;
  /**
   * Explain a refused send to a `resolveDirectTarget` result when the user must act before
   * this channel can message them, such as a Telegram user who never started the bot. The
   * reason is shown to that user. Return `undefined` for any other failure.
   */
  describeDirectSendFailure?: (params: {
    cfg: OpenClawConfig;
    accountId?: string | null;
    error: unknown;
  }) => string | undefined;
  /**
   * Provider prefixes accepted in explicit targets, including aliases not used
   * as channel-selection aliases. Core uses these to reject cross-channel
   * targets before plugin-specific normalization.
   */
  targetPrefixes?: readonly string[];
  /** @deprecated Use prepareConversationRouteOwnersAsync for worker-backed route ownership. */
  resolveConversationRouteOwner?: (params: {
    cfg: OpenClawConfig;
    accountId: string;
    conversation: {
      kind: ChatType;
      peerId: string;
      /** Canonical delivery target when it differs from the routing peer. */
      target?: string;
      threadId?: string;
      nativeChannelId?: string;
      context?: {
        parentPeerId?: string;
        guildId?: string;
        teamId?: string;
        memberRoleIds?: string[];
      };
    };
  }) =>
    // `undefined` delegates to core, `null` denies ownership, and `unavailable`
    // preserves temporary owner-store outages as retryable delivery failures.
    | { kind: "agent"; agentId: string }
    | { kind: "plugin"; pluginId: string; fallbackAgentId: string }
    | { kind: "unavailable" }
    | null
    | undefined;
  /** Prepare binding facts in workers; returned resolvers run under the current effect grant. */
  prepareConversationRouteOwnersAsync?: (
    params: readonly Parameters<
      NonNullable<ChannelMessagingAdapter["resolveConversationRouteOwner"]>
    >[0][],
    inspectBindings: (
      refs: readonly ConversationRef[],
    ) => Promise<() => readonly SessionBindingInspection[]>,
  ) => Promise<readonly NonNullable<ChannelMessagingAdapter["resolveConversationRouteOwner"]>[]>;
  /** Capture explicit conversation ownership for a run and the sessions it spawns. */
  captureBoundConversationPermissions?: (params: {
    cfg: OpenClawConfig;
    accountId: string;
    agentId: string;
    hasActivePluginClaimOwner: (pluginId: string) => boolean;
  }) => Promise<Record<string, boolean>>;
  /** Pin the native outbound destination in the action params and return its keys, most specific first. */
  prepareOutboundConversationPermissionKeys?: (params: {
    to: string;
    params: Record<string, unknown>;
    toolContext?: ChannelThreadingToolContext;
  }) => readonly string[];
  /** DM targets rebuilt from session keys require an explicit `user:` kind prefix. */
  directTargetStyle?: "user-prefixed";
  /** Equality rule for ids carried by prefixed outbound targets. */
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
  /**
   * Bundled plugins that need inbound conversation resolution before runtime
   * bootstrap can mirror it through a top-level `thread-binding-api.ts` surface.
   */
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
  /**
   * Canonical plugin-owned session conversation grammar.
   * Use this when the provider encodes thread or scoped-conversation semantics
   * inside `rawId` (for example Telegram topics or Feishu sender scopes).
   * Return `baseConversationId` and `parentConversationCandidates` here when
   * you can so parsing and inheritance stay in one place.
   * `parentConversationCandidates`, when present, should be ordered from the
   * narrowest parent to the broadest/base conversation.
   * Bundled plugins that need the same grammar before runtime bootstrap can
   * mirror this contract through a top-level `session-key-api.ts` surface.
   */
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
  /**
   * Lightweight chat-type inference used before directory lookup so plugins can
   * steer peer-vs-group resolution without reimplementing host search flow.
   */
  inferTargetChatType?: (params: { to: string }) => ChatType | undefined;
  /**
   * Preserve the session thread/topic id for heartbeat replies when that thread
   * is part of the destination identity, not a transient reply thread.
   */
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
    /** @internal Prepare a confirmed address for this queued attempt only. Keep thread scope and honor cancellation. */
    resolveConversationTarget?: (params: {
      cfg: OpenClawConfig;
      accountId?: string;
      to: string;
      signal?: AbortSignal;
    }) => Promise<PreparedQueuedRecipient | undefined> | undefined;
    looksLikeId?: (raw: string, normalized?: string) => boolean;
    hint?: string;
    /** Bare words that are command/session references for this channel, not literal destinations. */
    reservedLiterals?: readonly string[];
    /**
     * Plugin-owned fallback for explicit/native targets or post-directory-miss
     * resolution. This should complement directory lookup, not duplicate it.
     */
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
  /**
   * Provider-specific session-route builder used after target resolution.
   * Keep session-key orchestration in core and channel-native routing rules here.
   * Set `recipientSessionExact` to true only when the target maps unambiguously
   * to the same canonical session that inbound delivery uses. `direct-alias`
   * may be used when only the direct chat kind is authoritative.
   * `delivery-identity` requires a stable outbound-only recipient identity and
   * a provider-keyed session that stays isolated from the agent main session.
   */
  resolveOutboundSessionRoute?: (params: {
    cfg: OpenClawConfig;
    agentId: string;
    accountId?: string | null;
    target: string;
    /** Identifies implicit operator delivery; other callers must supply their own destination. */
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
    /** Revalidates transport authority before new route-discovery network requests. */
    assertDirectAdapterHandoff?: () => void;
  }) => ChannelOutboundSessionRoute | Promise<ChannelOutboundSessionRoute | null> | null;
};

export type ChannelAgentPromptAdapter = {
  /** Native controls that can present and resolve structured user questions. */
  questionInputMode?: "buttons";
  /** The channel supplies its own inline-button guidance through messageToolHints. */
  customInlineButtonHint?: boolean;
  messageToolHints?: (params: { cfg: OpenClawConfig; accountId?: string | null }) => string[];
  messageToolCapabilities?: (
    params: Parameters<NonNullable<ChannelAgentPromptAdapter["messageToolHints"]>>[0],
  ) => string[] | undefined;
  /** Per-account formatting contract for agent turns whose visible text reaches this channel. */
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
  name?: string;
  handle?: string;
  avatarUrl?: string;
  rank?: number;
  raw?: unknown;
};

/** Execution context passed to channel-owned actions on the shared `message` tool. */
export type ChannelMessageActionContext = {
  channel: ChannelId;
  action: ChannelMessageActionName;
  cfg: OpenClawConfig;
  params: Record<string, unknown>;
  /** Host-prepared progress display state; never sourced from model-controlled params. */
  progressSnapshot?: ChannelProgressDraftCompositorSnapshot;
  reply?: OutboundReplyFacts;
  mediaAccess?: OutboundMediaAccess;
  mediaLocalRoots?: readonly string[];
  mediaReadFile?: (filePath: string) => Promise<Buffer>;
  accountId?: string | null;
  /** Trusted originating account id paired with requesterSenderId. */
  requesterAccountId?: string | null;
  /**
   * Trusted sender id from inbound context. This is server-injected and must
   * never be sourced from tool/model-controlled params.
   */
  requesterSenderId?: string | null;
  /** Trusted owner identity bit from command/channel-action auth. */
  senderIsOwner?: boolean;
  /**
   * Server-owned origin for this operation. Missing values are delegated.
   * Plugins must use it only for conversation-read visibility policy.
   */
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
  /**
   * Server-owned fact: this caller receives proven-not-sent failures and resends
   * them. Plugins forward it into durable sends so recovery does not replay too.
   */
  deliveryRetryOwner?: "caller";
  /** Host-owned live authority check; never read from model-controlled params. */
  onPlatformSendDispatch?: () => Promise<void>;
  /** Revalidate the same owner synchronously after waits and immediately before platform I/O. */
  assertDirectAdapterHandoff?: () => void;
  /**
   * Host-owned cancellation for the originating invocation. Plugins may drop
   * work that was never issued; platform I/O already dispatched settles normally.
   */
  abortSignal?: AbortSignal;
  /** Ephemeral-authority sends must not enter replayable recovery. */
  skipQueue?: boolean;
};

export type ChannelToolSend = {
  to: string;
  accountId?: string | null;
  threadId?: string | null;
  /** True when the native provider send may inherit the active conversation thread. */
  threadImplicit?: boolean;
  threadSuppressed?: boolean;
};

/** Channel-owned action surface for the shared `message` tool. */
export type ChannelMessageActionAdapter = {
  /**
   * Unified discovery surface for the shared `message` tool.
   * This returns the scoped actions,
   * capabilities, schema fragments, and any plugin-owned media-source params
   * together so they cannot drift.
   */
  describeMessageTool: (
    params: ChannelMessageActionDiscoveryContext,
  ) => ChannelMessageToolDiscovery | null | undefined;
  /** Runtime discovery that may read worker-owned account state. Preferred by the host. */
  describeMessageToolAsync?: (
    params: ChannelMessageActionDiscoveryContext,
  ) => Promise<ChannelMessageToolDiscovery | null | undefined>;
  /** Delegate conversation-read admission to the provider for registrations the host permits. */
  providerOwnedReadGates?: true | readonly ChannelMessageActionName[];
  /**
   * Opt into these host-fenced context actions for loader-verified official installs.
   * Every provider request must captureChannelReadAuthority() at submission and
   * invoke that check immediately before each I/O attempt, including queued retries.
   * Does not extend conversation-read mutation authority or bypass provider policy.
   */
  readAuthorityActions?: readonly ChannelMessageActionName[];
  /**
   * Declare write actions that preserve the host's live request authority.
   * Invoke assertDirectAdapterHandoff after asynchronous preparation and
   * immediately before every provider request, including queued retries.
   * Does not grant authority or bypass current requester/provider permissions.
   */
  writeAuthorityActions?: readonly ChannelMessageActionName[];
  supportsAction?: (params: { action: ChannelMessageActionName }) => boolean;
  resolveExecutionMode?: (params: {
    action: ChannelMessageActionName;
    /** Current action arguments; send arguments are normalized before final dispatch. */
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
        /** Alias fields that identify the destination conversation, not an existing message. */
        deliveryTargetAliases?: string[];
        /** Convert typed owner fields such as chatId into the canonical shared target shape. */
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
        /**
         * Await provider-owned alias proof after host context and target checks.
         * Preferred over the synchronous callback when present; false or rejection
         * never falls back to the synchronous matcher.
         */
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
  /** Return true when a provider-native tool invocation has a visible or destructive side effect. */
  isToolDeliveryAction?: (params: { args: Record<string, unknown> }) => boolean;
  extractToolSend?: (params: { args: Record<string, unknown> }) => ChannelToolSend | null;
  /** Recover the actual resolved send route from a successful action result. */
  extractToolSendResult?: (params: {
    result: unknown;
    send: ChannelToolSend;
  }) => ChannelToolSend | null;
  /**
   * Translate generic `message(action=send)` arguments into the payload core
   * should persist, retry, recover, and ack. Return null to keep the legacy
   * plugin-owned action path for sends that cannot be represented durably.
   */
  prepareSendPayload?: (params: {
    ctx: ChannelMessageActionContext;
    to: string;
    payload: ReplyPayload;
    replyToId?: string | null;
    /** Preserve caller intent when plugins translate reply ids into durable payloads. */
    replyToIdSource?: "explicit" | "implicit";
    threadId?: string | number | null;
  }) => ReplyPayload | null | undefined | Promise<ReplyPayload | null | undefined>;
  /**
   * Prefer this for channel-specific poll semantics or extra poll parameters.
   * Core only parses the shared poll model when falling back to `outbound.sendPoll`.
   */
  handleAction?: (ctx: ChannelMessageActionContext) => Promise<AgentToolResult<unknown>>;
};

export type ChannelPollResult = Pick<
  MessageReceiptSourceResult,
  "messageId" | "toJid" | "channelId" | "conversationId" | "pollId"
> & {
  messageId: string;
  receipt?: MessageReceipt;
};

/** Shared poll input after core has normalized the common poll model. */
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
  /** Trusted originating turn context for channel-owned delivery correlation. */
  sessionKey?: string;
  inboundEventKind?: InboundEventKind;
};

/** Minimal base for all channel probe results. Channel-specific probes extend this. */
export type BaseProbeResult<TError = string | null> = {
  ok: boolean;
  error?: TError;
};

export type BaseTokenResolution = {
  token: string;
  source: string;
};
