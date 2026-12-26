import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { MessageReactionSummary } from "../../../../../packages/gateway-protocol/src/index.js";
import type { ChatPendingInputsPage } from "../../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { ThemeBranding } from "../../../../../packages/gateway-protocol/src/theme.ts";
import type { RunFailureNotice } from "../../../../../src/shared/run-failure-notice.js";
import type { GatewayBrowserClient } from "../../../api/gateway.ts";
import type {
  GatewaySessionRow,
  ModelCatalogEntry,
  SessionsListResult,
} from "../../../api/types.ts";
import type { ApplicationContext } from "../../../app/context.ts";
import type { QuestionPrompt } from "../../../app/question-prompt.ts";
import { copyMarkdownLabel, handleCopyButton } from "../../../components/copy-button-state.ts";
import type { MarkdownFileLinkTarget } from "../../../components/markdown-file-links.ts";
import {
  selectedMathHtml,
  selectedRenderedMathParts,
} from "../../../components/markdown-math-element.ts";
import type { SessionLinkTarget } from "../../../components/markdown-session-links.ts";
import { releaseMarkdownTables } from "../../../components/markdown-tables.ts";
import type { PersonActivityRouting } from "../../../components/person-activity-link.ts";
import { t } from "../../../i18n/index.ts";
import { registerChatMessageMetadataEnglish } from "../../../i18n/locales/en-chat-message-metadata.ts";
import type {
  ChatAttachment,
  ChatGuardianNotice,
  ChatQueueItem,
  ChatSelectionSource,
  ChatStreamSegment,
  MessageGroup,
  ChatRunError,
} from "../../../lib/chat/chat-types.ts";
import { extractTextCached } from "../../../lib/chat/message-extract.ts";
import { isRealUserInput } from "../../../lib/chat/message-normalizer.ts";
import type { PresentationValue } from "../../../lib/presentation.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import type { ModelProviderSettingsAction } from "../../model-providers/settings-action.ts";
import type { InlineCommandPresentation } from "../chat-inline-command-presentation.ts";
import type { ChatToolMessageSource } from "../chat-run-presentation.ts";
import type { SubagentRoster } from "../chat-spawned-subagent.ts";
import type { ChatState } from "../chat-state-contract.ts";
import { persistedMessageEntryId } from "../chat-thread-items.ts";
import { resetChatThreadState } from "../chat-thread.ts";
import type { ChatTranscriptMetadata } from "../chat-transcript-metadata.ts";
import type { ChatTypingActorView, ChatTypingOverflow } from "../chat-typing-presence.ts";
import type { RealtimeTalkConversationEntry } from "../talk/conversation-state.ts";
import type {
  ChatContextHandoff,
  CompactionStatus,
  RunOutputUsage,
} from "../tool-stream-contract.ts";
import type { createAsyncQuestionPresentation } from "./chat-async-question.ts";
import type { ChatCommentPinsHandle } from "./chat-comment-pins.tsx";
import { resolveChatContextCopy, usesNativeContextMenu } from "./chat-context-copy.ts";
import type { ChatHistoryBoundaryProps } from "./chat-history-boundary.tsx";
import { getMessageActionElements } from "./chat-message-action-elements.ts";
import type { MessageRenderOptions } from "./chat-message-bubble-options.ts";
import {
  dismissConfirmedActionPopovers,
  isConfirmedActionPopoverFocused,
  openChatRewindConfirmation,
} from "./chat-message-confirmation-view.tsx";
import type { MessageActionDetails, MessageReplyTarget } from "./chat-message-markdown.types.ts";
import type { ChatSendStatusActions } from "./chat-message-send-status-view.tsx";
import type { ReplyMessageStatus } from "./chat-reply-preview.ts";
import {
  handleChatSelectionPointerUp,
  isChatSelectionPopupFocused,
  removeChatSelectionPopup,
} from "./chat-selection-popup.tsx";
import type { SidebarContent, SidebarFullMessageLoader } from "./chat-sidebar-content-types.ts";
import { mountThreadMenu, type ThreadMenuAction } from "./chat-thread-menu.tsx";
import { TranscriptSearchState } from "./chat-transcript-search-state.ts";
import type { ChatWelcomeIdentityProps } from "./chat-welcome.tsx";
import type { WidgetCommentEditorScope } from "./widget-comment-intent.ts";

registerChatMessageMetadataEnglish();

export type ChatThreadState = Parameters<typeof createAsyncQuestionPresentation>[0] & {
  threadElement?: HTMLElement;
  commentPins?: ChatCommentPinsHandle;
  observedWorkRun?: { sessionKey: string; runId: string };
  talkHistory?: {
    saved: readonly unknown[];
    displayed: readonly unknown[];
    groups: readonly MessageGroup[];
  };
  talkCaptionAnchors?: Map<string, string | null>;
  lastPlacedTalkConsult?: string;
  talkStatusPlacement?: {
    sessionKey: string;
    runId: string;
    attachedTo?: string;
  };
  readerExpandedWork?: { sessionKey: string; keys: ReadonlySet<string> };
  search: TranscriptSearchState;
  transcriptRenderDependencies: readonly unknown[];
  transcriptRenderContext: {
    actions?: Pick<
      ChatThreadProps,
      | "onOpenSidebar"
      | "onOpenWorkspaceFile"
      | "onFindWorkspaceFile"
      | "onPermissionRetry"
      | "onOpenImage"
      | "onAssistantAttachmentLoaded"
      | "onOpenSessionLink"
      | "onOpenSubagent"
      | "onOpenSubagents"
      | "onRetryQueuedMessage"
      | "onDiscardQueuedMessage"
      | "onSteerNow"
      | "onRewindMessage"
      | "onFocusComposer"
      | "loadFullAssistantMessage"
      | "personActivity"
      | "displayFacts"
    >;
    threadMediaMessages?: ReadonlyMap<
      string,
      readonly import("./chat-thread-media-gallery.ts").ThreadMediaMessage[]
    >;
    onSetReply?: (target: MessageReplyTarget) => void;
    onOpenReply?: (replyToId: string) => void;
    onAsyncQuestionDiscard?: (item: ChatQueueItem) => void;
  };
};

type ReplyMessageAccess = {
  revision: number;
  revealedMessageKeys?: ReadonlySet<string>;
  navigationId: string | null;
  read: (messageId: string) => unknown;
  status?: (messageId: string) => ReplyMessageStatus | undefined;
  open: (messageId: string) => void;
};

export type ChatThreadProps = Omit<
  MessageRenderOptions,
  | "onOpenReply"
  | "replyNavigationId"
  | "sessionKey"
  | "presented"
  | "agentId"
  | "mediaPolicyKey"
  | "getThreadMediaMessages"
  | "onOpenWorkspaceFile"
> &
  Pick<
    ChatWelcomeIdentityProps,
    | "currentAgentId"
    | "agents"
    | "assistantName"
    | "assistantAvatar"
    | "assistantAvatarUrl"
    | "assistantAvatarSource"
    | "sessionHost"
  > &
  ChatSendStatusActions &
  SubagentRoster & {
    applicationContext?: ApplicationContext;
    onScrollPortRef?: (element: HTMLElement) => void | (() => void);
    messageReactions?: ReadonlyMap<string, MessageReactionSummary[]>;
    onReact?: (messageId: string, emoji: string, remove: boolean) => void;
    branding?: ThemeBranding;
    compactionStatus?: CompactionStatus | null;
    paneId: string;
    personActivity?: PersonActivityRouting;
    sessionKey: string;
    presented?: PresentationValue;
    transcriptVisible?: PresentationValue;
    gatewayClient?: GatewayBrowserClient | null;
    selectedSession: GatewaySessionRow | undefined;
    modelCatalog?: ModelCatalogEntry[];
    transcriptMetadata?: ChatTranscriptMetadata;
    announceTranscript?: boolean;
    loading: boolean;
    restoring?: boolean;
    initialSubmission?: boolean;
    routeLoadingSkeleton?: boolean;
    historyPagination?: ChatHistoryBoundaryProps;
    messages: unknown[];
    messagesWithContext?: readonly unknown[];
    toolMessages: unknown[];
    toolMessageSource?: ChatToolMessageSource;
    guardianNotices?: ChatGuardianNotice[];
    contextHandoff?: ChatContextHandoff | null;
    historyState?: ChatState;
    streamSegments: ChatStreamSegment[];
    reasoning?: import("../tool-stream-contract.ts").ChatReasoning | null;
    stream: string | null;
    streamStartedAt: number | null;
    runId?: string | null;
    runUsageById?: ReadonlyMap<string, RunOutputUsage>;
    queue: ChatQueueItem[];
    initialTurnId?: string;
    pendingInputs?: ChatPendingInputsPage["items"];
    canResend?: boolean;
    chatBubbleMode?: boolean;
    showThinking: boolean;
    showToolCalls: boolean;
    inlineCommands?: InlineCommandPresentation;
    persistCommentary?: boolean;
    runWorking?: boolean;
    runFinalizing?: boolean;
    runFinishing?: boolean;
    startupLabel?: string;
    fallbackModel?: string;
    fallbackWaiting?: boolean;
    retryAt?: number;
    onRetryRun?: (runId: string) => void;
    retryTimer?: {
      runId?: string;
      prepare: (
        runId: string,
        resetAt: number,
        retry: () => void,
        automatic?: boolean,
      ) => (() => void) | undefined;
      cancel: () => void;
    };
    onChooseRunFailureModel?: (runId: string) => void;
    providerFailureContinue?: (notice: RunFailureNotice) => (() => void) | undefined;
    onStartNewSession?: (runId: string, harnessUpdateSummary?: string) => void;
    runFailureModelsAction?: (
      runId: string,
      provider: string,
    ) => ModelProviderSettingsAction | undefined;
    onRefreshRunFailure?: (runId: string) => void;
    onRefresh?: () => void | Promise<unknown>;
    fallbackRunError?: ChatRunError;
    readUsageLimitDetails?: (runId: string | undefined) => (() => void) | undefined;
    failureActionsRunId?: string;
    failureRetirement?: (runId: string) => "inline" | "hidden" | undefined;
    onDismissPendingInput?: (inputId: string) => void;
    waitingApproval?: boolean;
    questionPrompts?: readonly QuestionPrompt[];
    sessions: SessionsListResult | null;
    senderAgentAvatars?: ReadonlyMap<string, string | null>;
    mainKey?: string;
    userId?: string | null;
    userName?: string | null;
    userAvatar?: string | null;
    channelAvatar?: import("../../../lib/chat/channel-sender-avatar.ts").ChannelSenderAvatarSource;
    basePath?: string;
    sessionPublicOrigin?: string;
    fullMessageAgentId?: string;
    loadFullAssistantMessage?: SidebarFullMessageLoader | null;
    mediaPolicyEpoch?: number;
    autoExpandToolCalls?: boolean;
    realtimeTalkActive?: boolean;
    realtimeTalkConsultRunId?: string | null;
    readRealtimeTalkConversation?: () => readonly RealtimeTalkConversationEntry[];
    typingActors?: readonly ChatTypingActorView[];
    typingOverflow?: ChatTypingOverflow;
    onOpenSidebar?: (content: SidebarContent) => void;
    onOpenWorkspaceFile?: (target: MarkdownFileLinkTarget) => void;
    onOpenManagedArtifact?: (href: string) => boolean;
    workspaceFileLinkScope?: string;
    onWorkspaceFileLinks?: (links: HTMLElement[]) => void;
    onOpenSessionLink?: (target: SessionLinkTarget) => void;
    onNavigate?: ApplicationContext["navigate"];
    onHistoryIntent?: (event: Event) => void;
    onTranscriptAnnouncementRef?: (element: HTMLElement) => void | (() => void);
    onSetReply?: (target: MessageReplyTarget) => void;
    replyMessageAccess?: ReplyMessageAccess;
    onRewindMessage?: (entryId: string) => Promise<boolean> | boolean;
    onForkMessage?: (entryId: string) => Promise<void> | void;
    onFocusComposer?: () => void;
    commentAttachments?: readonly ChatAttachment[];
    commentsDisabled?: boolean;
    onAddToChat?: (
      selection: ChatSelectionSource,
      anchorRect: DOMRect,
      widget?: WidgetCommentEditorScope,
    ) => void;
    resolveHomeAgentSelection?: (
      sourceNode?: Node | null,
    ) => ((selection: ChatSelectionSource, anchorRect: DOMRect) => void) | undefined;
    onCompanionSelection?: (selection: ChatSelectionSource, anchorRect: DOMRect) => void;
    onNewSessionSelection?: (selection: ChatSelectionSource) => void;
    onOpenSubagent?: (sessionKey: string) => void;
    onOpenSubagents?: (focus?: boolean) => void;
  };

type TranscriptInteractionProps = Pick<
  ChatThreadProps,
  | "paneId"
  | "runActive"
  | "runWorking"
  | "onSetReply"
  | "onRewindMessage"
  | "onForkMessage"
  | "onFocusComposer"
  | "onAddToChat"
  | "applicationContext"
  | "resolveHomeAgentSelection"
  | "onCompanionSelection"
  | "onNewSessionSelection"
>;

const transcriptStates = new Map<string, ChatThreadState>();

export function getTranscriptState(paneId: string): ChatThreadState {
  const existing = transcriptStates.get(paneId);
  if (existing) {
    return existing;
  }
  const state: ChatThreadState = {
    asyncQuestionDrafts: new Map(),
    asyncQuestionRevision: 0,
    search: new TranscriptSearchState(),
    transcriptRenderDependencies: [],
    transcriptRenderContext: {},
  };
  transcriptStates.set(paneId, state);
  return state;
}

export function registerTranscriptElement(paneId: string, element: HTMLElement): () => void {
  const state = getTranscriptState(paneId);
  state.threadElement = element;
  return () => {
    if (state.threadElement === element) {
      state.threadElement = undefined;
    }
  };
}

export function isThreadPresentationFocused(paneId: string, owner: HTMLElement): boolean {
  const menu = activeReplyContextMenu?.paneId === paneId ? activeReplyContextMenu.element : null;
  return (
    owner.contains(owner.ownerDocument.activeElement) ||
    isChatSelectionPopupFocused(paneId) ||
    isConfirmedActionPopoverFocused(owner) ||
    Boolean(
      menu && (menu.contains(document.activeElement) || isConfirmedActionPopoverFocused(menu)),
    )
  );
}

export function dismissThreadPortals(paneId?: string, owner?: ParentNode): void {
  removeReplyContextMenu(paneId);
  if (owner) {
    dismissConfirmedActionPopovers(owner);
  }
  removeChatSelectionPopup(paneId);
}

export function resetTranscriptSession(paneId: string, owner?: ParentNode): void {
  dismissThreadPortals(paneId, owner);
  const state = transcriptStates.get(paneId);
  if (state?.threadElement) {
    releaseMarkdownTables(state.threadElement);
  }
  if (state) {
    state.asyncQuestionDrafts = new Map();
    state.observedWorkRun = undefined;
    state.talkStatusPlacement = undefined;
    state.talkCaptionAnchors = undefined;
    state.lastPlacedTalkConsult = undefined;
    state.talkHistory = undefined;
    state.readerExpandedWork = undefined;
    state.search.reset();
  }
}

export function resetThreadPresentation(paneId?: string, owner?: ParentNode) {
  dismissThreadPortals(paneId, owner);
  const retiring = paneId ? [transcriptStates.get(paneId)] : transcriptStates.values();
  for (const state of retiring) {
    if (state) {
      state.asyncQuestionGeneration = (state.asyncQuestionGeneration ?? 0) + 1;
      state.asyncQuestionDrafts = new Map();
    }
  }
  if (paneId) {
    transcriptStates.delete(paneId);
  } else {
    transcriptStates.clear();
  }
  resetChatThreadState(paneId);
}

export function toggleTranscriptSearch(paneId: string, restoreFocus?: () => void): void {
  getTranscriptState(paneId).search.toggle(restoreFocus);
}

let activeReplyContextMenu: {
  element: HTMLElement;
  paneId: string;
  listeners: AbortController;
  dispose: () => void;
} | null = null;

function removeReplyContextMenu(paneId?: string) {
  const owner = activeReplyContextMenu;
  if (paneId && paneId !== owner?.paneId) {
    return;
  }
  activeReplyContextMenu = null;
  if (owner) {
    dismissConfirmedActionPopovers(owner.element);
    owner.listeners.abort();
    owner.dispose();
  }
}

const revealedMessages = new WeakMap<HTMLElement, { group: HTMLElement; bubble: Element | null }>();

function toggleTouchMessageMeta(event: PointerEvent, messageElements: Iterable<HTMLElement>): void {
  const transcript = event.currentTarget;
  const target = event.target;
  if (
    event.pointerType !== "touch" ||
    !(transcript instanceof HTMLElement) ||
    !(target instanceof Element)
  ) {
    return;
  }
  const group = target.closest(".chat-inter-session-message, .chat-group--with-footer");
  if (
    !(group instanceof HTMLElement) ||
    !transcript.contains(group) ||
    target.closest("a, button, details, input, label, select, textarea, [contenteditable]")
  ) {
    return;
  }
  const selection = window.getSelection();
  if (selection && !selection.isCollapsed) {
    return;
  }
  const bubble = group.classList.contains("chat-group--peer")
    ? (target.closest(".chat-bubble") ??
      [...messageElements].find((candidate) => {
        if (!group.contains(candidate)) {
          return false;
        }
        const bounds = candidate.getBoundingClientRect();
        return event.clientY >= bounds.top && event.clientY <= bounds.bottom;
      }) ??
      null)
    : null;
  const reveal = bubble
    ? !bubble.classList.contains("chat-bubble--actions-revealed")
    : !group.classList.contains("chat-group--meta-revealed");
  const previous = revealedMessages.get(transcript);
  previous?.group.classList.remove("chat-group--meta-revealed");
  previous?.bubble?.classList.remove("chat-bubble--actions-revealed");
  group.classList.toggle("chat-group--meta-revealed", reveal);
  bubble?.classList.toggle("chat-bubble--actions-revealed", reveal);
  if (reveal) {
    revealedMessages.set(transcript, { group, bubble });
  } else {
    revealedMessages.delete(transcript);
  }
}

export function handleTranscriptSelectionMouseDown(event: MouseEvent) {
  const thread = event.currentTarget;
  const target = event.target;
  if (
    event.button !== 0 ||
    event.detail < 2 ||
    !(thread instanceof HTMLElement) ||
    !(target instanceof Element) ||
    target.closest("a, button, input, select, textarea, summary, [contenteditable]")
  ) {
    return undefined;
  }
  if (!event.shiftKey && target.matches(".chat-virtual-row, .chat-group, .chat-text :is(ul, ol)")) {
    event.preventDefault();
    thread.focus({ preventScroll: true });
    thread.ownerDocument.getSelection()?.removeAllRanges();
    return undefined;
  }
  const bubble = target.closest(".chat-bubble");
  const view = thread.ownerDocument.defaultView;
  if (!bubble || !thread.contains(bubble) || !view) {
    return undefined;
  }
  const listeners = new AbortController();
  const stop = () => listeners.abort();
  listen(
    view,
    "mouseup",
    () => {
      stop();
      if (thread.isConnected && thread.contains(bubble)) {
        boundMessageSelection(bubble);
      }
    },
    { once: true, signal: listeners.signal },
  );
  listen(view, "blur", stop, { once: true, signal: listeners.signal });
  return stop;
}

function boundMessageSelection(bubble: Element) {
  const selection = bubble.ownerDocument.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) {
    return;
  }
  const range = selection.getRangeAt(0);
  if (
    !range.intersectsNode(bubble) ||
    (bubble.contains(range.startContainer) && bubble.contains(range.endContainer))
  ) {
    return;
  }
  const backwards =
    selection.anchorNode === range.endContainer && selection.anchorOffset === range.endOffset;
  const bounded = range.cloneRange();
  const contents = bubble.ownerDocument.createRange();
  contents.selectNodeContents(bubble);
  if (bounded.compareBoundaryPoints(Range.START_TO_START, contents) < 0) {
    bounded.setStart(contents.startContainer, contents.startOffset);
  }
  if (bounded.compareBoundaryPoints(Range.END_TO_END, contents) > 0) {
    bounded.setEnd(contents.endContainer, contents.endOffset);
  }
  selection.setBaseAndExtent(
    backwards ? bounded.endContainer : bounded.startContainer,
    backwards ? bounded.endOffset : bounded.startOffset,
    backwards ? bounded.startContainer : bounded.endContainer,
    backwards ? bounded.startOffset : bounded.endOffset,
  );
}

export function handleTranscriptPointerUp(
  event: PointerEvent,
  props: TranscriptInteractionProps,
  messageElements: Iterable<HTMLElement> = [],
) {
  toggleTouchMessageMeta(event, messageElements);
  if (event.button !== 0 || event.ctrlKey || typeof props.onCompanionSelection !== "function") {
    return;
  }
  const sourceNode = event.currentTarget instanceof Node ? event.currentTarget : null;
  const dockedHome = props.resolveHomeAgentSelection?.(sourceNode);
  handleChatSelectionPointerUp(event, {
    paneId: props.paneId,
    onAddToChat: props.onAddToChat,
    onAddToHomeAgent: dockedHome,
    applicationContext: props.applicationContext,
    onAskSideChat: dockedHome ? undefined : props.onCompanionSelection,
    onAskNewSession: (selection) => props.onNewSessionSelection?.(selection),
  });
}

function selectionIntersectsElement(
  selection: Selection | null,
  element: Element,
): selection is Selection {
  if (!selection || selection.isCollapsed) {
    return false;
  }
  for (let index = 0; index < selection.rangeCount; index += 1) {
    if (selection.getRangeAt(index).intersectsNode(element)) {
      return true;
    }
  }
  return false;
}

// A cut is a prefix of the stored branch. A late caption can cross the
// selected message in either direction without changing that branch.
function savedCutPreview(paneId: string, entryId: string) {
  const history = getTranscriptState(paneId).talkHistory;
  if (!history) {
    return undefined;
  }
  // Grouping can render a text reply as an assistant turn even when the
  // same message also carries a tool call. Use the role Chat actually shows.
  const visible = new Set<string>();
  for (const group of history.groups) {
    for (const { message } of group.messages) {
      const id = persistedMessageEntryId(message);
      if (id && (group.role === "assistant" || isRealUserInput(message))) {
        visible.add(id);
      }
    }
  }
  const visibleTurn = (row: unknown) => {
    const id = persistedMessageEntryId(row);
    return id && visible.has(id);
  };
  const saved = history.saved.filter(visibleTurn);
  const cut = saved.findIndex((row) => persistedMessageEntryId(row) === entryId);
  const position = history.displayed.indexOf(saved[cut]);
  if (cut < 0 || position < 0) {
    return undefined;
  }
  const above = new Set(history.displayed.slice(0, position).filter(visibleTurn));
  const kept = saved.slice(0, cut);
  const omitted = saved.slice(cut).filter((row) => above.has(row));
  if (!omitted.length && above.size === cut) {
    return undefined;
  }
  const summary = (row: unknown) => {
    const text = extractTextCached(row)?.trim();
    return text
      ? text.length > 100
        ? truncateUtf16Safe(text, 99) + "…"
        : text
      : t("chat.messages.message");
  };
  // Show the retained tail and every visible turn on the unexpected side.
  const tail = kept.at(-1);
  const retained = kept.filter((row) => row === tail || !above.has(row));
  return {
    kept: retained.map(summary),
    excluded: [saved[cut], ...omitted].map(summary),
  };
}

function rewindTranscriptMessage(
  props: Pick<ChatThreadProps, "onRewindMessage" | "onFocusComposer">,
  entryId: string,
): void {
  void Promise.resolve(props.onRewindMessage?.(entryId)).then((rewound) => {
    if (rewound) {
      props.onFocusComposer?.();
    }
  });
}

export function transcriptRewindOptions(
  group: MessageGroup,
  props: Pick<
    ChatThreadProps,
    "paneId" | "onRewindMessage" | "onFocusComposer" | "runActive" | "runWorking"
  >,
) {
  const entryId =
    group.role.toLowerCase() === "user"
      ? persistedMessageEntryId(group.messages.at(-1)?.message)
      : null;
  return {
    onRewind:
      entryId && props.onRewindMessage ? () => rewindTranscriptMessage(props, entryId) : undefined,
    readRewindPreview: entryId ? () => savedCutPreview(props.paneId, entryId) : undefined,
    rewindDisabled: Boolean(props.runActive || props.runWorking),
  };
}

export function handleTranscriptCopy(event: ClipboardEvent) {
  if (
    event.defaultPrevented ||
    !event.clipboardData ||
    event
      .composedPath()
      .some(
        (target) =>
          target instanceof HTMLElement &&
          (target.isContentEditable || target.matches("input, textarea, select")),
      )
  ) {
    return;
  }
  const selection = window.getSelection();
  if (
    !(event.currentTarget instanceof Element) ||
    !selectionIntersectsElement(selection, event.currentTarget)
  ) {
    return;
  }
  const parts = selectedRenderedMathParts(selection);
  if (parts) {
    const text = parts.join("");
    event.clipboardData.setData("text/plain", text);
    event.clipboardData.setData("text/html", selectedMathHtml(selection.getRangeAt(0), text));
    event.preventDefault();
  }
}

export function handleTranscriptContextMenu(
  event: MouseEvent,
  props: TranscriptInteractionProps,
  messageElements: Iterable<HTMLElement> = [],
) {
  if (event.defaultPrevented || usesNativeContextMenu(event.composedPath())) {
    return;
  }
  const target = event.composedPath().find((item): item is Element => item instanceof Element);
  if (!target) {
    return;
  }
  const bubble = target.closest<HTMLElement & { messageActions?: MessageActionDetails | null }>(
    ".chat-bubble",
  );
  const group = bubble?.closest<HTMLElement>(".chat-group");
  if (
    group?.dataset.chatStreaming === "true" ||
    bubble?.classList.contains("streaming") ||
    (group &&
      [...messageElements].some(
        (element) => group.contains(element) && element.classList.contains("streaming"),
      ))
  ) {
    return;
  }
  const contentCopy = resolveChatContextCopy(target);
  const readSelectedText = () => {
    const selection = window.getSelection();
    return selectionIntersectsElement(selection, bubble ?? target)
      ? (selectedRenderedMathParts(selection)?.join("") ?? selection.toString())
      : "";
  };
  const selectedText = readSelectedText();
  const replyTarget = bubble?.messageActions?.replyTarget;
  const entryId = bubble?.dataset.entryId?.trim() ?? "";
  const messageId = bubble?.dataset.messageId?.trim() ?? "";
  const isUserMessage =
    group?.classList.contains("user") &&
    !group.classList.contains("chat-group--inter-session") &&
    Boolean(entryId);
  const actionOwner = group && getMessageActionElements(group, messageId);
  const copyButton = actionOwner?.copy;
  const readAloudButton = actionOwner?.readAloud;
  const ownsRunFrame = group?.dataset.chatRowKey?.startsWith("agent-run:") === true;
  const canReply = Boolean(replyTarget && props.onSetReply && (!ownsRunFrame || actionOwner));
  const canRewind = isUserMessage && typeof props.onRewindMessage === "function";
  const copyMarkdown = bubble?.messageActions?.copyMarkdown;
  const canCopy = Boolean(copyButton || copyMarkdown);
  const canFork = isUserMessage && typeof props.onForkMessage === "function";
  if (!canReply && !canRewind && !canCopy && !canFork && !selectedText && !contentCopy?.text) {
    return;
  }

  event.preventDefault();
  event.stopPropagation();
  removeReplyContextMenu();
  const actions: ThreadMenuAction[] = [];
  const appendCopyAction = (label: string, text: string, resolveText?: () => string) => {
    if (!text) {
      return;
    }
    actions.push({
      label,
      tooltip: label,
      onClick: (copyEvent, labelElement) => {
        const copyText = resolveText?.() || text;
        void handleCopyButton(copyEvent, copyText, label, { label: labelElement }).then(
          (copied) => {
            if (copied && activeReplyContextMenu?.element === menu) {
              removeReplyContextMenu(props.paneId);
            }
          },
        );
      },
    });
  };
  if (selectedText) {
    appendCopyAction(t("chat.messages.copySelection"), selectedText, readSelectedText);
  }
  if (contentCopy) {
    appendCopyAction(contentCopy.label, contentCopy.text);
  }
  if (canReply && replyTarget) {
    actions.push({
      label: t("chat.messages.reply"),
      ariaLabel: t("chat.messages.replyToMessage"),
      onClick: () => {
        props.onSetReply?.(replyTarget);
        removeReplyContextMenu();
        props.onFocusComposer?.();
      },
    });
  }
  const working = Boolean(props.runActive || props.runWorking);
  if (canRewind) {
    actions.push({
      label: t("chat.messages.rewindToHere"),
      disabled: working,
      tooltip: working ? t("chat.messages.rewindUnavailable") : t("chat.messages.rewindToHere"),
      className: "chat-confirm-wrap chat-rewind-wrap",
      onClick: (rewindEvent) => {
        if (!(rewindEvent.currentTarget instanceof HTMLElement)) {
          return;
        }
        openChatRewindConfirmation(
          rewindEvent.currentTarget,
          () => {
            removeReplyContextMenu();
            rewindTranscriptMessage(props, entryId);
          },
          savedCutPreview(props.paneId, entryId),
        );
      },
    });
  }
  if (copyMarkdown && !copyButton) {
    appendCopyAction(copyMarkdownLabel(), copyMarkdown);
  } else if (copyButton) {
    actions.push({
      label: copyMarkdownLabel(),
      tooltip: copyMarkdownLabel(),
      onClick: () => {
        removeReplyContextMenu();
        copyButton?.click();
      },
    });
  }
  if (readAloudButton) {
    const label = readAloudButton.getAttribute("aria-label") ?? t("chat.messages.readAloud");
    actions.push({
      label,
      tooltip: label,
      onClick: () => {
        removeReplyContextMenu();
        readAloudButton.click();
      },
    });
  }
  if (canFork) {
    actions.push({
      label: t("chat.messages.forkFromHere"),
      disabled: working,
      tooltip: working ? t("chat.messages.forkUnavailable") : t("chat.messages.forkFromHere"),
      className: "chat-confirm-wrap",
      onClick: (forkEvent) => {
        const fork = () => {
          removeReplyContextMenu();
          void props.onForkMessage?.(entryId);
        };
        const preview = savedCutPreview(props.paneId, entryId);
        if (preview && forkEvent.currentTarget instanceof HTMLElement) {
          openChatRewindConfirmation(forkEvent.currentTarget, fork, preview, "fork");
        } else {
          fork();
        }
      },
    });
  }
  const mounted = mountThreadMenu(
    actions,
    target.closest("openclaw-modal-dialog, dialog") ?? document.body,
    event.clientX,
    event.clientY,
  );
  const menu = mounted.element;
  const { dispose } = mounted;
  const owner = { element: menu, paneId: props.paneId, listeners: new AbortController(), dispose };
  activeReplyContextMenu = owner;

  const menuRect = menu.getBoundingClientRect();
  let left = event.clientX;
  let top = event.clientY;
  if (left + menuRect.width > window.innerWidth) {
    left = window.innerWidth - menuRect.width - 8;
  }
  if (top + menuRect.height > window.innerHeight) {
    top = window.innerHeight - menuRect.height - 8;
  }
  menu.style.left = `${Math.max(0, left)}px`;
  menu.style.top = `${Math.max(0, top)}px`;
  const { signal } = owner.listeners;
  listen(
    document,
    "keydown",
    (nextEvent) => {
      if (nextEvent.key === "Escape") {
        nextEvent.preventDefault();
        nextEvent.stopPropagation();
        removeReplyContextMenu();
        props.onFocusComposer?.();
      }
    },
    { signal },
  );
  mounted.firstButton?.focus();
  requestAnimationFrame(() => {
    if (!menu.isConnected || activeReplyContextMenu !== owner) {
      return;
    }
    const handleOutsideEvent = (nextEvent: MouseEvent) => {
      if (!menu.contains(nextEvent.target as Node | null)) {
        removeReplyContextMenu();
      }
    };
    listen(document, "click", handleOutsideEvent, { signal });
    listen(document, "contextmenu", handleOutsideEvent, { capture: true, signal });
  });
}
