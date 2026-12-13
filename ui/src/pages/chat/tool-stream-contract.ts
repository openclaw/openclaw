import type { AgentEvent } from "../../../../packages/gateway-protocol/src/schema/agent.js";
import type { AgentActivityItem } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { WidgetInputPreview } from "../../../../src/shared/widget-input-preview.js";
// Leaf contract for the tool-stream lane: the host-state shape and event
// payload types shared by tool-stream, its status/preamble modules, and the
// chat state owners. Keep this module import-light so the lane stays acyclic.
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

export type ChatReasoning = {
  runId: string;
  items: ChatReasoningItem[];
};

type ChatReasoningItem = {
  itemId: string;
  text: string;
  startedAt: number;
  /** Durable IDs survive display reindexing; source ownership can differ from the client run. */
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
  /** Structured result details (e.g. edit diff) captured from the result event. */
  details?: unknown;
  /** Monotonic edit counts received while the tool arguments stream. */
  liveDiffStat?: DiffStat;
  widgetInputPreview?: WidgetInputPreview;
  /** Chat delta that was on screen immediately before this widget preview. */
  widgetLeadingTextSeq?: number;
  widgetInputClosed?: boolean;
  widgetInputCompleted?: boolean;
  isError?: boolean;
  exitCode?: number;
  /** True once a result event landed, even when the output text is empty. */
  resultReceived?: boolean;
  resultTimestamp?: number;
  startedAt: number;
  receivedAt: number;
  /** Live-only placement; durable invocation positions supersede this boundary. */
  afterUserSendId?: string;
  message: Record<string, unknown>;
  /** Accepted output changed since the existing immutable publication snapshot. */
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

export type CompactionStatus = {
  phase: "active" | "retrying" | "complete";
  runId: string | null;
  itemId?: string;
  /** The session-operation event's unique ID, not a reusable agent run ID. */
  manualOperation?: true;
  startedAt: number | null;
  completedAt: number | null;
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

export type WaitingApprovalStatus = {
  runId: string;
};

export type ToolStreamHost = {
  sessionKey: string;
  /** The pane admits optional output only after its synchronous renderer is ready. */
  inlineCommandPresentation?: import("./chat-inline-command-presentation.ts").InlineCommandDisclosurePolicy;
  settings?: { chatInlineCommands?: boolean };
  assistantAgentId?: string | null;
  agentsList?: UiSessionDefaultsHost["agentsList"];
  hello?: UiSessionDefaultsHost["hello"];
  chatRunId: string | null;
  workflowSkillRun?: { runId: string; sessionKey: string } | null;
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
  providerPolicyNotice?: ProviderPolicyNotice | null;
  compactionStatus?: CompactionStatus | null;
  compactionClearTimer?: number | null;
  fallbackStatus?: FallbackStatus | null;
  fallbackClearTimer?: number | null;
  toolStreamSyncTimer?: number | null;
  /** Monotonic time of the last publication; idle gaps count toward the next deadline. */
  toolStreamPublishedAt?: number;
  /** Pending publication includes membership or presentation beyond output text. */
  toolStreamStructureChanged?: boolean;
  knownAgentRunIds?: Set<string>;
  waitingApprovalStatuses?: Map<string, WaitingApprovalStatus>;
  waitingApprovalResolvedIds?: Set<string>;
  sessions: Pick<SessionCapability, "reconcileMutation">;
};

export type LiveToolStreamState = Pick<ToolStreamHost, "toolStreamById" | "toolStreamOrder">;

export type ToolStreamState = Pick<
  ToolStreamHost,
  | "toolStreamById"
  | "toolStreamOrder"
  | "chatToolMessages"
  | "chatStreamSegments"
  | "activityEventSeqById"
  | "workflowSkillRun"
  | "knownAgentRunIds"
  | "waitingApprovalStatuses"
  | "toolStreamPublishedAt"
  | "toolStreamSyncTimer"
  | "toolStreamStructureChanged"
>;
