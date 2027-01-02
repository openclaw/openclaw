import type { HumanMention, SessionPermissionMode } from "@openclaw/gateway-protocol";
import type { MediaKind } from "@openclaw/media-core/constants";
import type { ChatAppContextAttachment } from "../../../../packages/gateway-protocol/src/chat-app-context.js";
import type { ChatWorkContext } from "../../../../packages/gateway-protocol/src/chat-work-context.js";
import type { NodePermissionRequest } from "../../../../packages/gateway-protocol/src/node-permissions.js";
import type {
  AgentActivityItem,
  ChatSendIntent,
  QueueMode,
} from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { extractCanvasFromText } from "../../../../src/chat/canvas-render.js";
import type { ExternalReplyReference } from "../../../../src/chat/external-reply.js";
import type { MessageClientSource } from "../../../../src/chat/message-client-source.js";
import type { ClawHubRecommendation } from "../../../../src/shared/clawhub-recommendations.js";
import type {
  RunFailureCause,
  RunFailureNotice,
} from "../../../../src/shared/run-failure-notice.js";
import type { SkillWorkshopChangeNotice } from "../../../../src/shared/skill-workshop-change-notice.js";
import type { WidgetInputPreview } from "../../../../src/shared/widget-input-preview.js";
import type { CyberAccessProgram } from "../../api/types.ts";
import type { QuestionPrompt } from "../../app/question-prompt.ts";
import type { BrowserTabTarget } from "../../components/browser/browser-target.ts";
import type { IconName } from "../../components/icon-data.ts";
import type { SenderIdentity } from "./sender-label.ts";

export type { HumanMention };

export type ChatRunError = {
  kind?:
    | "auth_refresh"
    | "state_contention"
    | "stop"
    | "chatgpt_business_usage_limit"
    | "chatgpt_consumer_usage_limit";
  summary: string;
  provider?: string;
  failureCause?: RunFailureCause;
  runId?: string;
};

export type BrowserAnnotationAttachment = {
  modelContext: string;
  title: string;
  displayUrl: string;
  markedRegionCount: number;
  inspectedElement: boolean;
};

export type ChatSelectionSource = {
  text: string;
  quoteText?: string;
  messageId?: string;
  entryId?: string;
  start: number;
  end: number;
};

export type ChatSelectionAnnotation = ChatSelectionSource & {
  comment: string;
  sessionKey: string;
  destinationSessionKey?: string;
};

export type RecordingTarget = {
  runId: string;
  sessionId: string;
  leaf: string | null;
};

export type ChatAttachment = {
  id: string;
  dataUrl?: string;
  previewUrl?: string;
  mimeType: string;
  origin?: "paste" | "file";
  recordedAudio?: true;
  recordingRevision?: string;
  recordingTarget?: RecordingTarget;
  fileName?: string;
  sizeBytes?: number;
  imageSize?: { width: number; height: number };
  browserAnnotation?: BrowserAnnotationAttachment;
  selectionAnnotation?: ChatSelectionAnnotation;
  workContext?: ChatWorkContext;
};

export type DurableComposerDraftAttachment = Omit<
  ChatAttachment,
  "id" | "dataUrl" | "previewUrl" | "imageSize"
> & {
  blob: Blob;
};

export type DurableComposerDraftScope = {
  gatewayOwner: string;
  recoveryScope: string;
  scopeKey: string;
};

export type DurableChatDraftPresence = { revision: number; active: boolean };

export type DurableQuestionDraft = {
  itemId: string;
  signature: string;
  edited: boolean;
  dismissed?: boolean;
  answers: { selected: string[]; freeText: string }[];
  reopenedAfterBoundary?: string;
};

export type DurableDraftModelSelection = {
  agentId: string;
  model: string;
  agentRuntime?: string;
  thinkingLevel: string;
  cyberAccessProgram?: CyberAccessProgram;
};

export type DurableComposerDraft = {
  revision: number;
  attachmentVersion?: string;
  text: string;
  mentions?: readonly HumanMention[];
  goalMode?: ChatGoalDraftMode;
  replyTarget?: ChatReplyTarget;
  modelSelection?: DurableDraftModelSelection;
  permissionMode?: SessionPermissionMode;
  attachments: DurableComposerDraftAttachment[];
  goalAttachments?: DurableComposerDraftAttachment[];
  questionDrafts?: DurableQuestionDraft[];
  selectionAnnotations?: ChatSelectionAnnotation[];
};

export type ChatComposerDraftRetry = {
  expectedDraftRevision: number;
  draftRevision: number;
};

export type ChatReplyTarget = {
  messageId: string;
  text: string;
  senderLabel?: string | null;
  sourceMessageId?: string | null;
};

export type ChatInputDraft = {
  chatMessage: string;
  chatMentions?: readonly HumanMention[];
};

export type ChatGoalDraftMode<Draft = ChatInputDraft> = { sessionId?: string } & (
  | { action: "start"; fromCommand?: true }
  | { action: "edit"; goalId: string; previousDraft: Draft }
);

export type ChatGoalDraft = { sessionId?: string } & (
  | { action: "start"; objective: string }
  | { action: "edit"; goalId: string; objective: string }
);

type ChatGoalAction = "pause" | "resume" | "clear";
export type ChatGoalActionHandler = (goalId: string, action: ChatGoalAction, note?: string) => void;

export type ChatGoalPending = { goalId: string; action: ChatGoalMutationAction["action"] };

export type ChatComposerMemoryFallback = {
  incognito?: boolean;
  awaitingDefaults?: true;
  goalMode?: ChatGoalDraftMode;
  replyTarget?: ChatReplyTarget;
  message: string;
  mentions?: readonly HumanMention[];
  attachments: ChatAttachment[];
  storageFailed: boolean;
  draftRetry?: ChatComposerDraftRetry;
  sequence: number;
};

export type ChatGuardianNotice = {
  permissionMissing?: NodePermissionRequest;
  key: string;
  runId: string;
  timestamp: number;
  kind: "approved" | "denied" | "reviewing" | "strict-review-required" | "warning";
  source?: "system" | "webchat";
  command?: string;
  riskLevel?: string;
  rationale?: string;
  message?: string;
};

export type { ToolApprovalReview } from "../../../../src/shared/tool-approval-reviews.js";

export type ChatQueueDisplayItem = ChatQueueItem & {
  serverQueued?: true;
  paused?: true;
  editable?: boolean;
  unconfirmed?: true;
  waitingFor?: "automation" | "background";
  steering?: true;
  sendNow?: true;
  removing?: boolean;
  cancelled?: true;
};

export type ChatQueueItem = {
  id: string;
  savedRecording?: "send" | "local";
  storageScope?: string;
  asyncQuestionItemId?: string;
  appContext?: ChatAppContextAttachment[];
  workContext?: ChatWorkContext;
  workContextUnavailable?: true;
  text: string;
  mentions?: readonly HumanMention[];
  createdAt: number;
  orderKey?: number;
  attachmentPayload?: { key: string; recoveryScope: string; tabId: string };
  attachmentStorageError?: "capacity" | "unavailable" | "missing";
  attachments?: ChatAttachment[];
  refreshSessions?: boolean;
  replyToId?: string;
  localCommandArgs?: string;
  localCommandName?: string;
  widgetPrompt?: true;
  pendingRunId?: string;
  offlineTarget?: "captured";
  waitingForInjection?: true;
  paused?: true;
  sendAttempts?: number;
  admissionPending?: true;
  sendError?: string;
  sendRunId?: string;
  retryLifecycleRevision?: string | null;
  supersededFailureRunId?: string;
  replacesQueued?: string;
  queueMode?: QueueMode;
  intent?: ChatSendIntent;
  sessionId?: string;
  expectedLeafEntryId?: string | null;
  sendState?:
    | "submitting"
    | "waiting-model"
    | "waiting-idle"
    | "executing-command"
    | "sending"
    | "waiting-reconnect"
    | "held"
    | "failed";
  sendSubmittedAtMs?: number;
  sendRequestStartedAtMs?: number;
  sessionKey?: string;
  // The wire destination is distinct from the shipped durable bucket address.
  routingSessionKey?: string;
  agentId?: string;
  sender?: SenderIdentity;
};

export type ChatCompaction = {
  kind: "compaction";
  key: string;
  compactionId?: string;
  phase: "active" | "complete";
  label: string;
  tokensBefore?: number;
  tokensAfter?: number;
  durationMs?: number;
  timestamp: number;
  runId?: string;
};

export type ChatItem =
  | ChatCompaction
  | {
      kind: "message";
      key: string;
      message: unknown;
      startsTurn?: true;
    }
  | {
      kind: "notice";
      key: string;
      text: string;
      timestamp: number;
      icon?: IconName;
      label?: string;
      modelChange?: { from: string; to: string };
      /** The turn after the change got a bounded history; what it was sent. */
      handoffDetail?: string;
      /** Inline prompt sizes before the change and on its first reply ("182.4k → 24.1k tokens"). */
      handoffMetric?: string;
      /** Visible detail under the line, such as a fallback's reason. */
      description?: string;
      sentenceCase?: true;
      startsTurn?: true;
      boundaryId?: string;
      tone?: "danger";
      systemEvent?: "info";
      collapsedBody?: true;
      showTimestamp?: true;
      handoffBoundary?: true;
      continuationSource?: "exec" | "restart" | "subagent";
      activityBoundary?: true;
      skillChanges?: SkillWorkshopChangeNotice;
      pluginNotice?: {
        pluginId: string;
        type: string;
        version: number;
        messageId: string;
        data: Record<string, unknown>;
      };
      failure?: true;
      files?: string;
      runError?: RunFailureNotice;
      fallbackRunError?: ChatRunError;
      repeatCount?: number;
      permissionMissing?: NodePermissionRequest;
      helperSessionKey?: string;
      retiredPendingInput?: { id: string; preview?: string };
    }
  | {
      kind: "divider";
      key: string;
      fallback?: { phase: "active" | "restored"; source: unknown };
      systemEvent?: "info";
      label: string;
      icon?: IconName;
      metric?: string;
      description?: string;
      timestamp: number;
    }
  | {
      kind: "stream";
      key: string;
      text: string;
      thinking?: string;
      startedAt: number;
      isStreaming: boolean;
      replyToSender?: SenderIdentity;
      replyToMessage?: MessageGroup["replyToMessage"];
      replyPreviousMessageId?: string;
      runId?: string;
    }
  | {
      kind: "reading-indicator";
      key: string;
      startedAt: number;
      waitingOn?: "subagents";
      request?: { askedAt: number; runIds: readonly string[] };
      runId?: string;
    }
  | {
      kind: "question";
      key: string;
      questionId: string;
      startedAt: number;
      recorded?: RecordedQuestion;
    };

export type RecordedQuestion = Pick<
  QuestionPrompt,
  "status" | "questions" | "answers" | "message" | "answeredElsewhere"
>;

export type SystemEventItem = Extract<ChatItem, { kind: "notice" | "divider" }>;
export type SystemEventGroup = {
  kind: "system-event-group";
  key: string;
  events: SystemEventItem[];
};

export type ChatStreamSegment = {
  afterUserSendId?: string;
  text: string;
  ts: number;
  runId?: string;
  persisted?: true;
  toolCallId?: string;
  itemId?: string;
};

export function streamSegmentHasItemId(segment: Pick<ChatStreamSegment, "itemId">): boolean {
  return Boolean(segment.itemId?.trim());
}

export function streamSegmentUsesAccumulatedText(
  segment: Pick<ChatStreamSegment, "itemId">,
): boolean {
  return !streamSegmentHasItemId(segment);
}

export function advanceAccumulatedStreamText(
  previousText: string | null,
  text: string,
): string | null {
  if (!text.trim()) {
    return previousText;
  }
  return previousText === null || text.startsWith(previousText) ? text : previousText;
}

export function trimAccumulatedStreamPrefix(text: string, previousText: string | null): string {
  if (!previousText || !text.startsWith(previousText)) {
    return text;
  }
  return text.slice(previousText.length).trimStart();
}

export function accumulatedStreamText(
  segments: readonly ChatStreamSegment[],
  normalize: (text: string) => string = (text) => text,
): string | null {
  let accumulated: string | null = null;
  for (const segment of segments) {
    if (streamSegmentUsesAccumulatedText(segment)) {
      accumulated = advanceAccumulatedStreamText(accumulated, normalize(segment.text));
    }
  }
  return accumulated;
}

export type MessageGroup = {
  compaction?: ChatCompaction;
  startsActivityGroup?: true;
  continuesTurn?: true;
  kind: "group";
  key: string;
  role: string;
  senderLabel?: string | null;
  senderSession?: { sessionKey?: string; agentId?: string; label?: string } | null;
  recipientSession?: MessageGroup["senderSession"];
  sender?: SenderIdentity;
  suggestedBy?: SenderIdentity;
  sourceClients?: MessageClientSource[];
  replyToSender?: SenderIdentity;
  replyToMessage?: { message: unknown; key: string };
  replyPreviousMessageId?: string;
  replyShared?: true;
  replyTurnSource?: { message: unknown; key: string };
  replyCurrentSource?: { message: unknown; key: string };
  messages: Array<{
    message: unknown;
    key: string;
    replyTarget?: NormalizedMessage["replyTarget"];
    hasVisibleContent: boolean;
  }>;
  visibleContent: "none" | "text" | "non-text";
  timestamp: number;
  isStreaming: boolean;
  runId?: string;
};

export type MessageImageSource = {
  url?: string;
  dataUrl?: string;
  preferData?: true;
  mimeType?: string;
  artifactId?: string;
  fileName?: string;
  openUrl?: string;
  alt?: string;
  sizeBytes?: number;
  width?: number;
  height?: number;
};

export type MessageContentItem =
  | import("./automation-creation-card.ts").AutomationCreationCardBlock
  | import("../../../../src/shared/plugin-inline-view.js").PluginInlineViewBlock
  | import("../../../../src/shared/template-install-notice.js").TemplatePluginInstallNotice
  | ClawHubRecommendation
  | {
      type: "image";
      sources: MessageImageSource[];
      inlineSlot?: true;
      expiresAtMs?: number;
    }
  | {
      type: "text" | "tool_call" | "tool_result";
      text?: string;
      name?: string;
      args?: unknown;
    }
  | {
      type: "thinking";
      thinking: string;
    }
  | {
      type: "omitted_media";
      media: {
        kind: "image";
        sizeBytes?: number;
      };
    }
  | {
      type: "attachment";
      nativeAudio?: boolean;
      attachment: {
        url: string;
        kind: Exclude<MediaKind, "sticker" | "unknown">;
        label: string;
        mimeType?: string;
        origin?: "paste" | "file";
        isVoiceNote?: boolean;
        artifactId?: string;
        playback?: "native" | "transcode";
        sizeBytes?: number;
        durationMs?: number;
        width?: number;
        height?: number;
      };
    }
  | {
      type: "attachment_error";
      attachment: {
        code:
          | "file-not-found"
          | "unsupported-format"
          | "file-too-large"
          | "delivery-failed"
          | "invalid-reference";
        kind: Exclude<MediaKind, "sticker" | "unknown">;
        label: string;
        mimeType?: string;
      };
    }
  | {
      type: "canvas";
      preview: Extract<NonNullable<ToolCard["preview"]>, { kind: "canvas" }>;
      rawText?: string | null;
    };

export type NormalizedMessage = {
  role: string;
  content: MessageContentItem[];
  timestamp: number;
  id?: string;
  senderLabel?: string | null;
  senderSession?: { sessionKey?: string; agentId?: string; label?: string } | null;
  sender?: SenderIdentity;
  suggestedBy?: SenderIdentity;
  sourceClients?: MessageClientSource[];
  audioAsVoice?: boolean;
  externalReply?: ExternalReplyReference;
  replyPreview?: { text: string; senderLabel?: string | null };
  replyTarget?:
    | {
        kind: "current";
      }
    | {
        kind: "id";
        id: string;
      }
    | null;
};

export type ToolOutputMetadata = {
  source: "provider-response" | "execution";
  modelInput: "unverified";
  outcome?: "unknown";
  captureTruncated?: true;
};

export type LiveToolOutput = { text: string; omittedChars: number };

export type ToolCard = {
  id: string;
  callId?: string;
  runId?: string;
  parentToolCallId?: string;
  name: string;
  args?: unknown;
  inputText?: string;
  outputText?: string;
  liveOutput?: LiveToolOutput;
  resultMessageId?: string;
  subagentCollectionErrors?: number;
  recordedStopName?: string;
  outputTruncated?: boolean;
  catalogTruncated?: boolean;
  toolOutput?: ToolOutputMetadata;
  details?: unknown;
  liveDiffStat?: { added: number; removed: number };
  exitCode?: number;
  bridgeDispatchStarted?: boolean;
  isError?: boolean;
  activity?: AgentActivityItem;
  live?: boolean;
  completed?: boolean;
  messageId?: string;
  previewRevision?: string;
  browserTab?: BrowserTabTarget;
  preview?:
    | (NonNullable<ReturnType<typeof extractCanvasFromText>> & {
        surface: "assistant_message";
        inputViewId?: string;
      })
    | {
        kind: "canvas";
        surface: "assistant_message";
        render: "input";
        viewId: string;
        title: string;
        input: WidgetInputPreview;
        url?: never;
        sandbox?: never;
        mcpApp?: never;
        boardWidgetName?: never;
        preferredHeight?: never;
        className?: never;
        style?: never;
      };
};

export type ToolCardOutcome =
  | "running"
  | "succeeded"
  | "failed"
  | "blocked"
  | "skipped"
  | "unrecorded"
  | "unknown";

export type ChatGoalMutationAction = { goalId: string } & (
  | { action: Exclude<ChatGoalAction, "resume"> }
  | { action: "resume"; note?: string }
  | { action: "edit"; objective: string }
  | { action: "replace"; objective: string; expectedRunId: string; expectedGoalUpdatedAt: number }
);
