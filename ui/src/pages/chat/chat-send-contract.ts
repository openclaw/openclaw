import type { ChatWorkContext } from "../../../../packages/gateway-protocol/src/chat-work-context.js";
import type { ChatSendIntent } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { ApplicationChatSubmissions } from "../../app/chat-submissions.ts";
import type { CommandClientPresentationAction } from "../../app/command-client-presentation.ts";
import type { UiSettings } from "../../app/settings.ts";
import type {
  RecordingSendTarget,
  ChatAttachment,
  ChatGoalDraftMode,
  ChatQueueItem,
  HumanMention,
} from "../../lib/chat/chat-types.ts";
import type { ControlUiFollowUpMode } from "../../lib/chat/follow-up-mode.ts";
import type { SessionRefreshTarget } from "../../lib/sessions/index.ts";
import type { ChatCommandHost } from "./chat-commands.ts";
import type { ChatOutboxReloadBinding } from "./chat-outbox-reload-recovery.ts";
import type { QueuedMessageEdit } from "./queued-message-edit.ts";
import type { ToolStreamHost } from "./tool-stream-contract.ts";

export type ChatComposerRecoveryOwner = {
  resolveOwner: () => ChatHost | undefined;
  retainedAttachmentIds: (attachments: readonly ChatAttachment[]) => ReadonlySet<string>;
};

export type ChatSendSubmitOptions = {
  recordingSend?: RecordingSendTarget;
  recoveryRunId?: string;
  asyncQuestionItemId?: string;
  intent?: ChatSendIntent;
  attachmentsOverride?: readonly ChatAttachment[];
  mentionsOverride?: readonly HumanMention[];
  replyTargetOverride?: ChatHost["chatReplyTarget"];
  contextOverride?: Pick<ChatQueueItem, "workContext" | "appContext">;
  autoRetryEligible?: true;
  widgetPrompt?: true;
  onOutboxAdmitted?: (run: { sessionKey: string; runId: string }) => void;
  followUpMode?: ControlUiFollowUpMode;
  resumeQueuedMessageEditId?: string;
  replacesQueued?: string;
};

export type ChatQueueControlHost = ChatHost & {
  handleSendChat: (
    messageOverride?: string,
    options?: ChatSendSubmitOptions,
    submissionAction?: Event,
  ) => Promise<boolean | void>;
  editQueuedChatMessage: (id: string, source?: "transcript") => void;
  updateQueuedChatMessageEdit: (draftText: string, mentions?: readonly HumanMention[]) => void;
  submitQueuedChatMessageEdit: () => void;
  cancelQueuedChatMessageEdit: () => void;
};

export type ChatHost = ToolStreamHost &
  ChatCommandHost & {
    chatSubmissions: ApplicationChatSubmissions;
    onChatSendDispatched?: (client: NonNullable<ChatHost["client"]>, runId: string) => void;
    outboxRecovery?: ChatOutboxReloadBinding;
    canRestoreComposer?: () => boolean;
    awaitComposerRestoration?: () => Promise<void>;
    autoRetryRunId?: string;
    cancelScheduledRetry?: () => void;
    captureComposerRecoveryOwner?: () => ChatComposerRecoveryOwner | undefined;
    getWorkContext?: () => ChatWorkContext | undefined;
    chatGoalDraftMode?: ChatGoalDraftMode | null;
    selectedChatSessionIncognito?: boolean;
    chatQueuedEdit?: QueuedMessageEdit | null;
    chatSendingScopeKey?: string | null;
    refreshSessionsAfterChat: Map<string, SessionRefreshTarget>;
    chatSubmitGuards?: Set<string>;
    settings: Pick<UiSettings, "lastActiveSessionKey"> & Partial<UiSettings>;
    applySettings: (patch: Partial<UiSettings>) => void;
    chatFollowUpMode?: ControlUiFollowUpMode;
    openSessionCompanion?: (
      question: string,
      attachments?: ChatAttachment[],
    ) => Promise<boolean> | boolean;
    dispatchClientPresentation?: (action: CommandClientPresentationAction) => Promise<boolean>;
  };
