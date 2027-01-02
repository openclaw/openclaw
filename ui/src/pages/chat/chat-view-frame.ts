import { createMemo, merge } from "solid-js";
import type {
  SessionsCatalogReadResult,
  SessionPlacementDiskSpace,
  SessionPlacementWorkerRuntimeInstall,
  SessionSharingRole,
  SessionSuggestion,
  SessionSuggestionResolution,
} from "../../../../packages/gateway-protocol/src/index.js";
import { CHAT_SEND_REPLACES_QUEUED } from "../../../../packages/gateway-protocol/src/server-capabilities.ts";
import { readRunFailureNotice } from "../../../../src/shared/run-failure-notice.js";
import type { ExecApprovalDecision, ExecApprovalRequest } from "../../app/exec-approval.ts";
import { openCommandPaletteWithAttachments } from "../../components/command-palette-contract.ts";
import type { ImageLightboxItem } from "../../components/image-lightbox.types.ts";
import { t } from "../../i18n/index.ts";
import type {
  ChatQueueItem,
  ChatSelectionAnnotation,
  ChatSelectionSource,
} from "../../lib/chat/chat-types.ts";
import { isRealUserInput } from "../../lib/chat/message-normalizer.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { isGatewayCapabilityAdvertised } from "../../lib/gateway-methods.ts";
import { isSessionRunVisuallyActive } from "../../lib/session-run-state.ts";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import { showToast } from "../../lib/toast.ts";
import { projectChatFailureRetirements } from "./chat-failure-retirement.ts";
import { getChatHistoryLoadState } from "./chat-history-state.ts";
import {
  buildPendingInputQueueItems,
  getChatPendingInputs,
  isPendingInputDismissHidden,
  mutateChatPendingInput,
  pageOrderedQueuedInputs,
  replaceQueuedInput,
} from "./chat-pending-inputs.ts";
import type { ChatProviderReviewOwner } from "./chat-provider-review-controller.tsx";
import { chatStartupStatusLabel } from "./chat-run-startup.ts";
import { isChatRunWorking } from "./chat-run-working.ts";
import type { ChatState } from "./chat-state-contract.ts";
import {
  buildLocalSteeringInput,
  buildPendingSteeringInput,
  collectUnreadSteers,
  isActiveLocalSteeringItem,
  localQueueRows,
  splitUnreadSteers,
  type PendingSteeringInput,
} from "./chat-unread-steers.ts";
import type { ChatPlacementStartupNoticeProps } from "./chat-view-notices.tsx";
import type { AsyncQuestionPresentation } from "./components/chat-async-question.types.ts";
import { createChatAttachmentDropHandlers } from "./components/chat-attachments.ts";
import type { ChatComposerProps } from "./components/chat-composer-types.ts";
import type { ChatDetailsProps } from "./components/chat-details-types.ts";
import {
  createChatSelectionAttachment,
  stageChatSelectionComment,
} from "./components/chat-selection-attachment.ts";
import { showChatAnnotationEditor } from "./components/chat-selection-popup.tsx";
import type { SidebarContent, SidebarOpenResult } from "./components/chat-sidebar-content-types.ts";
import { getTranscriptState, type ChatThreadProps } from "./components/chat-thread-interactions.ts";
import type { ChatTranscript } from "./components/chat-transcript-controller.ts";
import type { WidgetCommentEditorScope } from "./components/widget-comment-intent.ts";
import { selectChatInputDisplay } from "./history-merge.ts";
import { canRetryChatRun, chatFailureRunId } from "./run-lifecycle.ts";
import type { ProviderPolicyNotice } from "./tool-stream-contract.ts";
import {
  workspaceResultConflictFromTranscript,
  type WorkspaceResultConflict,
} from "./workspace-conflict.ts";
export type ChatProps = Omit<
  ChatThreadProps,
  | "pendingInputs"
  | "canResend"
  | "runActive"
  | "runWorking"
  | "runFinalizing"
  | "startupLabel"
  | "fallbackModel"
  | "fallbackWaiting"
  | "retryAt"
  | "failureActionsRunId"
  | "readUsageLimitDetails"
  | "failureRetirement"
  | "questionPrompts"
  | "agents"
  | "queuedMessageAction"
  | "editingQueuedMessageId"
  | "onRetryQueuedMessage"
  | "onDismissPendingInput"
  | "onFocusComposer"
  | "commentAttachments"
  | "commentsDisabled"
  | "onAddToChat"
  | "resolveHomeAgentSelection"
  | "onCompanionSelection"
  | "onNewSessionSelection"
  | "onOpenSidebar"
> &
  Omit<
    ChatComposerProps,
    | "notices"
    | "footerContent"
    | "disabled"
    | "onOpenImage"
    | "mobileActivityPills"
    | "mobileApprovalContent"
    | "onOpenSidebar"
  > &
  ChatDetailsProps &
  ChatPlacementStartupNoticeProps & {
    catalogPreviewImage?: SessionsCatalogReadResult["previewImage"];
    catalogAttachments?: SessionsCatalogReadResult["attachments"];
    onDownloadCatalogAttachment?: (
      file: NonNullable<SessionsCatalogReadResult["attachments"]>[number],
    ) => Promise<void>;
    onOpenSidebar?: (content: SidebarContent) => SidebarOpenResult;
    onConversationFrameRef?: (element: HTMLElement) => void | (() => void);
    onFooterElementRef?: (element: HTMLElement) => void | (() => void);
    onSideChatSelection?: (annotation: ChatSelectionAnnotation) => boolean | Promise<boolean>;
    ownsComposer?: boolean;
    transcript: ChatTranscript;
    asyncQuestionStorage?:
      | import("../../lib/chat/composer-draft-store.runtime.ts").DurableComposerDraftScope
      | null;
    onAsyncQuestionSubmit?: (
      message: string,
      itemId?: string,
      sourceMessageId?: string,
    ) => Promise<boolean>;
    getQueue?: () => readonly ChatQueueItem[];
    hasFreeTierFailureRecovery?: (
      notice: import("../../../../src/shared/run-failure-notice.js").RunFailureNotice,
    ) => boolean;
    historyState?: ChatState;
    canDismissPendingInputs?: boolean;
    environmentStartStatus?: import("../../../../packages/gateway-protocol/src/schema/environments.js").WorkerEnvironmentStartStatus;
    providerPolicyNotice?: ProviderPolicyNotice | null;
    readProviderReview?: () => ChatProviderReviewOwner | undefined;
    error: string | null;
    errorDetail?: unknown;
    diskSpace?: SessionPlacementDiskSpace;
    workerRuntimeInstall?: SessionPlacementWorkerRuntimeInstall;
    inlineApproval?: ExecApprovalRequest | null;
    approvalBusy?: boolean;
    approvalCanGrant: boolean;
    approvalErrors?: ReadonlyMap<string, string>;
    approvalNodeNames?: ReadonlyMap<string, string>;
    approvalPendingCount?: number;
    onOpenPendingApprovals?: (opener: HTMLButtonElement) => void;
    onApprovalDecision?: (
      approvalId: string,
      decision: ExecApprovalDecision,
    ) => void | Promise<void>;
    workspaceConflict?: WorkspaceResultConflict;
    onDismissWorkspaceConflict?: () => void;
    chatMessageMaxWidth?: string | null;
    showNewMessages?: boolean;
    onScrollToBottom?: (options?: { smooth?: boolean }) => void;
    onRefresh: () => void | Promise<unknown>;
    onDismissError?: () => void;
    agentsList: {
      agents: Array<{
        id: string;
        name?: string;
        identity?: { name?: string; avatarUrl?: string };
      }>;
      defaultId?: string;
    } | null;
    sessionSuggestions?: readonly SessionSuggestion[];
    sessionSuggestionLiveResolutions?: ReadonlyMap<string, boolean>;
    sessionSuggestionRole?: SessionSharingRole;
    sessionSuggestionBusyIds?: Pick<ReadonlySet<string>, "has">;
    sessionSuggestionsArchived?: boolean;
    onCloseSessionSuggestion?: (id: string) => void;
    canResolveSessionSuggestions?: boolean;
    onResolveSessionSuggestion?: (
      suggestion: SessionSuggestion,
      resolution: SessionSuggestionResolution,
      beforeHide?: (composer: HTMLTextAreaElement | null) => void,
    ) => void;
    detailsEnabled?: boolean;
    hideComposerSessionCards?: boolean;
  };

const placementQueues = new WeakMap<
  readonly ChatQueueItem[],
  { initialTurn: ChatQueueItem; queue: ChatQueueItem[] }
>();

export function createChatViewFrame(
  props: ChatProps,
  focusComposer: (replacement?: boolean) => void,
  asyncQuestions: AsyncQuestionPresentation,
  presentation?: () => ChatProps,
  readUsageLimitDetails?: ChatThreadProps["readUsageLimitDetails"],
) {
  const approvalSourceSessionKey = props.inlineApproval?.sourceSessionKey;
  const approvalSourceSession = approvalSourceSessionKey
    ? props.sessions?.sessions.find((row) =>
        areUiSessionKeysEquivalent(row.key, approvalSourceSessionKey),
      )
    : undefined;
  const pendingInputs = props.historyState ? getChatPendingInputs(props.historyState) : undefined;
  const edits = new Map(
    props.queue
      .filter((item) => item.sendState !== "failed" && item.sendState !== "held")
      .map((item) => [item.replacesQueued, item]),
  );
  const queuedInputs = (pendingInputs ? pageOrderedQueuedInputs(pendingInputs) : []).map(
    (input) => {
      const edit = input.runId && edits.get(input.runId);
      return edit
        ? Object.assign(replaceQueuedInput(input, edit), { unconfirmed: true as const })
        : input;
    },
  );
  const displayedPendingInputs = pendingInputs
    ? [
        ...pendingInputs.page.items.filter(
          (input) =>
            !input.queued &&
            !isPendingInputDismissHidden(pendingInputs, input.id) &&
            !queuedInputs.some((queued) => queued.id === input.id),
        ),
        ...queuedInputs,
      ]
    : undefined;
  const { read, unread } = splitUnreadSteers(props.messages, props);
  const inputDisplay = selectChatInputDisplay(read, props.queue, displayedPendingInputs ?? []);
  const steers = collectUnreadSteers(
    unread,
    [...inputDisplay.pendingInputs, ...inputDisplay.queuedInputs],
    props.runId,
  );
  const activeSteers = steers.filter((steer) => steer.steering && !steer.paused);
  const queuedSteers = steers.filter((steer) => !steer.steering || steer.paused);
  const localRows = localQueueRows(inputDisplay.queue, unread);
  const activeLocalSteers = localRows.filter(isActiveLocalSteeringItem);
  const remainingLocalRows = localRows.filter((item) => !isActiveLocalSteeringItem(item));
  const activeSteerTargetRunId = props.runId ?? undefined;
  const steeringInputs: PendingSteeringInput[] = [];
  const steeringRunIds = new Set<string>();
  for (const steer of activeSteers) {
    const built = buildPendingSteeringInput(
      steer,
      steer.runId ? unread.get(steer.runId) : undefined,
      activeSteerTargetRunId,
    );
    if (built) {
      steeringInputs.push(built);
      if (built.runId) {
        steeringRunIds.add(built.runId);
      }
    }
  }
  for (const item of activeLocalSteers) {
    const runId = item.sendRunId ?? item.pendingRunId;
    if (runId && steeringRunIds.has(runId)) {
      continue;
    }
    const built = buildLocalSteeringInput(item, activeSteerTargetRunId);
    if (built) {
      steeringInputs.push(built);
      if (built.runId) {
        steeringRunIds.add(built.runId);
      }
    }
  }
  const commentSourceBubbles = () => props.transcript.messageElements?.elements.values();
  const openSelectionComment = async (
    selection: ChatSelectionSource,
    anchorRect: DOMRect,
    stage: (annotation: ChatSelectionAnnotation) => boolean | Promise<boolean>,
    {
      onCancel,
      widget,
      sideChat,
    }: { onCancel?: () => void; widget?: WidgetCommentEditorScope; sideChat?: boolean } = {},
  ) => {
    const readSignal = props.readSignal;
    const sessionKey = props.sessionKey;
    const paneId = props.paneId;
    const editorSignal =
      widget && readSignal
        ? AbortSignal.any([readSignal, widget.signal])
        : (widget?.signal ?? readSignal);
    const current = () =>
      !editorSignal?.aborted &&
      props.readSignal === readSignal &&
      props.sessionKey === sessionKey &&
      (!widget || (props.canSend && !props.suggestionComposer && widget.current()));
    try {
      await showChatAnnotationEditor(
        {
          paneId,
          anchorRect,
          selectionAnchor: widget ? undefined : { selection, bubbles: commentSourceBubbles() },
          comment: "",
          readSignal: editorSignal,
          sideChat,
          onCancel,
          onSave: (comment) => {
            if (!current()) {
              return true;
            }
            return stage({ ...selection, comment, sessionKey });
          },
        },
        current,
      );
    } catch (error) {
      if (current()) {
        showToast({ severity: "error", message: formatUiError(error) });
      }
    }
  };
  const canCompose = props.canSend;
  const historyState = props.historyState;
  const dismissPendingInput =
    props.connected && props.canDismissPendingInputs && historyState
      ? (inputId: string) => void mutateChatPendingInput(historyState, { kind: "dismiss", inputId })
      : undefined;
  const questionState = getTranscriptState(props.paneId);
  const openImage = props.onOpenImage
    ? (item: ImageLightboxItem, requestVersion?: number) =>
        requestVersion === undefined
          ? props.onOpenImage?.(item)
          : props.onOpenImage?.(item, requestVersion)
    : undefined;
  const openImmediateImage = props.onOpenImage
    ? (item: ImageLightboxItem) => openImage?.(item, props.onRequestOpenImage?.())
    : undefined;
  const attachmentDropHandlers = createChatAttachmentDropHandlers(merge(props, { canCompose }));
  const placementStartup =
    props.placementStartup?.phase === "failed" ? null : props.placementStartup;
  const initialTurn = props.placementStartup?.initialTurn;
  let queue = props.queue;
  if (initialTurn) {
    let cached = placementQueues.get(props.queue);
    if (cached?.initialTurn !== initialTurn) {
      cached = { initialTurn, queue: [...props.queue, initialTurn] };
      placementQueues.set(props.queue, cached);
    }
    queue = cached.queue;
  }
  const runWorking = Boolean(placementStartup) || isChatRunWorking(props);
  const startupLabel = createMemo(() =>
    props.startupStatus?.state === "status" &&
    props.startupStatus.phase === "preparing_workspace" &&
    props.selectedSession?.worktreeState?.startsWith("removed-")
      ? t("chat.composer.workspaceRestoring")
      : chatStartupStatusLabel(props.startupStatus, placementStartup, props.environmentStartStatus),
  );
  const gatewayFollowUp = inputDisplay.queuedInputs.some(
    (input) =>
      !input.paused && input.runId !== props.runError?.runId && isRealUserInput(input.message),
  );
  const retiredFailures = createMemo(() =>
    projectChatFailureRetirements(props, queue, gatewayFollowUp),
  );
  if (gatewayFollowUp && props.runError) {
    retiredFailures();
  }
  const threadMessages = createMemo(() => {
    const current = presentation?.() ?? props;
    const { workspaceConflict } = current;
    const messages = splitUnreadSteers(current.messages, current).read;
    const activeRef = workspaceConflict?.stagedResultRef;
    // The live card exposes recovery for this receipt; restore its audit row on dismissal.
    return activeRef
      ? messages.filter(
          (message) =>
            workspaceResultConflictFromTranscript(message)?.stagedResultRef !== activeRef,
        )
      : messages;
  });
  const failureActionsRunId = props.runActive
    ? undefined
    : chatFailureRunId(props.runError, props.selectedSession, props.messages);
  const failureReceipt = createMemo(() => {
    const runId = props.runError ? props.runError.runId : failureActionsRunId;
    if (runId) {
      for (const message of threadMessages()) {
        const receipt = readRunFailureNotice(message, { audience: "desktop" });
        if (receipt?.runId === runId) {
          return receipt;
        }
      }
    }
    return undefined;
  });
  const onSteerNow =
    props.connected && props.canSteerNow && historyState
      ? (runId: string) => void mutateChatPendingInput(historyState, { kind: "steer", runId })
      : undefined;
  const threadProps: ChatThreadProps = merge(presentation ?? props, {
    get messages() {
      return threadMessages();
    },
    asyncQuestions,
    loading: props.loading && !placementStartup,
    streamStartedAt: placementStartup?.startedAt ?? props.streamStartedAt,
    queue,
    initialTurnId: props.placementStartup?.initialTurn?.id,
    pendingInputs: steers.length
      ? displayedPendingInputs?.filter(
          (input) => !steers.some((steer) => steer.runId === input.runId),
        )
      : displayedPendingInputs,
    steeringInputs: steeringInputs.length ? steeringInputs : undefined,
    onSteerNow,
    canResend: props.canSend && !props.suggestionComposer,
    runActive: props.runActive === true,
    runWorking,
    runFinalizing: !isSessionRunVisuallyActive(true, props.startupStatus?.phase),
    get startupLabel() {
      return startupLabel();
    },
    fallbackModel: props.startupStatus?.fallbackModel,
    fallbackWaiting:
      props.startupStatus?.phase === "waiting_for_model" ||
      props.startupStatus?.phase === "starting_model",
    retryAt: props.startupStatus?.phase === "retrying" ? props.startupStatus.retryAt : undefined,
    get fallbackRunError() {
      return failureReceipt() ? undefined : (props.runError ?? undefined);
    },
    readUsageLimitDetails,
    failureActionsRunId,
    get onRetryRun() {
      return failureActionsRunId && canRetryChatRun(threadMessages(), failureActionsRunId)
        ? props.onRetryRun
        : undefined;
    },
    failureRetirement: (runId) => retiredFailures()(runId),
    questionPrompts: props.gatewayQuestionPrompts,
    agents: props.agentsList?.agents,
    onOpenImage: openImage,
    queuedMessageAction: props.placementStartup?.initialTurn
      ? {
          id: props.placementStartup.initialTurn.id,
          waitingForPlacement: props.placementStartup.phase !== "sending",
          onAction: props.connected ? props.onRetrySessionPlacementStartup : undefined,
          onDiscard: props.onDiscardSessionPlacementStartup,
        }
      : undefined,
    editingQueuedMessageId: props.queuedEdit?.editingId,
    onRetryQueuedMessage: props.connected && canCompose ? props.onQueueRetry : undefined,
    onDiscardQueuedMessage: props.onDiscardQueuedMessage ?? props.onQueueRemove,
    onDismissPendingInput: dismissPendingInput,
    resolveHomeAgentSelection:
      props.canSend && !props.suggestionComposer
        ? (sourceNode) => {
            const stage = props.applicationContext?.assistantDock?.resolveHomeSelection(sourceNode);
            return stage
              ? (selection, anchorRect) => void openSelectionComment(selection, anchorRect, stage)
              : undefined;
          }
        : undefined,
    onCompanionSelection:
      props.canSend && !props.suggestionComposer && props.onSideChatSelection
        ? (selection, anchorRect) =>
            void openSelectionComment(
              selection,
              anchorRect,
              (annotation) => props.onSideChatSelection?.(annotation) ?? false,
              { sideChat: true },
            )
        : undefined,
    onNewSessionSelection: (selection) => {
      const attachment = createChatSelectionAttachment(
        { ...selection, comment: "", sessionKey: props.sessionKey },
        { attachmentLimits: props.attachmentLimits },
        0,
      );
      if (attachment) {
        openCommandPaletteWithAttachments([attachment]);
      }
    },
    commentAttachments: props.suggestionComposer ? undefined : props.attachments,
    commentsDisabled: !canCompose || Boolean(props.readSignal?.aborted),
    onAddToChat:
      props.canSend && !props.suggestionComposer
        ? (selection, anchorRect, widget) =>
            void openSelectionComment(
              selection,
              anchorRect,
              (annotation) => {
                if (!stageChatSelectionComment(annotation, props)) {
                  return false;
                }
                focusComposer();
                return true;
              },
              { onCancel: widget?.onCancel ?? focusComposer, widget },
            )
        : undefined,
    onFocusComposer: () => focusComposer(true),
  } satisfies Partial<ChatThreadProps>);
  questionState.transcriptRenderContext.onAsyncQuestionSubmit = props.onAsyncQuestionSubmit;
  questionState.transcriptRenderContext.onAsyncQuestionDiscard = asyncQuestions.discard;
  const displayQueue = [
    ...buildPendingInputQueueItems(
      [
        ...queuedSteers,
        ...inputDisplay.queuedInputs,
        ...(displayedPendingInputs?.filter(
          (input) => input.state === "cancelled" && input.endCause === "revoked",
        ) ?? []),
      ],
      pendingInputs?.cancelling,
      Boolean(
        props.historyState &&
        isGatewayCapabilityAdvertised(props.historyState, CHAT_SEND_REPLACES_QUEUED),
      ),
      pendingInputs?.steerErrors,
    ),
    ...remainingLocalRows,
  ];
  const hiddenPausedCount = queuedInputs.filter(
    (input) => input.paused && !isRealUserInput(input.message),
  ).length;
  const historyLoadState = props.historyState
    ? getChatHistoryLoadState(props.historyState)
    : undefined;
  const historyFailed =
    historyLoadState?.phase === "failed" && historyLoadState.sessionKey === props.sessionKey;
  const transcriptEmpty = () =>
    !runWorking &&
    !props.runError &&
    props.messages.length === 0 &&
    inputDisplay.pendingInputs.length === 0 &&
    inputDisplay.queuedInputs.length === 0 &&
    props.toolMessages.length === 0 &&
    props.streamSegments.length === 0 &&
    !props.stream &&
    queue.length === 0;
  return {
    approvalSourceSession,
    pendingInputs,
    onSteerNow,
    asyncQuestions,
    openImmediateImage,
    attachmentDropHandlers,
    commentSourceBubbles,
    threadProps,
    failureReceipt,
    displayQueue,
    hiddenPausedCount,
    historyLoadState,
    historyFailed,
    get transcriptEmpty() {
      return transcriptEmpty();
    },
  };
}

export type ChatViewFrame = ReturnType<typeof createChatViewFrame>;
