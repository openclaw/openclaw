import type { FastMode } from "@openclaw/normalization-core/string-coerce";
import type { SessionProjectionState } from "../../packages/gateway-client/src/session-projection.js";
import type { AgentSummary as GatewayAgentSummary } from "../../packages/gateway-protocol/src/schema/agents-models-skills.js";
import type { QueueMode } from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { SessionRunStatus } from "../../packages/gateway-protocol/src/schema/sessions-row.js";
import type { SessionEntry, SessionGoal } from "../config/sessions/types.js";
import type { SessionScope } from "../config/types.base.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { GatewayAgentRuntime } from "../shared/session-types.js";
import type { TuiPendingSubmit } from "./tui-submit-state.js";

export type TuiBoundGateway = {
  url: string;
  configuredRemote?: boolean;
  token?: string;
  password?: string;
  tlsFingerprint?: string;
};

export type TuiOptions = {
  local?: boolean;
  url?: string;
  token?: string;
  password?: string;
  tlsFingerprint?: string;
  session?: string;
  deliver?: boolean;
  screenReader?: boolean;
  thinking?: string;
  timeoutMs?: number;
  historyLimit?: number;
  message?: string;
  initialMessageTimeoutMs?: number;
};

export type TuiGatewayConnectionOptions = Pick<
  TuiOptions,
  "url" | "token" | "password" | "tlsFingerprint"
> & {
  config?: OpenClawConfig;
  allowConfiguredAuthForExactTarget?: boolean;
  suppressEnvAuthFallback?: boolean;
};

export type TuiResult = {
  exitReason: "exit" | "return-to-system-agent";
  systemAgentMessage?: string;
};

export type TuiHistoryRunOutcome =
  | { state: "active"; runId: string }
  | { state: "completed" | "interrupted" }
  | { state: "failed"; errorMessage: string };

export type TuiHistoryRecovery = {
  result: Promise<TuiHistoryLoadResult>;
  readSignal?: AbortSignal;
  followUp?: Promise<TuiHistoryLoadResult>;
};

export type TuiHistoryLoadResult =
  | { loaded: true; runOutcome: TuiHistoryRunOutcome; activeRunIds?: string[] }
  | { loaded: false; retrying?: boolean; superseded?: boolean };

export type ChatEvent = {
  runId: string;
  sessionKey: string;
  agentId?: string;
  seq?: number;
  state: "delta" | "final" | "aborted" | "error";
  message?: unknown;
  deltaText?: string;
  replace?: boolean;
  errorMessage?: string;
  stopReason?: string;
  localModelMayStillBeFinishing?: boolean;
};

export type BtwEvent = {
  kind: "btw";
  runId?: string;
  sessionKey?: string;
  agentId?: string;
  question: string;
  text: string;
  isError?: boolean;
  seq?: number;
  ts?: number;
};

export type SessionChangedEvent = {
  session?: TuiSessionRow;
  sessionKey?: string;
  agentId?: string;
  reason?: string;
  phase?: string;
  runId?: string;
  clientRunId?: string;
  sessionId?: string;
  updatedAt?: number | null;
  activeRunIds?: string[] | null;
};

export type SessionMessageEvent = {
  sessionKey?: string;
  agentId?: string;
  sessionId?: string;
  updatedAt?: number | null;
  clientRunId?: string;
  message?: unknown;
  messageId?: string;
  messageSeq?: number;
  session?: TuiSessionRow;
};

export type AgentEvent = {
  runId: string;
  stream: string;
  data?: Record<string, unknown>;
  sessionKey?: string;
  agentId?: string;
};

type ResponseUsageMode = "on" | "off" | "tokens" | "full";

export type TuiBusyEnterMode = "auto" | "steer" | "queue";

export type SessionInfo = {
  thinkingLevel?: string;
  thinkingLevels?: Array<{ id: string; label: string }>;
  fastMode?: FastMode;
  verboseLevel?: string;
  traceLevel?: string;
  reasoningLevel?: string;
  effectiveQueueMode?: QueueMode;
  model?: string;
  modelProvider?: string;
  agentRuntime?: GatewayAgentRuntime;
  contextTokens?: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  totalTokens?: number | null;
  totalTokensFresh?: boolean;
  goal?: SessionGoal;
  responseUsage?: ResponseUsageMode;
  effectiveResponseUsage?: ResponseUsageMode;
  updatedAt?: number | null;
  displayName?: string;
};

export type TuiSessionRow = Omit<SessionInfo, "effectiveResponseUsage"> & {
  key: string;
  sessionId?: string;
  lifecycleRevision?: string;
  status?: SessionRunStatus;
  hasActiveRun?: boolean;
  hasActiveSubagentRun?: boolean;
  archived?: boolean;
  incognito?: boolean;
  sendPolicy?: string;
  label?: string;
  provider?: string;
  groupChannel?: string;
  space?: string;
  subject?: string;
  chatType?: string;
  origin?: {
    label?: string;
    provider?: string;
    surface?: string;
  };
  lastChannel?: string;
  lastProvider?: string;
  lastTo?: string;
  lastAccountId?: string;
  derivedTitle?: string;
  lastMessagePreview?: string;
};

export type { SessionScope } from "../config/types.base.js";

type AgentSummary = Pick<GatewayAgentSummary, "id" | "kind" | "name">;

export type GatewayStatusSummary = {
  runtimeVersion?: string | null;
  linkChannel?: {
    id?: string;
    label?: string;
    linked?: boolean;
    authAgeMs?: number | null;
  };
  heartbeat?: {
    defaultAgentId?: string;
    agents?: Array<{
      agentId?: string;
      enabled?: boolean;
      every?: string;
      everyMs?: number | null;
    }>;
  };
  channelSummary?: string[];
  queuedSystemEvents?: string[];
  sessions?: {
    paths?: string[];
    count?: number;
    defaults?: { model?: string | null; contextTokens?: number | null };
    recent?: Array<{
      agentId?: string;
      key: string;
      kind?: string;
      updatedAt?: number | null;
      age?: number | null;
      model?: string | null;
      totalTokens?: number | null;
      contextTokens?: number | null;
      remainingTokens?: number | null;
      percentUsed?: number | null;
      flags?: string[];
    }>;
  };
};

export type TuiStateAccess = {
  agentDefaultId: string;
  sessionMainKey: string;
  sessionScope: SessionScope;
  agents: AgentSummary[];
  currentAgentId: string;
  currentSessionKey: string;
  currentSessionId: string | null;
  sessionGeneration?: number;
  readonly sessionOccurrence?: Pick<SessionEntry, "sessionId" | "lifecycleRevision">;
  readonly sessionGenerationSignal?: AbortSignal;
  sessionProjection?: SessionProjectionState;
  liveTerminalErrors?: ReadonlyMap<string, string>;
  activeChatRunId: string | null;
  pendingSubmit: TuiPendingSubmit | null;
  historyLoaded: boolean;
  sessionInfo: SessionInfo;
  initialSessionApplied: boolean;
  isConnected: boolean;
  autoMessageSent: boolean;
  toolsExpanded: boolean;
  showThinking: boolean;
  emojiShortcodesEnabled?: boolean;
  busyEnterMode?: TuiBusyEnterMode;
  connectionStatus: string;
  activityStatus: string;
  statusTimeout: ReturnType<typeof setTimeout> | null;
  lastCtrlCAt: number;
};
