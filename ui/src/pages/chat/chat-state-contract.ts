import type { GatewayBrowserClient, GatewayHelloOk } from "../../api/gateway.ts";
import type { AgentsListResult, GatewaySessionRow, SessionBranch } from "../../api/types.ts";
import type { ApplicationChatSubmissions } from "../../app/chat-submissions.ts";
import type { ApplicationConfigCapability } from "../../app/config.ts";
import type { ExecApprovalRequest } from "../../app/exec-approval.ts";
import type { ApplicationOverlays } from "../../app/overlays-types.ts";
import type { AuthenticatedUser } from "../../app/user-profile.ts";
import type {
  ChatAttachment,
  ChatQueueItem,
  ChatReplyTarget,
  HumanMention,
} from "../../lib/chat/chat-types.ts";
import type { SessionCapability, SessionMessageSubscription } from "../../lib/sessions/index.ts";
import type { ChatErrorState } from "./chat-error-state.ts";
import type {
  ChatHistoryCursor,
  ChatHistoryPagination,
  ChatTranscriptReaderSnapshot,
} from "./chat-history-pagination.ts";
import type { ChatPendingInputView } from "./chat-pending-inputs.types.ts";
import type { ChatRunStartupState } from "./chat-run-startup.ts";
import type { ChatRunError, LocalTerminalReconcile } from "./run-lifecycle.ts";
import type { ChatMessageCache } from "./session-message-cache.ts";
import type { StreamCausalBoundaryState } from "./stream-causal-boundary.ts";
import type {
  ChatReasoning,
  ToolStreamState,
  ProviderPolicyNotice,
  RunOutputUsage,
} from "./tool-stream-contract.ts";

type ChatAgentsListSnapshot = Partial<Omit<AgentsListResult, "agents">> & {
  agents?: AgentsListResult["agents"];
};

export type ChatHistorySessions = Pick<SessionCapability, "captureReconcile">;

export type ChatHistoryHost = ChatState & {
  sessions: ChatHistorySessions & Pick<SessionCapability, "reconcileMutation">;
};

export type SessionApprovalReplayState = {
  client: GatewayBrowserClient | null;
  connectionEpoch: number;
  sessionKey: string;
  agentId?: string;
  complete: boolean;
};

export type ChatState = StreamCausalBoundaryState & {
  rememberHistoryCapacityError: ChatErrorState["rememberHistoryCapacityError"];
  clearHistoryCapacityError: ChatErrorState["clearHistoryCapacityError"];
  inlineCommandPresentation?: import("./chat-inline-command-presentation.ts").InlineCommandDisclosurePolicy;
  uploadConfig?: ApplicationConfigCapability;
  client: GatewayBrowserClient | null;
  connected: boolean;
  /** Gateway admission can pause while the transport still owns in-flight results. */
  gatewayWorkPaused?: boolean;
  chatSubmissions?: ApplicationChatSubmissions;
  reconcileApprovalTerminals?: ApplicationOverlays["reconcileApprovalTerminals"];
  hasPendingInitialTurn?: (sessionKey: string) => boolean;
  isRouteSessionPending?: () => boolean;
  /** Monotonic owner epoch; reconnects can reuse the same client object. */
  connectionEpoch: number;
  /** Config changes retire preview tickets even when session permissions stay inherited. */
  mediaPolicyEpoch?: number;
  sessionKey: string;
  currentSessionId?: string | null;
  reconnectResumeSessionId?: string | null;
  chatLoading: boolean;
  chatHistoryPagination: ChatHistoryPagination;
  chatMessages: unknown[];
  chatPendingInputs?: ChatPendingInputView;
  chatMessagesBySession?: ChatMessageCache;
  chatHistoryCursor?: ChatHistoryCursor;
  /** Active leaf of the history snapshot currently rendered by this pane. */
  chatDisplayedLeafEntryId?: string | null;
  chatVerboseLevel: string | null;
  /** Pane-owned explicit session queue override from the latest history response. */
  chatQueueModeOverride?: GatewaySessionRow["queueMode"];
  /** Pane-owned effective queue mode from this session's latest history response. */
  chatEffectiveQueueMode?: GatewaySessionRow["effectiveQueueMode"];
  chatSending: boolean;
  chatMessage: string;
  chatMentions?: readonly HumanMention[];
  chatAttachments: ChatAttachment[];
  chatQueue: ChatQueueItem[];
  chatRunId: string | null;
  /** Monotonic count of locally owned runs cleared by terminal reconciliation. */
  chatRunLifecycleGeneration?: number;
  /** True when the active run was recovered from the embedded-run registry and
   * Stop must use the session-owned abort path (sessions.abort), not chat.abort. */
  chatRunSessionAbortable?: boolean;
  chatRunUsageById?: Map<string, RunOutputUsage>;
  providerPolicyNotice?: ProviderPolicyNotice | null;
  /** Producer-cumulative text; visible tails derive from the segment baseline. */
  chatStream: string | null;
  /** Identified assistant item at the tail of the current cumulative stream. */
  chatStreamStartedAt: number | null;
  chatReasoning?: ChatReasoning | null;
  chatRunStartup?: ChatRunStartupState | null;
  lastError: string | null;
  chatError?: string | null;
  chatRunError?: ChatRunError | null;
  /** Run whose failure the operator dismissed; reloads must not resurrect it. */
  chatDismissedRunErrorId?: string | null;
  lastLocalTerminalReconcile?: LocalTerminalReconcile | null;
  chatReplyTarget?: ChatReplyTarget | null;
  agentsError?: string | null;
  resetChatInputHistoryNavigation?: () => void;
  assistantAgentId?: string | null;
  agentsList?: ChatAgentsListSnapshot | null;
  agentsSelectedId?: string | null;
  hello: GatewayHelloOk | null;
  selfUser?: AuthenticatedUser | null;
  canvasPluginSurfaceUrl?: string | null;
  settings?: {
    chatPersistCommentary?: boolean;
    chatInlineCommands?: boolean;
    gatewayUrl?: string | null;
  };
  sessions?: Partial<SessionCapability>;
  chatSessionMessageSubscriptionRequestedKey?: string | null;
  chatSessionMessageSubscription?: SessionMessageSubscription | null;
  chatSessionApprovalQueue?: ExecApprovalRequest[];
  chatSessionApprovalReplay?: SessionApprovalReplayState;
  chatBranches?: SessionBranch[];
  chatBranchesSessionKey?: string | null;
  chatBranchesConnectionEpoch?: number | null;
  /** Reports transcript loading edges; see CHAT_TRANSCRIPT_LOADING_CHANGED_EVENT. */
  transcriptLoadingChanged?: () => void;
  /** Release dormant derived sources synchronously at canonical body retirement. */
  transcriptMessagesRetired?: (messages: readonly unknown[]) => void;
  readTranscriptReaderSnapshot?: () => ChatTranscriptReaderSnapshot | null;
  beforeHistoryTailRestore?: () => void;
  /** Reports transient read recovery to the shell connection indicator. */
  historyRecoveryChanged?: () => void;
} & ToolStreamState;
