import type { ProgressCard } from "@openclaw/gateway-protocol";
import type { JSX } from "@solidjs/web";
import type { Accessor, Signal, StoreSetter } from "solid-js";
import type { GatewayBrowserClient } from "../../../api/gateway.ts";
import type {
  GatewaySessionRow,
  ModelCatalogEntry,
  SessionsListResult,
} from "../../../api/types.ts";
import type { ApplicationGateway } from "../../../app/gateway.ts";
import type { QuestionPrompt } from "../../../app/question-prompt.ts";
import type { ChatFollowUpMode, ChatSendShortcut } from "../../../app/settings.ts";
import type { SessionProgressCardRefreshAction } from "../../../components/session-progress-card.ts";
import type {
  ChatGoalActionHandler,
  ChatGoalDraft,
  ChatGoalDraftMode,
  ChatGoalPending,
  ChatQueueItem,
  ChatQueueDisplayItem,
  ChatReplyTarget,
  ChatRunError,
  HumanMention,
} from "../../../lib/chat/chat-types.ts";
import type { ComposerDraftSource } from "../../../lib/chat/composer-draft-changes.ts";
import type { ComposerTasks } from "../../../lib/chat/composer-tasks.runtime.ts";
import type { ControlUiFollowUpMode } from "../../../lib/chat/follow-up-mode.ts";
import type { HumanMentionInput } from "../../../lib/chat/human-mentions.ts";
import type { PresentationBinding } from "../../../lib/presentation.ts";
import type { ProviderUsageDisplayProps } from "../../../lib/provider-quota-summary.ts";
import type { SessionToolOverrides } from "../../../lib/sessions/patch.ts";
import type { PaneOutboxRecovery } from "../chat-outbox-recovery.tsx";
import type { ChatPaneModelControl } from "../chat-pane-model-control.tsx";
import type { ChatRealtimeView } from "../chat-realtime.ts";
import type { ChatRunStartupStatus } from "../chat-run-startup.ts";
import type { ChatQueueControlHost } from "../chat-send-contract.ts";
import type { ChatSessionStateSnapshot } from "../chat-session-state-snapshot.ts";
import type { ComposerDictationOwner } from "../composer-dictation.ts";
import type { ComposerMicrophoneOwner } from "../composer-microphone-picker.ts";
import type { ChatInputHistoryKeyInput } from "../input-history.ts";
import type { QueuedMessageEdit } from "../queued-message-edit.ts";
import type { ChatRunUiStatus } from "../run-lifecycle.ts";
import type { CompactionStatus, FallbackStatus } from "../tool-stream-contract.ts";
import type { ChatActivityPillsProps } from "./chat-activity-pills-types.ts";
import type { ChatAttachmentControlsProps } from "./chat-attachment-controls.types.ts";
import type { ComposerEmojiMenu } from "./chat-composer-emoji-state.ts";
import type {
  HumanMentionAccess,
  HumanMentionDirectory,
  HumanMentionMenu,
} from "./chat-composer-mention-menu-state.ts";
import type { ChatComposerCapabilityMenuSource } from "./chat-composer-plus-menu.types.ts";
import type { SkillMenu, SkillMenuHost } from "./chat-composer-skill-menu-state.ts";
import type { SlashMenu } from "./chat-composer-slash-menu-state.ts";
import type { ChatViewer } from "./chat-message-sender.ts";
import type { ChatPermissionPickerProps } from "./chat-permission-picker.tsx";
import type { createReplyPreviewResolver } from "./chat-reply-preview.ts";

type ChatQueuedEditProps = {
  editingId: string | null;
  blocked?: boolean;
  editingText?: string;
  editingMentions?: readonly HumanMention[];
  source?: ChatQueueItem;
  onEdit?: (id: string) => void;
  onEditChange?: (text: string, mentions?: readonly HumanMention[]) => void;
  onEditSubmit?: () => void;
  onCancel: () => void;
};

export type ChatQueueControls<Edit = ChatQueuedEditProps> = {
  onQueueCopy?: (id: string) => void;
  onQueueResume?: () => void | Promise<void>;
  onQueueClear?: () => void;
  queuedEdit?: Edit;
};

type ChatQueueBinding = Pick<ChatQueuedEditProps, "editingId" | "source"> & {
  bind: (
    controls: (
      state: ChatQueueControlHost,
      edit: QueuedMessageEdit | null,
      blocked: boolean,
    ) => ChatQueueControls,
  ) => ChatQueueControls;
};

type ChatMobileActivities = {
  onOpenSubagents?: NonNullable<ChatActivityPillsProps["subagents"]>["onOpen"];
  onOpenGoal?: NonNullable<ChatActivityPillsProps["goal"]>["onOpen"];
  onOpenProgress?: NonNullable<ChatActivityPillsProps["progress"]>["onOpen"];
  onOpenPullRequest?: NonNullable<ChatActivityPillsProps["pullRequests"]>["onOpen"];
  publication?: {
    eligible: boolean;
    onOpen: NonNullable<ChatActivityPillsProps["publication"]>["onOpen"];
  };
};

export type ChatComposerDisabledBanner = {
  kind: "above-composer" | "conversation" | "composer-replacement";
  presentation?: "compact" | "hidden";
  title?: string;
  text: string;
  tone?: "info" | "neutral";
  icon?: "warning" | "archive" | "eye";
  actionStyle?: "primary";
  busy?: boolean;
  busyLabel?: string;
  disabledReason?: string;
  actionPending?: boolean;
  stop?: { onAbort: () => void };
} & ({ actionLabel: string; onAction: () => void } | { actionLabel?: never; onAction?: never });

export type ChatSessionProgressProps = import("../chat-spawned-subagent.ts").SubagentRoster & {
  connected?: boolean;
  sessionKey: string;
  currentAgentId: string;
  progressCard?: ProgressCard | null;
  progressCardIdentity?: string;
  progressCardLifetime?: object;
  progressCardInitialLoading?: boolean;
  progressCardRefresh?: SessionProgressCardRefreshAction;
  gatewayScope?: object;
  runActive?: boolean;
  collapseTaskProgress?: boolean;
  onDismissProgressCard?: (card: ProgressCard) => void;
  onClearSavedProgressCard?: (card: ProgressCard) => void;
  messages: unknown[];
};

type ReplyAuthorProps = Parameters<typeof createReplyPreviewResolver>[1];

export type ChatComposerProps = ChatAttachmentControlsProps & {
  paneId: string;
  ownsRouteComposer?: () => boolean;
  getTranscriptElement?: () => HTMLElement | null;
  getScrollToLatestElement?: () => HTMLButtonElement | null;
  onComposerShellRef?: (element: HTMLElement) => void | (() => void);
  onComposerFloatRef?: (element: HTMLElement) => void | (() => void);
  onActivityPillsLayout?: ChatActivityPillsProps["onLayout"];
  mobileComposer?: boolean;
  mobileKeyboardVisible?: boolean;
  onComposerEditingChange?: (editing: boolean) => void;
  mobileActivities?: ChatMobileActivities;
  mobileActivityPills?: ChatActivityPillsProps;
  mobileApprovalContent?: JSX.Element;
  sessionAdmitted?: boolean;
  connected: boolean;
  offline?: boolean;
  canSend: boolean;
  canCompose?: boolean;
  modelRequiredReason?: string | null;
  submitDisabledReason?: string | null;
  submitPending?: boolean;
  disabledReason: string | null;
  disabledReasonTone?: "info" | "danger";
  disabledReasonAction?: { label: string; href: string; onNavigate: () => void };
  disabledReasonBusy?: boolean;
  disabledReasonExpandable?: boolean;
  disabledBanner?: ChatComposerDisabledBanner;
  runError?: ChatRunError | null;
  sending: boolean;
  canAbort?: boolean;
  stopping?: boolean;
  runStatus?: ChatRunUiStatus | null;
  startupStatus?: ChatRunStartupStatus | null;
  waitingApproval?: boolean;
  hasOwnApproval?: boolean;
  participantApproval?:
    | import("../session-approval-projection.ts").ParticipantApprovalNotice
    | null;
  fallbackStatus?: FallbackStatus | null;
  progressCardVisibility?: PresentationBinding;
  readingHistory?: boolean;
  onProgressManipulate?: () => void;
  runId?: string | null;
  runIdFromOutbox?: boolean;
  gatewayQuestionPrompts?: readonly QuestionPrompt[];
  gatewayQuestionSources?: ReadonlyMap<string, string>;
  stream: string | null;
  queue: ChatQueueItem[];
  outboxAdvancing?: boolean;
  draft: string;
  draftSource?: ComposerDraftSource;
  composerPredictions?: {
    enabled: boolean;
    active: boolean;
    gateway: Pick<ApplicationGateway, "subscribeEvents">;
  };
  mentions?: readonly HumanMention[];
  getMentions?: () => readonly HumanMention[];
  mentionDirectory?: HumanMentionDirectory;
  registerHumanMentionAccess?: (access: HumanMentionAccess) => () => void;
  mentionsUnsupported?: boolean;
  modelCatalog: readonly ModelCatalogEntry[];
  modelSwitching: boolean;
  sessions: SessionsListResult | null;
  selectedSession?: GatewaySessionRow;
  incognito?: boolean;
  contextUsage?: ChatSessionStateSnapshot["contextUsage"];
  toolOverrides?: SessionToolOverrides;
  capabilityMenu?: ChatComposerCapabilityMenuSource;
  providerUsage?: ProviderUsageDisplayProps;
  contextGateway?: ApplicationGateway;
  onOpenContext?: () => void;
  onCompact?: () => void | Promise<unknown>;
  compactionStatus?: CompactionStatus | null;
  runActive?: boolean;
  assistantName: string;
  sendShortcut?: ChatSendShortcut;
  canSteerNow?: boolean;
  followUpMode?: ControlUiFollowUpMode;
  steersPastQuestion?: boolean;
  pendingAttachmentReads?: number;
  attachmentReadRevision?: number;
  getPendingAttachmentReads?: () => number;
  replyTarget?: ChatReplyTarget | null;
  getReplyTarget?: () => ChatReplyTarget | null;
  channelAvatar?: import("../../../lib/chat/channel-sender-avatar.ts").ChannelSenderAvatarSource;
  userId?: ReplyAuthorProps["userId"];
  userName?: ReplyAuthorProps["userName"];
  userAvatar?: ChatViewer["userAvatar"];
  ownerChannelSenders?: ChatViewer["ownerChannelSenders"];
  assistantAvatar?: ReplyAuthorProps["assistantAvatar"];
  assistantAvatarUrl?: ReplyAuthorProps["assistantAvatarUrl"];
  assistantAvatarSource?: ReplyAuthorProps["assistantAvatarSource"];
  senderAgentAvatars?: ReplyAuthorProps["senderAgentAvatars"];
  mediaReadAllowed?: boolean;
  gatewayClient?: GatewayBrowserClient | null;
  prepareDictationSession?: () => Promise<string | undefined>;
  dictationRecovery?: import("../composer-dictation-recovery.ts").ComposerDictationRecoveryTarget;
  chatMessageMaxWidth?: string | null;
  onComposerWidthChange?: (value: string | undefined) => void;
  realtimeTalkInputDeviceId?: string;
  onOpenTalkSettings?: () => void;
  onOpenDictationSettings?: () => void;
  onTypingChange?: (typing: boolean, preview?: string, cursor?: number) => void;
  composerControls?: Parameters<typeof ChatPaneModelControl>[0] & {
    component: typeof ChatPaneModelControl;
  };
  footerContent?: JSX.Element;
  composerPresented?: boolean;
  composerRecovery?:
    | (Parameters<typeof PaneOutboxRecovery>[0] & {
        component: typeof PaneOutboxRecovery;
      })
    | null;
  notices?: JSX.Element;
  permissionPicker?: ChatPermissionPickerProps;
  onDraftChange: (next: string, mentions?: readonly HumanMention[]) => void;
  onHistoryKeydown?: (input: ChatInputHistoryKeyInput) => boolean | Promise<boolean>;
  onSlashIntent?: () => void | Promise<void>;
  getSkillCommands?: SkillMenuHost["getSkillCommands"];
  onSlashCommand?: (command: string) => void;
  onSend: (
    followUpModeOverride?: ChatFollowUpMode,
    submissionAction?: Event,
  ) => void | Promise<boolean | void>;
  onToggleRealtimeTalk?: () => void;
  onToggleRealtimeCamera?: () => void;
  onSwitchRealtimeCamera?: () => void;
  onDismissRealtimeTalkError?: () => void;
  onDismissRealtimeTalkInputNotice?: () => void;
  onUseSystemDefaultMicrophone?: () => Promise<void>;
  onAbort?: () => void;
  onCancelScheduledRetry?: () => void;
  onQueueRemove: (id: string) => void;
  onQueueRetry?: (id: string) => void;
  onQueueSteer?: (id: string) => void;
  onQueueMove?: (id: string, targetId: string) => void;
  pausedQueueIds?: ReadonlySet<string>;
  hiddenPausedCount?: number;
  providerPaused?: boolean;
  displayQueue?: ChatQueueDisplayItem[];
  onSteerNow?: (runId: string) => void;
  onClearReply?: () => void;
  goalPending?: ChatGoalPending;
  goalResumeBusy?: boolean;
  onGoalAction?: ChatGoalActionHandler;
  onGoalSubmit?: (draft: ChatGoalDraft, submissionAction?: Event) => Promise<boolean>;
  goalDraftMode?: ChatGoalDraftMode | null;
  onGoalDraftModeChange?: (mode: ChatGoalDraftMode | null) => void;
  currentSessionId?: string | null;
  onGatewayQuestionChange?: () => void;
  onGatewayQuestionSubmit?: (id: string, answers: Record<string, string[]>) => void | Promise<void>;
  onGatewayQuestionSkip?: (id: string) => void | Promise<void>;
} & ChatSessionProgressProps &
  Partial<ChatRealtimeView> &
  ChatQueueControls<ChatQueuedEditProps | ChatQueueBinding>;

type ScopedComposerDraft = {
  key: string;
  value: string;
};

export type QueuedComposerFollowUp = {
  mode: ChatFollowUpMode;
  draftKey: string;
  editRevision: number;
  contextSignature: string;
  preparingIds: readonly string[];
  sessionId?: string | null;
  runId: string | null;
};

export type ChatComposerState = {
  skillMenu: SkillMenu;
  slashMenu: SlashMenu;
  slashCommandDispatchConnected: boolean;
  goalPending: Signal<ChatGoalDraftMode | null>;
  composerComposing: boolean;
  editRevision: number;
  pendingRecallRevision: number | null;
  mentionMenu: HumanMentionMenu;
  emojiMenu: ComposerEmojiMenu;
  mentionInput?: HumanMentionInput;
  composerInputIntentKey: string | null;
  pendingClearedSubmittedDraft: ScopedComposerDraft | null;
  presentation: {
    dictationError: string | null;
    goalExpandedId: string | null;
    queuedSubmit: { draft: string; followUp?: QueuedComposerFollowUp } | null;
  };
  updatePresentation: StoreSetter<ChatComposerState["presentation"]>;
  questionFocusActive: boolean;
  restoreComposerFocus: boolean;
  composerInput: HTMLElement | null;
  composerTextarea: HTMLTextAreaElement | null;
  composerContext: HTMLElement | null;
  microphonePicker: ComposerMicrophoneOwner | null;
  composerInputRef: ((element?: Element) => void) | null;
  textareaRef: ((element?: Element) => void) | null;
  stopRunFromEscape: (() => boolean) | null;
  sendDraft: (() => boolean) | null;
  dictation: ComposerDictationOwner | null;
  composerDraftScope: { key: string } | null;
  dictationSelection: { start: number; end: number; value: string } | null;
  tasks: Accessor<ComposerTasks | null>;
  loadTasks: () => Promise<ComposerTasks>;
  taskPresenters: number;
};
