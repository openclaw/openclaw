import type { ReplyPayload } from "../auto-reply/reply-payload.js";
import type { SessionTranscriptRuntimeTarget } from "../config/sessions/session-accessor.types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { OperatorScope } from "../gateway/operator-scopes.js";
import type {
  PluginConversationBinding,
  PluginConversationBindingRequestParams,
  PluginConversationBindingRequestResult,
} from "./conversation-binding.types.js";
import type { PluginRequesterModels } from "./model-catalog.types.js";

type ChannelId = import("../channels/plugins/types.core.js").ChannelId;

/** Manual pairing operations bound to one admitted command requester and invocation. */
export type PluginCommandDevicePairingV1 = {
  list(this: void): Promise<import("../gateway/device-pairing-list.types.js").DevicePairingList>;
  approve(
    this: void,
    requestId: string,
  ): Promise<{
    requestId: string;
    device: import("../gateway/device-pairing-list.types.js").PairedDevice;
  }>;
  reject(this: void, requestId: string): Promise<{ requestId: string; deviceId: string }>;
};

export type PluginCommandDiagnosticsSession = Pick<
  PluginCommandContext,
  | "sessionKey"
  | "sessionId"
  | "sessionTarget"
  | "sessionFile"
  | "channelId"
  | "accountId"
  | "messageThreadId"
  | "threadParentId"
> & {
  /** Embedded agent harness selected for this session. */
  agentHarnessId?: string;
  /** Channel/provider for this session when available. */
  channel?: string;
};

export type PluginCommandContext = {
  /** The sender's identifier (for example a channel-scoped user ID) */
  senderId?: string;
  /** The channel/surface (for example "chat" or "team-chat") */
  channel: string;
  /** Provider channel id */
  channelId?: ChannelId;
  /** Whether the sender is on the allowlist */
  isAuthorizedSender: boolean;
  /** Whether the sender is an owner for owner-only command surfaces. */
  senderIsOwner?: boolean;
  /** Revalidate admitted owner authority before privileged effects, after awaited preparation. */
  assertOwnerCurrent?: () => void;
  /** Gateway client scopes for internal control-plane callers */
  gatewayClientScopes?: string[];
  /** Host-resolved agent that owns the active session. */
  agentId?: string;
  /** Stable host session key for the active conversation when available. */
  sessionKey?: string;
  /** Ephemeral host session id for the active conversation when available. */
  sessionId?: string;
  /** Canonical SQLite identity for active transcript access. */
  sessionTarget?: SessionTranscriptRuntimeTarget;
  /**
   * Deprecated transcript locator for the active OpenClaw session when available.
   *
   * SQLite-backed sessions use a `sqlite:<agentId>:<sessionId>:<storePath>`
   * marker, not a filesystem path. Use session id/key plus transcript-runtime
   * helpers for active transcript reads.
   *
   * @deprecated Use session identity fields with `plugin-sdk/session-transcript-runtime`.
   */
  sessionFile?: string;
  /** Raw command arguments after the command name */
  args?: string;
  /** The full normalized command body */
  commandBody: string;
  /** Current OpenClaw configuration */
  config: OpenClawConfig;
  /** Raw "From" value (channel-scoped id) */
  from?: string;
  /** Raw "To" value (channel-scoped id) */
  to?: string;
  /** Account id for multi-account channels */
  accountId?: string;
  /** Thread/topic id if available */
  messageThreadId?: string | number;
  /** Parent conversation id for thread-capable channels */
  threadParentId?: string;
  /** Sensitive diagnostics-only session inventory for owner-gated commands. */
  diagnosticsSessions?: PluginCommandDiagnosticsSession[];
  /** Host-bound runtime capabilities scoped to this command invocation. */
  runtimeContext?: {
    /** Uses the Gateway's manual pairing policy and lifecycle, with the admitted caller's scope ceiling. */
    devicePairingV1?: PluginCommandDevicePairingV1;
    /** Read-only requester/session-bound catalog, when explicitly requested and admitted. */
    models?: PluginRequesterModels;
    llm?: Pick<import("./runtime/types-core.js").PluginRuntimeCore["llm"], "complete">;
    /** Native helpers bound to this authenticated command invocation. */
    subagents?: import("./runtime/types-native-subagent.js").NativeSubagentRuntime;
    /** Bounded native schedules admitted by this external requester invocation only. */
    scheduledTurns?: import("./runtime/types-scheduled-turns.js").PluginCommandScheduledTurns;
    /** Change only this conversation through the Gateway permission owner. */
    setPermissionModeV1?: (request: {
      permissionMode: "read-only" | "guarded" | "workspace" | "full" | null;
    }) => Promise<void>;
    compactCurrent?: () => Promise<{
      compacted: boolean;
      reason?: string;
      tokensBefore?: number;
      tokensAfter?: number;
    }>;
  };
  /** Internal diagnostics-only marker that exec approval already authorized upload. */
  diagnosticsUploadApproved?: boolean;
  /** Internal diagnostics-only marker to preview upload effects without exposing ids. */
  diagnosticsPreviewOnly?: boolean;
  /** Internal diagnostics-only marker for owner-private routed confirmations. */
  diagnosticsPrivateRouted?: boolean;
  requestConversationBinding: (
    params?: PluginConversationBindingRequestParams,
  ) => Promise<PluginConversationBindingRequestResult>;
  detachConversationBinding: () => Promise<{ removed: boolean }>;
  getCurrentConversationBinding: () => Promise<PluginConversationBinding | null>;
};

export type PluginCommandResult = ReplyPayload & {
  /**
   * Continues the agent turn after the command. `true` keeps the original message text;
   * `{ prompt }` replaces the turn text, so the agent and transcript see `prompt` as this
   * turn's user message, the same way core command rewrites appear. Earlier history is untouched.
   */
  continueAgent?: boolean | { prompt: string };
  /** The handler already delivered its response: send neither the result text nor a missing-reply notice. */
  suppressReply?: boolean;
};

type PluginCommandHandler = (
  ctx: PluginCommandContext,
) => PluginCommandResult | Promise<PluginCommandResult>;

export const AGENT_PROMPT_SURFACE_KINDS = [
  "openclaw_main",
  /** @deprecated Use openclaw_main. */
  "pi_main",
  "codex_app_server",
  "cli_backend",
  "acp_backend",
  "subagent",
] as const;

export type AgentPromptSurfaceKind = (typeof AGENT_PROMPT_SURFACE_KINDS)[number];

export type AgentPromptGuidanceEntry = {
  text: string;
  surfaces?: readonly AgentPromptSurfaceKind[];
};

export type AgentPromptGuidance = string | AgentPromptGuidanceEntry;

/** Opt-in command runtime families; future families extend this union. */
export type PluginCommandRuntimeCapability = "subagents" | "models" | "scheduledTurns";

export type OpenClawPluginCommandDefinition = {
  /** Command name without leading slash (e.g., "tts") */
  name: string;
  /**
   * Optional native-command aliases for slash/menu surfaces.
   * `default` applies to all native providers unless a provider-specific
   * override exists (for example `{ default: "talkvoice", teamChat: "voice2" }`).
   */
  nativeNames?: Partial<Record<string, string>> & { default?: string };
  /**
   * Optional native progress placeholder text for native command surfaces.
   * `default` applies to all native providers unless a provider-specific
   * override exists.
   */
  nativeProgressMessages?: Partial<Record<string, string>> & {
    default?: string;
  };
  /** Description shown in /help and command menus */
  description: string;
  /** Localized descriptions for native command surfaces that support them. */
  descriptionLocalizations?: Record<string, string>;
  /**
   * Optional channel ids this command belongs to.
   * Omit to keep the command available on every channel surface.
   */
  channels?: readonly string[];
  /** Optional system-prompt guidance for agents when this command is registered. */
  agentPromptGuidance?: readonly AgentPromptGuidance[];
  /** Whether this command accepts arguments */
  acceptsArgs?: boolean;
  /** Optional bounded presentation for clients that explicitly support it. */
  clientPresentation?: {
    /** Parsed invocation shape eligible for client handling. */
    when: "no-arguments";
    action: { kind: "device-pairing" };
  };
  /** Whether only authorized senders can use this command (default: true) */
  requireAuth?: boolean;
  /** Handler can resolve beside an active session run; continued agent work still acquires a turn. */
  activeRunSafe?: true | ((args: string) => boolean);
  /** Operator scopes required by gateway clients; command owners may satisfy this on chat surfaces. */
  requiredScopes?: OperatorScope[];
  /** Optional invocation capabilities; subagents requires a manifest contract and requireAuth: true. */
  runtimeCapabilities?: readonly PluginCommandRuntimeCapability[];
  /** Whether a trusted bundled handler needs owner status for subcommand-level authorization. */
  exposeSenderIsOwner?: boolean;
  /**
   * Allows a bundled plugin to claim a command name that is otherwise reserved
   * by core. External plugins cannot use this field.
   */
  ownership?: "plugin" | "reserved";
  handler: PluginCommandHandler;
};
