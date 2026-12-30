import type { AgentEvent } from "../../../../packages/gateway-protocol/src/schema/agent.js";
import type { AgentActivityItem } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { ContextHandoffFact } from "../../../../src/shared/context-handoff-fact.js";
import type { WidgetInputPreview } from "../../../../src/shared/widget-input-preview.js";
import type {
  ChatGuardianNotice,
  ChatQueueItem,
  ChatStreamSegment,
  LiveToolOutput,
} from "../../lib/chat/chat-types.ts";
import type { DiffStat } from "../../lib/chat/tool-call-diff.ts";
import type { SessionCapability } from "../../lib/sessions/index.ts";
import type { UiSessionDefaultsHost } from "../../lib/sessions/session-key.ts";
import type { ChatRunStartupState } from "./chat-run-startup.ts";
import type { ProjectedContinuationSource } from "./chat-turn-boundary.ts";

export type ChatReasoning = {
  runId: string;
  items: ChatReasoningItem[];
};

type ChatReasoningItem = {
  itemId: string;
  text: string;
  startedAt: number;
  receipt?: { runId: string; messageId: string; persisted?: true };
};

export type AgentEventPayload = AgentEvent & {
  sessionKey?: string;
  agentId?: string;
};

export type ToolStreamEntry = {
  activity?: AgentActivityItem[];
  toolCallId: string;
  parentToolCallId?: string;
  runId: string;
  name: string;
  args?: unknown;
  output?: string;
  liveOutput?: LiveToolOutput;
  details?: unknown;
  liveDiffStat?: DiffStat;
  widgetInputPreview?: WidgetInputPreview;
  widgetLeadingTextSeq?: number;
  widgetInputClosed?: boolean;
  widgetInputCompleted?: boolean;
  isError?: boolean;
  exitCode?: number;
  resultReceived?: boolean;
  retainedAfterSend?: true;
  resultTimestamp?: number;
  startedAt: number;
  receivedAt: number;
  afterUserSendId?: string;
  message: Record<string, unknown>;
  messageDirty?: boolean;
};

export type RunOutputUsage = { outputTokens: number | null; seq: number };

export type ProviderPolicyNotice = {
  runId: string;
  seq: number;
  state: "buffering" | "blocked" | "fallback" | "escalated" | "unavailable";
  model?: string;
  fallbackModel?: string;
};

export function isProviderPolicyError(notice: ProviderPolicyNotice | null | undefined) {
  return notice?.state === "blocked" || notice?.state === "unavailable";
}

export type CompactionStatus = {
  phase: "active" | "retrying" | "complete";
  runId: string | null;
  itemId?: string;
  manualOperation?: true;
  startedAt: number | null;
  completedAt: number | null;
};

/** The switch view the run's request was sent, until a saved reply records it. */
export type ChatContextHandoff = ContextHandoffFact & {
  runId: string;
  sentAt: number;
  reason?: string;
};

export type FallbackStatus = {
  requestedFastMode?: import("../../api/types.ts").FastMode;
  phase?: "active" | "cleared";
  selected: string;
  active: string;
  previous?: string;
  reason?: string;
  attempts: string[];
  occurredAt: number;
};

export type ChatRunContinuation = {
  runId: string;
  source: ProjectedContinuationSource;
  startedAt: number;
};

export type WaitingApprovalStatus = {
  runId: string;
  observedInSnapshot?: true;
};

export type ToolStreamHost = {
  sessionKey: string;
  inlineCommandPresentation?: import("./chat-inline-command-presentation.ts").InlineCommandDisclosurePolicy;
  settings?: { chatInlineCommands?: boolean };
  assistantAgentId?: string | null;
  agentsList?: UiSessionDefaultsHost["agentsList"];
  hello?: UiSessionDefaultsHost["hello"];
  chatRunId: string | null;
  chatBackgroundReadyRunId?: string;
  chatQueue?: readonly ChatQueueItem[];
  chatMessages?: unknown[];
  chatRunUsageById?: Map<string, RunOutputUsage>;
  chatStream: string | null;
  chatStreamStartedAt: number | null;
  chatReasoning?: ChatReasoning | null;
  chatRunStartup?: ChatRunStartupState | null;
  chatStreamSegments: ChatStreamSegment[];
  toolStreamById: Map<string, ToolStreamEntry>;
  toolStreamOrder: string[];
  activityEventSeqById?: Map<string, number>;
  chatToolMessages: Record<string, unknown>[];
  guardianNotices?: ChatGuardianNotice[];
  pendingHistoryNotice?: ChatGuardianNotice | null;
  providerPolicyNotice?: ProviderPolicyNotice | null;
  compactionStatus?: CompactionStatus | null;
  compactionClearTimer?: number | null;
  fallbackStatus?: FallbackStatus | null;
  fallbackClearTimer?: number | null;
  chatContextHandoff?: ChatContextHandoff | null;
  chatRunContinuation?: ChatRunContinuation | null;
  toolStreamSyncTimer?: number | null;
  toolStreamPublishedAt?: number;
  toolStreamStructureChanged?: boolean;
  knownAgentRunIds?: Set<string>;
  waitingApprovalStatuses?: Map<string, WaitingApprovalStatus>;
  waitingApprovalResolvedIds?: Set<string>;
  sessions: Pick<SessionCapability, "reconcileMutation">;
};

export type LiveToolStreamState = Pick<ToolStreamHost, "toolStreamById" | "toolStreamOrder">;

export type ToolStreamState = Pick<
  ToolStreamHost,
  | "chatBackgroundReadyRunId"
  | "toolStreamById"
  | "toolStreamOrder"
  | "chatToolMessages"
  | "chatStreamSegments"
  | "activityEventSeqById"
  | "knownAgentRunIds"
  | "waitingApprovalStatuses"
  | "toolStreamPublishedAt"
  | "toolStreamSyncTimer"
  | "toolStreamStructureChanged"
>;
