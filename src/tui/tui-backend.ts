import type {
  AgentsListResult,
  ApprovalDecision,
  CommandEntry,
  CommandsListParams,
  ModelChoice,
  QuestionGetResult,
  QuestionListResult,
  QuestionResolveParams,
  QuestionResolveResult,
  SessionsListParams,
  SessionsPatchParams,
  SessionsPatchResult,
  TaskSuggestion,
  TaskSuggestionsAcceptResult,
} from "../../packages/gateway-protocol/src/index.js";
import type { ChatHistoryParams } from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { SessionInfoDefaults } from "./tui-session-info.js";
import type { SessionInfo, TuiSessionRow } from "./tui-types.js";

export type TuiHistoryRequest = Pick<
  ChatHistoryParams,
  "sessionKey" | "agentId" | "limit" | "inputRunIds"
>;

export type ChatSendOptions = {
  sessionKey: string;
  agentId?: string;
  sessionId?: string | null;
  message: string;
  thinking?: string;
  deliver?: boolean;
  timeoutMs?: number;
  runId?: string;
};

export type TuiChatSendResult = {
  runId: string;
  status?: string;
};

export type TuiImageRequest = {
  sessionKey: string;
  agentId?: string;
  source: string;
  artifactId?: string;
  signal: AbortSignal;
};

export type TuiImageData = {
  data: string;
  mimeType: string;
};

export type TuiApprovalDecision = ApprovalDecision;

type TuiTaskSuggestionActionCapabilities = {
  canAccept: boolean;
  canDismiss: boolean;
};

export type TuiPluginApproval = {
  id: string;
  request: {
    title: string;
    description?: string | null;
    pluginId?: string | null;
    severity?: "info" | "warning" | "critical" | null;
    toolName?: string | null;
    allowedDecisions?: readonly TuiApprovalDecision[] | null;
    agentId?: string | null;
    sessionKey?: string | null;
  };
  createdAtMs: number;
  expiresAtMs: number;
};

type TuiGoalCommandOptions = {
  sessionKey: string;
  agentId?: string;
  command: string;
};

/** Event envelope delivered from Gateway or the embedded backend into the TUI. */
export type TuiEvent = {
  event: string;
  payload?: unknown;
  seq?: number;
};

/** Session-list payload rendered by session pickers and status surfaces. */
export type TuiSessionList = {
  ts: number;
  path: string;
  count: number;
  totalCount?: number;
  limitApplied?: number;
  hasMore?: boolean;
  defaults?: SessionInfoDefaults;
  sessions: TuiSessionRow[];
};

export type TuiSessionDescription = {
  session: TuiSessionList["sessions"][number] | null;
  defaults?: TuiSessionList["defaults"];
};

export type TuiAgentsList = AgentsListResult;

export type TuiModelChoice = Pick<
  ModelChoice,
  | "id"
  | "name"
  | "provider"
  | "contextWindow"
  | "reasoning"
  | "available"
  | "unavailableReason"
  | "recommended"
>;

export type TuiSessionMutationResult = {
  ok?: boolean;
  key?: string;
  entry?: SessionInfo & {
    sessionId?: string;
  };
  resolved?: {
    modelProvider?: string;
    model?: string;
    agentRuntime?: SessionInfo["agentRuntime"];
    thinkingLevel?: string;
    thinkingLevels?: SessionInfo["thinkingLevels"];
  };
};

export type TuiSessionCreateOptions = {
  key: string;
  agentId?: string;
  parentSessionKey?: string;
  succeedsParent?: boolean;
};

export type TuiRequestScope = {
  sessionKey: string;
  agentId?: string;
  runId?: string;
};

export type TuiModelCatalogScope = {
  agentId?: string;
  sessionKey?: string;
};

/** Minimal backend interface shared by Gateway and embedded local TUI modes. */
export type TuiBackend = {
  connection: {
    url: string;
    token?: string;
    password?: string;
  };
  onEvent?: (evt: TuiEvent) => void;
  onConnected?: () => void;
  onConnectError?: (error: Error) => void;
  onDisconnected?: (reason: string) => void;
  onGap?: (info: { expected: number; received: number }) => void;
  start: () => void;
  stop: () => void | Promise<void>;
  cancelPendingRequests?: (scope: TuiRequestScope) => void;
  subscribeSessionEvents?: () => Promise<unknown>;
  sendChat: (opts: ChatSendOptions) => Promise<TuiChatSendResult>;
  /** runId optional: omit for session-scoped abort (queued turns then active). */
  abortChat: (opts: {
    sessionKey: string;
    agentId?: string;
    runId?: string;
  }) => Promise<{ ok: boolean; aborted: boolean; runIds?: string[] }>;
  /**
   * Whole-session Stop (`/stop`): also ends earlier turns' subagents and side runs. A caller
   * who may not manage the session gets the turn-scoped Stop with `turnOnly`. Absent when the
   * backend has no session-wide Stop.
   */
  abortSession?: (opts: {
    sessionKey: string;
    agentId?: string;
  }) => Promise<{ ok: boolean; aborted: boolean; runIds?: string[]; turnOnly?: true }>;
  loadHistory: (opts: TuiHistoryRequest) => Promise<unknown>;
  loadImage?: (opts: TuiImageRequest) => Promise<TuiImageData>;
  listSessions: (opts?: SessionsListParams) => Promise<TuiSessionList>;
  describeSession: (
    opts: Pick<ChatSendOptions, "sessionKey" | "agentId">,
  ) => Promise<TuiSessionDescription>;
  listAgents: () => Promise<TuiAgentsList>;
  patchSession: (opts: SessionsPatchParams) => Promise<SessionsPatchResult>;
  createSession: (
    opts: TuiSessionCreateOptions,
    requestScope?: TuiRequestScope,
  ) => Promise<TuiSessionMutationResult>;
  resetSession: (
    key: string,
    reason?: "new" | "reset",
    opts?: { agentId?: string },
  ) => Promise<TuiSessionMutationResult>;
  getGatewayStatus: () => Promise<unknown>;
  listModels: (opts?: TuiModelCatalogScope) => Promise<TuiModelChoice[]>;
  getKnownModels?: (opts?: TuiModelCatalogScope) => TuiModelChoice[] | undefined;
  onModelsChanged?: (scope: TuiModelCatalogScope) => void;
  listCommands?: (opts?: CommandsListParams) => Promise<CommandEntry[]>;
  listPluginApprovals?: () => Promise<unknown>;
  resolvePluginApproval?: (id: string, decision: TuiApprovalDecision) => Promise<{ ok?: boolean }>;
  listQuestions?: () => Promise<QuestionListResult>;
  getQuestion?: (id: string) => Promise<QuestionGetResult>;
  resolveQuestion?: (params: QuestionResolveParams) => Promise<QuestionResolveResult>;
  getTaskSuggestionActionCapabilities?: () => TuiTaskSuggestionActionCapabilities;
  listTaskSuggestions?: () => Promise<TaskSuggestion[]>;
  acceptTaskSuggestion?: (taskId: string) => Promise<TaskSuggestionsAcceptResult>;
  dismissTaskSuggestion?: (taskId: string) => Promise<{ taskId: string; dismissed: boolean }>;
  runGoalCommand?: (
    opts: TuiGoalCommandOptions,
  ) => Promise<{ text: string; continuationPrompt?: string }>;
  runUsageCostCommand?: (opts: { sessionKey: string; agentId?: string }) => Promise<{
    text: string;
    signal?: AbortSignal;
    readUpdate?: (signal?: AbortSignal) => Promise<string | undefined>;
  }>;
};
