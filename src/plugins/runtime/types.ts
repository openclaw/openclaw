import type { MentionPluginPage } from "../../../packages/gateway-protocol/src/schema/human-mentions.js";
import type { NodePluginToolDescriptor } from "../../../packages/gateway-protocol/src/schema/nodes.js";
import type { AgentWaitResult } from "../../agents/run-wait.types.js";
import type { SessionPendingInputReceipt } from "../../config/sessions/session-history-read.types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { OperatorScope } from "../../gateway/operator-scopes.js";
import type { PluginNotificationInput } from "./notification.types.js";
import type { LlmCompleteUsage } from "./runtime-llm.types.js";
import type { PluginRuntimeCore, RuntimeLogger } from "./types-core.js";
import type { NativeSubagentRuntime } from "./types-native-subagent.js";
import type {
  RuntimeSessionFactsResult,
  RuntimeSessionFactsSelection,
  RuntimeSessionFactsSelectionResult,
} from "./types-session-facts.js";

export type { RuntimeLogger };

type PluginRuntimeChannel = import("./types-channel.js").PluginRuntimeChannel;

type SubagentRunParams = {
  assertCurrent?: () => void;
  sessionKey: string;
  message: string;
  disableTools?: boolean;
  toolsAlsoAllow?: string[];
  provider?: string;
  model?: string;
  extraSystemPrompt?: string;
  promptMode?: "minimal";
  lane?: string;
  lightContext?: boolean;
  deliver?: boolean;
  completionDelivery?: "current-requester";
  idempotencyKey?: string;
  cwd?: string;
};

type SubagentCompleteParams = {
  agentId: string;
  message: string;
  extraSystemPrompt?: string;
  model?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type SubagentForkedTurnSource = {
  sessionId: string;
  lifecycleRevision: string | null;
};

type SubagentForkedTurnOutcome = {
  runId: string;
  readOnly?: boolean;
  source?: SubagentForkedTurnSource;
  /** The model the fork ran on. */
  model?: { provider: string; model: string };
  /**
   * Set when the fork ran on the agent's default model because the chat's model runs only in a
   * plugin agent runtime.
   */
  fallback?: "runtime-only-chat-model";
} & ({ ok: true; text?: string } | { ok: false; error: unknown; cancelled: boolean });

export type SubagentForkedTurnParams<T> = {
  sessionKey: string;
  readOnly?: boolean;
  through?: { sessionId: string; entryId: string };
  prompt: string;
  tools: readonly string[];
  provider?: string;
  model?: string;
  runId?: string;
  timeoutMs?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  onSettled: (outcome: SubagentForkedTurnOutcome) => Promise<T> | T;
};

export type SubagentForkedTurnResult<T> =
  | { status: "settled"; runId: string; value: T }
  | { status: "refused"; reason: "tool_policy" };

type PluginManagedWorktree = {
  id: string;
  path: string;
  branch: string;
};

type SubagentRunResult = {
  runId: string;
  sessionKey?: string;
  runtime?: {
    harness: string;
    provider: string;
    model: string;
  };
};

type SubagentWaitParams = {
  runId: string;
  timeoutMs?: number;
};

type SubagentGetSessionMessagesParams = {
  sessionKey: string;
  limit?: number;
  inputRunIds?: string[];
};

type SubagentGetSessionMessagesResult = {
  messages: unknown[];
  inputReceipts?: SessionPendingInputReceipt[];
};

type SubagentDeleteSessionParams = {
  sessionKey: string;
  deleteTranscript?: boolean;
};

type RuntimeNodeListParams = {
  connected?: boolean;
};

type RuntimeNodeListResult = {
  nodes: Array<{
    nodeId: string;
    displayName?: string;
    platform?: string;
    clientId?: string;
    remoteIp?: string;
    connected?: boolean;
    connectedAtMs?: number;
    lastSeenAtMs?: number;
    caps?: string[];
    commands?: string[];
    gatewayLocal?: boolean;
    invocableCommands?: string[];
    nodePluginTools?: NodePluginToolDescriptor[];
  }>;
};

type RuntimeNodeInvokeParams = {
  nodeId: string;
  command: string;
  params?: unknown;
  timeoutMs?: number;
  idempotencyKey?: string;
  sessionKey?: string;
  signal?: AbortSignal;
  assertCurrent?: () => void;
  scopes?: OperatorScope[];
};

type RuntimeNodeDuplexChannel = {
  send: (message: Uint8Array) => Promise<void>;
  onMessage: (listener: (message: Uint8Array) => void | Promise<void>) => () => void;
  closed: Promise<unknown>;
  close: () => void;
};

export type RuntimeGatewayRequestOptions = {
  completionOwner?: "caller";
  timeoutMs?: number;
  signal?: AbortSignal;
  scopes?: OperatorScope[];
  sessionDeliveryGeneration?: {
    sessionKey: string;
    sessionId: string;
    lifecycleRevision?: string;
  };
};

export type RuntimeAgentMessage = {
  sessionKey: string;
  agentId?: string;
  text: string;
  mentions?: ReadonlyArray<{ profileId: string; start: number; end: number }>;
  idempotencyKey: string;
};

export type RuntimeAgentMessageResult = { messageId: string; replayed: boolean };

export type PluginRuntime = PluginRuntimeCore & {
  gateway: {
    isAvailable: () => Promise<boolean>;
    request: <T = unknown>(
      method: string,
      params?: Record<string, unknown>,
      options?: RuntimeGatewayRequestOptions,
    ) => Promise<T>;
    openPluginPanel: (params: {
      panelId: string;
      sessionKey: string;
      agentId?: string;
    }) => Promise<{ ok: true }>;
    readSessionFacts: (params: {
      sessionKeys: readonly string[];
      confirmAbsence?: boolean;
    }) => Promise<RuntimeSessionFactsResult>;
    withSessionFacts: <T>(
      select: RuntimeSessionFactsSelection,
      run: (snapshot: RuntimeSessionFactsSelectionResult) => Promise<T>,
    ) => Promise<T>;
    appendAgentMessage: (params: RuntimeAgentMessage) => Promise<RuntimeAgentMessageResult>;
    notifyPage: (params: {
      sessionKey: string;
      agentId?: string;
      profileId: string;
      page: Omit<MentionPluginPage, "pluginId">;
      idempotencyKey: string;
    }) => Promise<RuntimeAgentMessageResult>;
    publishNotification?: (params: PluginNotificationInput) => Promise<{ alerted: boolean }>;
    clearNotification?: (params: { key: string }) => Promise<void>;
    subscribeSessionChanges: (
      listener: (event: { agentId: string; sessionKey: string; factsInvalidated?: string }) => void,
    ) => () => void;
    withUserProfileIdentity?: <T>(
      params: {
        profileId: string;
        emails: readonly string[];
        githubAccountIds?: readonly number[];
      },
      run: (assertCurrent: () => void) => Promise<T>,
    ) => Promise<T>;
    resolveGitHubAccount?: (params: { login: string; signal?: AbortSignal }) => Promise<
      | { accountId: number; login: string; error?: never }
      | {
          error: {
            statusCode: number;
            message: string;
            retryAtMs?: number;
            credentialConfigured: boolean;
          };
        }
    >;
  };
  subagent: {
    native?: NativeSubagentRuntime;
    complete: (params: SubagentCompleteParams) => Promise<{ text: string }>;
    forkSession: (params: {
      sessionKey: string;
      message: string;
      signal?: AbortSignal;
      timeoutMs?: number;
    }) => Promise<{ text: string; usage?: LlmCompleteUsage }>;
    runForkedTurn: <T>(params: SubagentForkedTurnParams<T>) => Promise<SubagentForkedTurnResult<T>>;
    run: (params: SubagentRunParams) => Promise<SubagentRunResult>;
    getCurrentExecution?: (params: {
      sessionKey: string;
      sessionId: string;
      lifecycleRevision: string | null;
      taskRunId: string;
    }) => Promise<{ runId: string; generation: number } | null>;
    waitForRun: (params: SubagentWaitParams) => Promise<AgentWaitResult>;
    getSessionMessages: (
      params: SubagentGetSessionMessagesParams,
    ) => Promise<SubagentGetSessionMessagesResult>;
    deleteSession: (params: SubagentDeleteSessionParams) => Promise<void>;
  };
  nodes: {
    list: (params?: RuntimeNodeListParams) => Promise<RuntimeNodeListResult>;
    invoke: (params: RuntimeNodeInvokeParams) => Promise<unknown>;
    openDuplex: (
      params: RuntimeNodeInvokeParams & {
        maxMessageBytes?: number;
        maxOutstandingDeliveryBytes?: number;
      },
    ) => Promise<RuntimeNodeDuplexChannel>;
  };
  sandbox: {
    resolveWorkspaceAuthority: (params: {
      config: OpenClawConfig;
      agentId?: string;
      storePath?: string;
      confinedToolNames?: readonly string[];
      requiredToolNames?: readonly string[];
      modelProvider?: string;
      modelId?: string;
      sessionKey: string;
    }) => {
      sandboxed: boolean;
      workspaceAccess: "none" | "ro" | "rw";
      confinementError?: string;
    };
    prepareWorkspaceAuthority: (
      params: Parameters<PluginRuntime["sandbox"]["resolveWorkspaceAuthority"]>[0] & {
        workspaceDir: string;
      },
    ) => Promise<ReturnType<PluginRuntime["sandbox"]["resolveWorkspaceAuthority"]>>;
  };
  worktrees: {
    resolveCheckoutRoot: (params: { path: string }) => Promise<string | undefined>;
    hasSelfContainedCheckoutMetadata?: (params: { path: string }) => Promise<boolean>;
    create: (params: {
      repoRoot: string;
      name: string;
      baseRef?: string;
      ownerKind: "workboard";
      ownerId: string;
      commitGuard?: () => void;
    }) => Promise<PluginManagedWorktree>;
    release: (params: { path: string }) => Promise<void>;
    removeIfLossless: (params: {
      path: string;
      ownerKind: "workboard";
      ownerId: string;
    }) => Promise<boolean>;
  };
  skills: {
    readUsage: (params: { skillFiles: readonly string[] }) => Promise<{
      tracked: boolean;
      usage: ReadonlyMap<string, { useCount: number; lastUsedAtMs: number }>;
    }>;
    recordUsed: (params: {
      skillFile: string;
      skillName: string;
      skillSource?: "bundled" | "workspace";
    }) => boolean;
  };
  channel: PluginRuntimeChannel;
};

export type CreatePluginRuntimeOptions = {
  dispatchReplyFromConfig?: PluginRuntime["channel"]["reply"]["dispatchReplyFromConfig"];
  gateway?: PluginRuntime["gateway"];
  hooks?: PluginRuntime["hooks"];
  subagent?: PluginRuntime["subagent"];
  nodes?: PluginRuntime["nodes"];
  modelAuth?: PluginRuntime["modelAuth"];
  modelConfig?: PluginRuntime["modelConfig"];
  allowGatewaySubagentBinding?: boolean;
};

export type PluginRuntimeBase = Pick<
  PluginRuntime,
  "capabilities" | "config" | "llm" | "state" | "system"
>;

export type PluginRuntimeFactory = (
  options?: CreatePluginRuntimeOptions,
  base?: PluginRuntimeBase,
) => PluginRuntime;
