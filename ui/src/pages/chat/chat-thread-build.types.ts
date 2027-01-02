import type { QuestionPrompt } from "../../app/question-prompt.ts";
import type {
  ChatGuardianNotice,
  ChatItem,
  ChatRunError,
  ChatStreamSegment,
} from "../../lib/chat/chat-types.ts";
import type { AutomationProjection } from "./chat-automation-projection-loader.ts";
import type { ChatMessageRecovery } from "./chat-message-recovery.ts";
import type { RecordedQuestionProjection } from "./chat-recorded-questions-loader.ts";
import type { ChatThreadDisplayProps } from "./chat-thread-display.ts";
import type { ChatInputPlacementProps } from "./chat-thread-inputs.ts";
import type { PendingSteeringInput } from "./chat-unread-steers.ts";
import type { ChatContextHandoff, CompactionStatus } from "./tool-stream-contract.ts";

export type BuildChatItemsProps = ChatInputPlacementProps &
  ChatThreadDisplayProps & {
    paneId: string;
    sessionKey: string;
    archiveNotice?: Extract<ChatItem, { kind: "notice" }>;
    compactionStatus?: CompactionStatus | null;
    locale?: string;
    messages: unknown[];
    messageRecovery?: ChatMessageRecovery;
    toolMessages: unknown[];
    projectAutomations?: AutomationProjection;
    projectQuestions?: RecordedQuestionProjection;
    guardianNotices?: ChatGuardianNotice[];
    /** The in-flight turn's handoff, shown until its saved reply records it. */
    liveContextHandoff?: ChatContextHandoff | null;
    fallbackRunError?: ChatRunError;
    streamSegments: ChatStreamSegment[];
    persistCommentary?: boolean;
    revealedMessageKeys?: ReadonlySet<string>;
    runFinalizing?: boolean;
    steeringInputs?: readonly PendingSteeringInput[];
    subagentWait?: { startedAt: number; runId: string };
    questionPrompts?: readonly QuestionPrompt[];
    loading?: boolean;
  };
