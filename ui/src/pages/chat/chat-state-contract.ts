import type {
  ChatInputReceipts,
  ChatPendingInputsPage,
} from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { GatewayBrowserClient, GatewayHelloOk } from "../../api/gateway.ts";
import type { AgentsListResult, GatewaySessionRow, SessionBranch } from "../../api/types.ts";
import type { ApplicationChatSubmissions } from "../../app/chat-submissions.ts";
import type { ApplicationConfigCapability } from "../../app/config.ts";
import type { ExecApprovalRequest } from "../../app/exec-approval.ts";
import type { ApplicationOverlays } from "../../app/overlays-types.ts";
import type { AuthenticatedUser } from "../../app/user-profile.ts";
import type {
  ChatAttachment,
  ChatGuardianNotice,
  ChatQueueDisplayItem,
  ChatQueueItem,
  ChatReplyTarget,
} from "../../lib/chat/chat-types.ts";
import type { SessionCapability, SessionMessageSubscription } from "../../lib/sessions/index.ts";
import type { ChatHistoryCursor, ChatHistoryPagination } from "./chat-history-pagination.ts";
import type { ChatPendingInputView } from "./chat-pending-inputs.types.ts";
import type { ChatRunStartupState } from "./chat-run-startup.ts";
import type { ChatDraftWithRecall, ChatInputHistoryState } from "./input-history.ts";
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

export type ChatQueuePreview = {
  show?: (
    state: ChatState,
    source: { messages: unknown[]; queue: readonly ChatQueueItem[] },
    display: { queuedInputs: ChatPendingInputsPage["items"] },
    queue: ChatQueueDisplayItem[],
    historyFailed: boolean,
  ) => void;
  advance?: (
    state: ChatState,
    view: ChatPendingInputView,
    page: ChatPendingInputsPage | undefined,
    receipts?: ChatInputReceipts,
  ) => void;
};

export type ChatState = StreamCausalBoundaryState & {
  inlineCommandPresentation?: import("./chat-inline-command-presentation.ts").InlineCommandDisclosurePolicy;
  uploadConfig?: ApplicationConfigCapability;
  client: GatewayBrowserClient | null;
  connected: boolean;
  gatewayWorkPaused?: boolean;
  chatSubmissions?: ApplicationChatSubmissions;
  reconcileApprovalTerminals?: ApplicationOverlays["reconcileApprovalTerminals"];
  hasPendingInitialTurn?: (sessionKey: string) => boolean;
  hasPendingStoredInitialTurn?: (sessionKey: string) => boolean;
  isRouteSessionPending?: () => boolean;
  connectionEpoch: number;
  mediaPolicyEpoch?: number;
  currentSessionId?: string | null;
  reconnectResumeSessionId?: string | null;
  chatLoading: boolean;
  chatHistoryPagination: ChatHistoryPagination;
  chatMessages: unknown[];
  chatPendingInputs?: ChatPendingInputView;
  chatQueuePreview?: ChatQueuePreview;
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
  guardianNotices?: ChatGuardianNotice[];
  pendingHistoryNotice?: ChatGuardianNotice | null;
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
  chatLocalInputHistoryBySession?: ChatInputHistoryState["chatLocalInputHistoryBySession"];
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
  transcriptLoadingChanged?: () => void;
  historyRecoveryChanged?: () => void;
} & ToolStreamState &
  ChatDraftWithRecall;
