import type { ChatAccountSelection } from "../../../../packages/gateway-protocol/src/index.ts";
import type { SessionObserverDigest } from "../../../../packages/gateway-protocol/src/schema/sessions.js";
import type {
  AgentsListResult,
  CyberAccessProgram,
  ModelAuthStatusResult,
  ModelCatalogResult,
  SessionsListResult,
} from "../../api/types.ts";
import type { ImageLightboxItem } from "../../components/image-lightbox.types.ts";
import type { EmbedSandboxMode } from "../../lib/chat/canvas-embed-policy.ts";
import type {
  ChatComposerMemoryFallback,
  ChatGuardianNotice,
  HumanMention,
} from "../../lib/chat/chat-types.ts";
import type { SlashCommandDef } from "../../lib/chat/commands.ts";
import type { DraftPreferenceState } from "../new-session/draft-preference-state.ts";
import type { PendingChatAbort } from "./chat-abort-request.ts";
import type { ChatErrorState } from "./chat-error-state.ts";
import type { InlineCommandPresentation } from "./chat-inline-command-presentation.ts";
import type { PullRequestRefreshHost } from "./chat-pull-request-refresh.ts";
import type { ChatRealtimeState } from "./chat-realtime.ts";
import type { ChatHost, ChatSendSubmitOptions } from "./chat-send-contract.ts";
import type { ChatProps } from "./chat-view.tsx";
import type { SessionWorkspaceHost } from "./components/chat-session-workspace.ts";
import type {
  SidebarOpenResult,
  SidebarSelection,
} from "./components/chat-sidebar-content-types.ts";
import type { ChatInputHistoryKeyInput } from "./input-history.ts";
import type { handleAbortChat } from "./run-lifecycle.ts";
import type { ChatMessageCache } from "./session-message-cache.ts";
import type { SidebarLayout } from "./sidebar-layout.ts";
import type {
  CompactionStatus,
  ChatContextHandoff,
  FallbackStatus,
  WaitingApprovalStatus,
} from "./tool-stream-contract.ts";

export type { ChatComposerMemoryFallback } from "../../lib/chat/chat-types.ts";

export type ChatPageElement = {
  inlineCommandPresentation?: InlineCommandPresentation;
  inlineCommandPreparationError?: string;
  isCurrent?: () => boolean;
  sessionKey?: string;
  agentId?: string;
  dispatchEvent: (event: Event) => boolean;
  getBoundingClientRect?: () => DOMRect;
  transcriptLoadingChanged?: () => void;
};

export type ChatPageHost = ChatHost &
  ChatErrorState &
  ChatRealtimeState &
  PullRequestRefreshHost &
  Omit<SessionWorkspaceHost, "handleOpenSidebar"> & {
    inlineCommandPresentation?: InlineCommandPresentation;
    prepareInlineCommands: (isCurrent: () => boolean, onReady: () => void) => Promise<void>;
    clearInlineCommandError: () => void;
    handleOpenSidebar: (content: SidebarSelection | null) => SidebarOpenResult;
    reviewQueuedMessageEdit?: () => void;
    captureComposerRecoveryReload?: () => () => Promise<boolean>;
    chatMetadataIsPresented?: () => boolean;
    chatSessionCommandCatalog?: { scope: string; commands: readonly SlashCommandDef[] };
    accessPreferences?: DraftPreferenceState;
    rememberAccessProgram?: (
      agentId: string,
      program: CyberAccessProgram,
      isCurrent: () => boolean,
    ) => Promise<void>;
    assistantName: string;
    assistantAvatar: string | null;
    assistantAvatarStatus: "none" | "local" | "remote" | "data" | null;
    assistantAvatarReason: string | null;
    assistantIdentityRequestVersion: number;
    userName: string | null;
    userAvatar: string | null;
    embedSandboxMode: EmbedSandboxMode;
    allowExternalEmbedUrls: boolean;
    automaticallyFetchFavicons: boolean;
    guardianNotices: ChatGuardianNotice[];
    chatComposerFallbackByScope: Record<string, ChatComposerMemoryFallback>;
    chatSendingScopeKey: string | null;
    chatMessagesBySession: ChatMessageCache;
    basePath: string;
    resourceBasePath: string;
    chatAvatarUrl: string | null;
    senderAgentAvatars?: ReadonlyMap<string, string | null>;
    cacheChatAvatarSource?: (agentId: string, source: string | null) => void;
    chatAvatarStatus: "none" | "local" | "remote" | "data" | null;
    chatAvatarReason: string | null;
    chatModelSwitchPromises: Record<string, Promise<boolean>>;
    chatModelPickerOpenSessionKey?: string | null;
    chatModelCatalogInitialized?: boolean;
    chatModelCatalogError: string | null;
    chatModelCatalogRefreshFailed?: boolean;
    chatModelCatalogPendingProviders?: readonly string[];
    chatModelSelectionPolicy?: ModelCatalogResult["modelSelectionPolicy"];
    chatModelCatalogRetired?: boolean;
    chatAccountSelection?: ChatAccountSelection | null;
    modelAuthStatusRequestVersion: number;
    modelAuthStatusResult: ModelAuthStatusResult | null;
    sessionsResult: SessionsListResult | null;
    sessionsResultAgentId: string | null;
    sessionsError: string | null;
    sessionsArchivedFilter: "active" | "archived" | "all";
    selectedChatSessionArchived: boolean;
    selectedChatSessionIncognito: boolean;
    agentsList: AgentsListResult | null;
    readChatAgentsList: () => AgentsListResult | null;
    agentsSelectedId: string | null;
    pendingAbort: PendingChatAbort | null;
    pendingSessionMessageReloadSessionKey: string | null;
    chatSubmitGuards: Set<string>;
    compactionStatus: CompactionStatus | null;
    fallbackStatus: FallbackStatus | null;
    chatContextHandoff: ChatContextHandoff | null;
    observerDigest: SessionObserverDigest | null;
    backgroundWorkflows?: {
      sessionKey: string;
      sessionId: string;
      agentId: string;
      backgroundProcessCount?: number;
      request?: string;
      status?: import("../../api/types.ts").GatewaySessionRow["status"] | "approval";
      runId?: string;
      afterEntryId?: string;
      stop?: () => Promise<void>;
    }[];
    knownAgentRunIds: Set<string>;
    waitingApprovalStatuses: Map<string, WaitingApprovalStatus>;
    waitingApprovalResolvedIds: Set<string>;
    chatRunStatus: ChatProps["runStatus"];
    chatModelsLoading: boolean;
    sessionsLoading: boolean;
    chatStreamRenderFrame: number | null;
    chatLastScrollHeight: number;
    sidebarLayout: SidebarLayout;
    updateSidebarActivePanel: (panelId: string) => void;
    imageLightbox: ImageLightboxItem | null;
    imageLightboxRequestVersion: number;
    resetToolStream: () => void;
    resetChatInputHistoryNavigation: () => void;
    scrollToBottom: (opts?: { smooth?: boolean }) => void;
    loadAssistantIdentity: () => Promise<void>;
    handleChatScroll: (event: Event) => void;
    handleChatDraftChange: (next: string, mentions?: readonly HumanMention[]) => void;
    handleChatInputHistoryKey: (input: ChatInputHistoryKeyInput) => boolean | Promise<boolean>;
    handleSendChat: (
      messageOverride?: string,
      options?: ChatSendSubmitOptions,
      submissionAction?: Event,
    ) => Promise<boolean | void>;
    handleAbortChat: (options?: Parameters<typeof handleAbortChat>[1]) => Promise<void>;
    removeQueuedMessage: (id: string, source?: "remove" | "discard") => void;
    retryQueuedChatMessage: (id: string) => Promise<void>;
    steerQueuedChatMessage: (id: string) => Promise<void>;
    moveQueuedChatMessage: (id: string, targetId: string) => void;
    editQueuedChatMessage: (id: string) => void;
    updateQueuedChatMessageEdit: (draftText: string, mentions?: readonly HumanMention[]) => void;
    submitQueuedChatMessageEdit: () => void;
    cancelQueuedChatMessageEdit: () => void;
    handleCloseSidebar: (slot: "detail" | "workspace") => void;
    updateSidebarLayout: (
      layout: SidebarLayout,
      options?: {
        persist?: boolean;
        dashboardPresentation?: "personal";
        geometryOnly?: boolean;
        automaticResource?: "desktop";
        retireAutomaticResource?: "desktop";
      },
    ) => void;
    beginImageOpen: () => number;
    handleOpenImage: (item: ImageLightboxItem, requestVersion?: number) => void;
    handleCloseImage: () => void;
    retireSessionCompanion?: (sessionKey: string, agentId?: string | null) => void;
  };
