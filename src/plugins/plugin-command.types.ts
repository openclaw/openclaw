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
  agentHarnessId?: string;
  channel?: string;
};

export type PluginCommandContext = {
  senderId?: string;
  channel: string;
  channelId?: ChannelId;
  isAuthorizedSender: boolean;
  senderIsOwner?: boolean;
  assertOwnerCurrent?: () => void;
  gatewayClientScopes?: string[];
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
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
  args?: string;
  commandBody: string;
  config: OpenClawConfig;
  from?: string;
  to?: string;
  accountId?: string;
  messageThreadId?: string | number;
  threadParentId?: string;
  diagnosticsSessions?: PluginCommandDiagnosticsSession[];
  runtimeContext?: {
    devicePairingV1?: PluginCommandDevicePairingV1;
    models?: PluginRequesterModels;
    llm?: Pick<import("./runtime/types-core.js").PluginRuntimeCore["llm"], "complete">;
    subagents?: import("./runtime/types-native-subagent.js").NativeSubagentRuntime;
    scheduledTurns?: import("./runtime/types-scheduled-turns.js").PluginCommandScheduledTurns;
    setPermissionModeV1?: (request: {
      permissionMode: "read-only" | "guarded" | "workspace" | "full" | null;
    }) => Promise<void>;
    withIdleSession?: <T>(run: (assertCurrent: () => void) => Promise<T>) => Promise<T>;
    compactCurrent?: () => Promise<{
      compacted: boolean;
      reason?: string;
      tokensBefore?: number;
      tokensAfter?: number;
    }>;
  };
  diagnosticsUploadApproved?: boolean;
  diagnosticsPreviewOnly?: boolean;
  diagnosticsPrivateRouted?: boolean;
  requestConversationBinding: (
    params?: PluginConversationBindingRequestParams,
  ) => Promise<PluginConversationBindingRequestResult>;
  detachConversationBinding: () => Promise<{ removed: boolean }>;
  getCurrentConversationBinding: () => Promise<PluginConversationBinding | null>;
};

export type PluginCommandResult = ReplyPayload & {
  continueAgent?: boolean | { prompt: string };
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

export type PluginCommandRuntimeCapability = "subagents" | "models" | "scheduledTurns";

export type OpenClawPluginCommandDefinition = {
  name: string;
  nativeNames?: Partial<Record<string, string>> & { default?: string };
  nativeProgressMessages?: Partial<Record<string, string>> & {
    default?: string;
  };
  description: string;
  descriptionLocalizations?: Record<string, string>;
  channels?: readonly string[];
  agentPromptGuidance?: readonly AgentPromptGuidance[];
  acceptsArgs?: boolean;
  clientPresentation?: {
    when: "no-arguments";
    action: { kind: "device-pairing" };
  };
  requireAuth?: boolean;
  activeRunSafe?: true | ((args: string) => boolean);
  requiredScopes?: OperatorScope[];
  runtimeCapabilities?: readonly PluginCommandRuntimeCapability[];
  exposeSenderIsOwner?: boolean;
  ownership?: "plugin" | "reserved";
  handler: PluginCommandHandler;
};
