import type { GatewayBrowserClient, GatewayHelloOk } from "../../api/gateway.ts";
import type { AgentsListResult, GatewaySessionRow, SessionBranch } from "../../api/types.ts";
import type { ApplicationChatSubmissions } from "../../app/chat-submissions.ts";
import type { ApplicationConfigCapability } from "../../app/config.ts";
import type { ExecApprovalRequest } from "../../app/exec-approval.ts";
import type { ApplicationOverlays } from "../../app/overlays-types.ts";
import type { AuthenticatedUser } from "../../app/user-profile.ts";
import type { ChatAttachment, ChatQueueItem, ChatReplyTarget } from "../../lib/chat/chat-types.ts";
import type { SessionCapability, SessionMessageSubscription } from "../../lib/sessions/index.ts";
import type { ChatErrorState } from "./chat-error-state.ts";
import type {
  ChatHistoryCursor,
  ChatHistoryPagination,
  ChatTranscriptReaderSnapshot,
} from "./chat-history-pagination.ts";
import type { ChatPendingInputView } from "./chat-pending-inputs.types.ts";
import type { ChatRunStartupState } from "./chat-run-startup.ts";
import type { ChatDraftWithRecall } from "./input-history.ts";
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
  gatewayWorkPaused?: boolean;
  chatSubmissions?: ApplicationChatSubmissions;
  reconcileApprovalTerminals?: ApplicationOverlays["reconcileApprovalTerminals"];
  hasPendingInitialTurn?: (sessionKey: string) => boolean;
  isRouteSessionPending?: () => boolean;
  connectionEpoch: number;
  mediaPolicyEpoch?: number;
  currentSessionId?: string | null;
  reconnectResumeSessionId?: string | null;
  chatLoading: boolean;
  chatHistoryPagination: ChatHistoryPagination;
  chatMessages: unknown[];
  chatPendingInputs?: ChatPendingInputView;
  chatMessagesBySession?: ChatMessageCache;
  chatHistoryCursor?: ChatHistoryCursor;
  chatDisplayedLeafEntryId?: string | null;
  chatVerboseLevel: string | null;
  chatQueueModeOverride?: GatewaySessionRow["queueMode"];
  chatEffectiveQueueMode?: GatewaySessionRow["effectiveQueueMode"];
  chatSending: boolean;
  chatAttachments: ChatAttachment[];
  chatQueue: ChatQueueItem[];
  chatRunId: string | null;
  chatRunLifecycleGeneration?: number;
  chatRunUsageById?: Map<string, RunOutputUsage>;
  providerPolicyNotice?: ProviderPolicyNotice | null;
  chatStream: string | null;
  chatStreamStartedAt: number | null;
  chatReasoning?: ChatReasoning | null;
  chatRunStartup?: ChatRunStartupState | null;
  lastError: string | null;
  chatError?: string | null;
  chatRunError?: ChatRunError | null;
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
  transcriptLoadingChanged?: () => void;
  /** Release dormant derived sources synchronously at canonical body retirement. */
  transcriptMessagesRetired?: (messages: readonly unknown[]) => void;
  readTranscriptReaderSnapshot?: () => ChatTranscriptReaderSnapshot | null;
  beforeHistoryTailRestore?: () => void;
  historyRecoveryChanged?: () => void;
} & ToolStreamState &
  ChatDraftWithRecall;
