import { dynamic } from "@solidjs/web";
import type { Component } from "solid-js";
import {
  For,
  createMemo,
  createUniqueId,
  lazy,
  merge,
  Show,
  useContext,
  createSignal,
} from "solid-js";
import type { ControlUiSurfaceProps } from "../../../../src/plugin-sdk/control-ui.js";
import type { ApplicationContext } from "../../app/context-types.ts";
import { createSkillFileHovercard } from "../../components/skill-file-hovercard.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { PanelLoadingSkeleton } from "../../components/solid/panel-loading-skeleton.tsx";
import { registerChatSessionEnglish } from "../../i18n/locales/en-chat-session.ts";
import { registerChatToolLabelsEnglish } from "../../i18n/locales/en-chat-tool-labels.ts";
import { composerInputFocusElement, focusComposerInput } from "../../lib/composer-input.ts";
import {
  KEYBOARD_SHORTCUT_COMBOS,
  matchesShortcutCombo,
} from "../../lib/keyboard-shortcut-contract.ts";
import { projectGateway } from "../../lib/reactive/application.ts";
import { ApplicationProvider, useOptionalApplication } from "../../lib/reactive/context.ts";
import { connectedElementRef, elementRef } from "../../lib/reactive/element-ref.ts";
import { t, registerEnglishCatalog } from "../../lib/reactive/i18n.ts";
import { projectPresentation } from "../../lib/reactive/presentation.ts";
import { orderSessionPullRequests } from "../../lib/session-pull-request-presentation.ts";
import { scopedSessionArtifactKey } from "../../lib/sessions/session-key.ts";
import { ContentPresentation } from "../../lib/solid/presentation.ts";
import { PluginSurface } from "../../plugins/control-ui-view.solid.tsx";
import { getChatHistoryLoadState } from "./chat-history-state.ts";
import { hasTerminalRunStatus, isChatRunWorking } from "./chat-run-working.ts";
import { forwardChatWheelToTranscript } from "./chat-scroll-input.ts";
import { listSubagents } from "./chat-subagent-wait.ts";
import { createChatViewFrame, type ChatProps } from "./chat-view-frame.ts";
import {
  renderChatComposerNotices as ChatComposerNoticesView,
  renderChatTopbarNotices as ChatTopbarNotices,
} from "./chat-view-notices.tsx";
import { ChatTranscript, type ChatTranscriptInput } from "./chat-view-transcript.tsx";
import type { ChatActivityPillsProps } from "./components/chat-activity-pills-types.ts";
import { publicationOutsidePills } from "./components/chat-activity-pills-visibility.ts";
import { ChatCommentController } from "./components/chat-comment-controller.tsx";
import { ChatComposerPluginContributions } from "./components/chat-composer-plugin-contributions.tsx";
import {
  ComposerQuestionDock,
  createComposerQuestionPanel,
} from "./components/chat-composer-question.tsx";
import type { ComposerQuestions } from "./components/chat-composer-questions.ts";
import { ComposerQueue } from "./components/chat-composer-regions.tsx";
import { getChatComposerState } from "./components/chat-composer-state.ts";
import { ChatComposer } from "./components/chat-composer.tsx";
import { ChatConversationHistoryError } from "./components/chat-conversation-history-error.tsx";
import { ChatConversationMobile } from "./components/chat-conversation-presentation.ts";
import { isImageLightboxEvent, openInlineChatImage } from "./components/chat-image-lightbox.ts";
import { ChatImportBoundary } from "./components/chat-import-boundary.tsx";
import { ChatLazyBoundary } from "./components/chat-lazy-boundary.tsx";
import { createBackgroundProcessRows } from "./components/chat-processes-presentation.ts";
import { hasChatPullRequests } from "./components/chat-pull-requests.ts";
import { ChatSelectionAnnotations } from "./components/chat-selection-annotations.tsx";
import "../../components/resizable-divider.ts";
import "../../styles/carapace-control-ui.css";
import {
  getTranscriptState,
  toggleTranscriptSearch,
} from "./components/chat-thread-interactions.ts";
import { TranscriptSearch } from "./components/chat-transcript-search.tsx";
import { TemplateSetupComposer } from "./template-setup-composer.tsx";

registerEnglishCatalog(registerChatSessionEnglish);
registerEnglishCatalog(registerChatToolLabelsEnglish);

export type { ChatProps } from "./chat-view-frame.ts";

const ExecApprovalCard = lazy(() => import("../../components/exec-approval-card-solid.tsx"), {
  export: "ExecApprovalCard",
});
const ChatPullRequestsContent = lazy(() => import("./components/chat-pull-requests-content.tsx"), {
  export: "ChatPullRequestsContent",
});
const ChatSessionSuggestions = lazy(
  () => import("./components/chat-session-suggestions.solid.tsx"),
  {
    export: "ChatSessionSuggestions",
  },
);

type ChatViewInput = ChatTranscriptInput & {
  questions: ComposerQuestions;
  showComposerSessionCards: boolean;
  presented: boolean;
  application?: ApplicationContext;
  getTranscriptElement: () => HTMLDivElement | null;
  getScrollToLatestElement: () => HTMLButtonElement | null;
};

const taskStatus = {
  running: "chat.toolCards.taskRunning",
  queued: "chat.toolCards.taskQueued",
  approval: "chat.toolCards.taskApproval",
  killed: "chat.toolCards.taskStopped",
  interrupted: "chat.toolCards.taskInterrupted",
  done: "chat.toolCards.taskDone",
  failed: "chat.toolCards.taskFailed",
  timeout: "chat.toolCards.taskTimedOut",
  unknown: "chat.toolCards.taskUnknown",
} as const;

function ChatFooterContent(
  input: ChatViewInput & {
    mobileComposition?: boolean;
    activities?: ChatActivityPillsProps;
    toolbar?: boolean;
  },
) {
  const pendingInputs = () => input.frame.pendingInputs;
  const parentPresented = useContext(ContentPresentation);
  const processes = createBackgroundProcessRows(
    () => input.props,
    () => input.presented && parentPresented(),
  );
  const [expandedFor, setExpandedFor] = createSignal<string>();
  const tasks = createMemo(() => {
    const requests = input.props.backgroundWorkflows?.filter((task) => task.runId) ?? [];
    const rows = requests.map((task) => ({
      key: task.sessionId,
      request: task.request,
      command: false,
      status: task.status,
      open: () =>
        input.props.onOpenSessionLink?.({ sessionKey: task.sessionKey, agentId: task.agentId }),
      stop: task.stop,
    }));
    for (const command of processes()) {
      rows.push({
        key: command.instanceId,
        request: command.request,
        command: true,
        status: command.status,
        open: command.open,
        stop: command.stop,
      });
    }
    return rows.toSorted(
      (a, b) => Number(b.status === "approval") - Number(a.status === "approval"),
    );
  });
  const expanded = () => expandedFor() === input.props.sessionKey;
  const pullRequestSessionKey = () =>
    scopedSessionArtifactKey(input.props.sessionKey, input.props.currentAgentId ?? undefined);
  const pullRequestRows = () => ({
    pullRequests: input.activities?.pullRequests ? [] : (input.props.pullRequests ?? []),
    branch: input.activities?.publication ? undefined : input.props.pullRequestsBranch,
    branchDismissed: input.props.pullRequestsBranchDismissed,
    publication: publicationOutsidePills(input.activities, input.props.githubPublication),
  });
  return (
    <>
      <Show when={input.props.returnToChat}>
        {(key) => (
          <div>
            <button
              type="button"
              class="btn btn--sm"
              onClick={() => input.props.onSessionSelect?.(key())}
            >
              <Icon name="arrowLeft" />
              {t("chat.toolCards.backToChat")}
            </button>
          </div>
        )}
      </Show>
      <Show when={tasks().length}>
        <section class="chat-background-tasks" aria-label={t("chat.toolCards.backgroundTasks")}>
          <For each={expanded() ? tasks() : tasks().slice(0, 2)} keyed={(item) => item.key}>
            {(task, index) => {
              const name = () =>
                task().request ||
                t("chat.toolCards.backgroundTask", { number: String(index() + 1) });
              const action = () =>
                t(
                  task().status === "approval"
                    ? "chat.toolCards.taskReview"
                    : task().command
                      ? "chat.toolCards.taskOutput"
                      : "chat.toolCards.taskProgress",
                );
              return (
                <div class="chat-background-task" data-status={task().status}>
                  <span
                    class={[
                      "oc-status",
                      {
                        "oc-status-info": task().status === "running" || task().status === "queued",
                        "oc-status-success": task().status === "done",
                        "oc-status-warning": task().status === "approval",
                        "oc-status-error":
                          task().status === "failed" || task().status === "timeout",
                      },
                    ]}
                    role="status"
                  >
                    <span class="oc-status-indicator" aria-hidden="true" />
                    <span class="oc-status-label">{t(taskStatus[task().status ?? "unknown"])}</span>
                  </span>
                  <button
                    type="button"
                    class="btn btn--ghost chat-background-task__open"
                    aria-label={`${action()} · ${name()}`}
                    title={name()}
                    onClick={() => task().open()}
                  >
                    <span class="chat-background-task__request">{name()}</span>
                    <span class="chat-background-task__action">{action()}</span>
                    <Icon name="chevronRight" />
                  </button>
                  <Show when={task().stop}>
                    {(stop) => (
                      <button
                        type="button"
                        class="btn btn--xs btn--ghost"
                        aria-label={t("chat.toolCards.stopTask", { task: name() })}
                        onClick={() => void stop()()}
                      >
                        <Icon name="stop" />
                        {t("chat.runControls.stop")}
                      </button>
                    )}
                  </Show>
                </div>
              );
            }}
          </For>
          <Show when={tasks().length > 2}>
            <button
              class="btn btn--ghost btn--sm"
              type="button"
              aria-expanded={expanded() ? "true" : "false"}
              onClick={() => setExpandedFor(expanded() ? undefined : input.props.sessionKey)}
            >
              {expanded()
                ? t("chat.toolCards.taskLess")
                : t("chat.toolCards.taskMore", { count: String(tasks().length - 2) })}
            </button>
          </Show>
        </section>
      </Show>
      <Show when={pendingInputs()?.error}>
        <div class="chat-pending-inputs" role="status">
          <span>{pendingInputs()?.error}</span>
        </div>
      </Show>
      <Show
        when={
          !input.mobileComposition && input.props.inlineApproval && input.props.onApprovalDecision
        }
      >
        <div class="chat-inline-approval">
          <ChatLazyBoundary>
            <ExecApprovalCard
              props={{
                approval: input.props.inlineApproval!,
                sourceSession: input.frame.approvalSourceSession,
                nodeDisplayName: input.props.approvalNodeNames?.get(
                  input.props.inlineApproval!.request.nodeId ?? "",
                ),
                pendingCount: input.props.approvalPendingCount,
                onOpenPending: input.props.onOpenPendingApprovals,
                busy: input.props.approvalBusy === true,
                connected: input.props.connected,
                canGrant: input.props.approvalCanGrant,
                error: input.props.approvalErrors?.get(input.props.inlineApproval!.id) ?? null,
                variant: "inline",
                onDecision: input.props.onApprovalDecision!,
              }}
            />
          </ChatLazyBoundary>
        </div>
      </Show>
      <Show when={input.showComposerSessionCards && hasChatPullRequests(pullRequestRows())}>
        <ChatImportBoundary
          identity={[
            pullRequestSessionKey(),
            input.props.pullRequestsSessionId,
            input.props.pullRequestsGateway,
          ]}
          connected={() => input.presented && parentPresented()}
          inline
          fallback={() => (
            <div class="chat-prs">
              <PanelLoadingSkeleton variant="file-list" label={t("common.loading")} compact />
            </div>
          )}
        >
          <ChatPullRequestsContent
            {...pullRequestRows()}
            gateway={input.props.pullRequestsGateway}
            sessionId={input.props.pullRequestsSessionId}
            sessionKey={pullRequestSessionKey()}
            presented={input.props.presented ?? true}
            status={input.props.pullRequestsStatus ?? "ready"}
            onDismiss={(pullRequest) => input.props.onDismissPullRequest?.(pullRequest)}
            onDismissBranch={input.props.onDismissPullRequestsBranch}
            onOpenSessionDiff={input.props.onOpenSessionDiff}
          />
        </ChatImportBoundary>
      </Show>
      <Show when={input.props.sessionSuggestions?.length}>
        <ChatLazyBoundary>
          <ChatSessionSuggestions
            suggestions={input.props.sessionSuggestions ?? []}
            role={input.props.sessionSuggestionRole}
            onClose={input.props.onCloseSessionSuggestion}
            liveResolutions={input.props.sessionSuggestionLiveResolutions}
            messages={input.props.messages}
            busyIds={input.props.sessionSuggestionBusyIds ?? new Set()}
            archived={input.props.sessionSuggestionsArchived === true}
            canResolve={input.props.canResolveSessionSuggestions === true}
            onResolve={input.props.onResolveSessionSuggestion}
          />
        </ChatLazyBoundary>
      </Show>
      <ChatComposerPluginContributions
        kind="composer"
        composer={input.props}
        presented={input.presented}
        toolbar={input.toolbar}
      />
    </>
  );
}

function ChatComposerView(input: ChatViewInput) {
  const activities = createMemo((): ChatActivityPillsProps | undefined => {
    const destinations = input.props.mobileActivities;
    if (!destinations) {
      return undefined;
    }
    const goal = input.props.selectedSession?.goal;
    const card = input.props.progressCard;
    return {
      presented: input.presented,
      navigate: !input.props.mobileComposer,
      approvalPending: Boolean(input.props.inlineApproval),
      subagents: destinations.onOpenSubagents
        ? { activities: listSubagents(input.props), onOpen: destinations.onOpenSubagents }
        : undefined,
      goal:
        goal && destinations.goal
          ? { ...destinations.goal, value: goal, pending: input.props.goalPending }
          : undefined,
      progress:
        card && destinations.onOpenProgress
          ? {
              card,
              pane: input.props,
              hasActiveRun: isChatRunWorking(input.props),
              refresh: input.props.progressCardRefresh?.state,
              onOpen: destinations.onOpenProgress,
            }
          : undefined,
      pullRequests: destinations.onOpenPullRequest
        ? {
            items: orderSessionPullRequests(input.props.pullRequests ?? []),
            status: input.props.pullRequestsStatus ?? "ready",
            onOpen: destinations.onOpenPullRequest,
          }
        : undefined,
      publication:
        input.props.githubPublication && destinations.publication?.eligible
          ? { view: input.props.githubPublication, onOpen: destinations.publication.onOpen }
          : undefined,
    };
  });
  const showProgress = () => input.showComposerSessionCards && !activities()?.progress;
  return (
    <ChatComposer
      {...input.props}
      questions={input.questions}
      getTranscriptElement={input.getTranscriptElement}
      getScrollToLatestElement={input.getScrollToLatestElement}
      progressCard={showProgress() ? input.props.progressCard : null}
      progressCardInitialLoading={showProgress() && input.props.progressCardInitialLoading}
      displayQueue={input.frame.displayQueue}
      footerContent={
        <ChatFooterContent
          {...input}
          mobileComposition={input.props.mobileComposer}
          activities={activities()}
        />
      }
      composerPresented={input.presented}
      mobileActivityPills={activities()}
      mobileApprovalContent={
        <Show
          when={
            input.props.mobileComposer &&
            input.props.inlineApproval &&
            input.props.onApprovalDecision
          }
        >
          <div class="agent-chat__mobile-approval">
            <ChatLazyBoundary>
              <ExecApprovalCard
                props={{
                  approval: input.props.inlineApproval!,
                  sourceSession: input.frame.approvalSourceSession,
                  nodeDisplayName: input.props.approvalNodeNames?.get(
                    input.props.inlineApproval!.request.nodeId ?? "",
                  ),
                  pendingCount: input.props.approvalPendingCount,
                  onOpenPending: input.props.onOpenPendingApprovals,
                  busy: input.props.approvalBusy ?? false,
                  connected: input.props.connected,
                  canGrant: input.props.approvalCanGrant,
                  error: input.props.approvalErrors?.get(input.props.inlineApproval!.id) ?? null,
                  variant: "inline",
                  presentation: "mobile",
                  onDecision: input.props.onApprovalDecision!,
                }}
              />
            </ChatLazyBoundary>
          </div>
        </Show>
      }
      notices={<ChatComposerNoticesView {...input.props} presented={input.presented} />}
      onToggleRealtimeTalk={
        input.props.suggestionComposer ? undefined : input.props.onToggleRealtimeTalk
      }
      onOpenImage={input.frame.openImmediateImage}
    />
  );
}

function ChatComposerCompanion(input: ChatViewInput) {
  const composer = createMemo(() => merge(input.props, { displayQueue: input.frame.displayQueue }));
  const questionPanel = createComposerQuestionPanel(
    () => input.questions,
    () => input.getTranscriptElement,
  );
  return (
    <div class="chat-footer__context">
      <ChatFooterContent {...input} toolbar={false} />
      <div class="agent-chat__composer-notices">
        <ChatComposerNoticesView {...input.props} presented={input.presented} />
      </div>
      <ComposerQuestionDock panel={questionPanel()} />
      <ComposerQueue
        composer={composer()}
        showAbortableUi={
          Boolean(input.props.canAbort && input.props.onAbort) &&
          !hasTerminalRunStatus(input.props.runStatus)
        }
      />
      <Show when={!input.props.suggestionComposer}>
        <ChatSelectionAnnotations {...input.props} disabled={!input.props.canSend} />
      </Show>
      <Show when={input.props.composerRecovery}>
        {(recovery) => {
          const Recovery = dynamic(() => recovery().component);
          return <Recovery {...recovery()} />;
        }}
      </Show>
    </div>
  );
}

function ChatSurfaceContent(input: { view: Component<ChatViewInput>; viewProps: ChatViewInput }) {
  const View = dynamic(() => input.view);
  const mobile = createMemo(() => input.viewProps.props.mobileComposer === true);
  return (
    <ChatConversationMobile value={mobile}>
      <Show when={input.viewProps.application} keyed fallback={<View {...input.viewProps} />}>
        {(application) => (
          <ApplicationProvider value={application}>
            <View {...input.viewProps} />
          </ApplicationProvider>
        )}
      </Show>
    </ChatConversationMobile>
  );
}

type ChatSurfaceBinding = {
  [Surface in "transcript" | "composer"]: {
    "prop:surface": Surface;
    "prop:props": ControlUiSurfaceProps[Surface];
  };
}["transcript" | "composer"];

function ChatSurface(input: {
  binding: ChatSurfaceBinding;
  viewProps: ChatViewInput;
  view: Component<ChatViewInput>;
  companion?: Component<ChatViewInput>;
  replacementRef?: (element: HTMLElement) => void | (() => void);
}) {
  return (
    <PluginSurface
      surface={input.binding["prop:surface"]}
      props={input.binding["prop:props"]}
      presented={input.viewProps.presented}
      replacementRef={input.replacementRef}
      renderDefault={() => <ChatSurfaceContent view={input.view} viewProps={input.viewProps} />}
      renderCompanion={() => (
        <Show when={input.companion} keyed>
          {(View) => <ChatSurfaceContent view={View} viewProps={input.viewProps} />}
        </Show>
      )}
    />
  );
}

export function ChatView(input: {
  props: ChatProps;
  sessionChat?: ChatProps;
  application?: ApplicationContext;
  questions: ComposerQuestions;
}) {
  return (
    <Show
      when={input.application}
      keyed
      fallback={
        <ChatContent
          props={input.props}
          sessionChat={input.sessionChat}
          questions={input.questions}
        />
      }
    >
      {(application) => (
        <ApplicationProvider value={application}>
          <ChatContent
            props={input.props}
            sessionChat={input.sessionChat}
            questions={input.questions}
          />
        </ApplicationProvider>
      )}
    </Show>
  );
}

function ChatContent(input: {
  props: ChatProps;
  sessionChat?: ChatProps;
  questions: ComposerQuestions;
}) {
  let handoffRetryFocus: (() => void) | undefined;
  const { bind: bindViewport, read: getTranscriptElement } = connectedElementRef<HTMLDivElement>();
  const bindTranscriptViewport = (element: HTMLDivElement) => {
    const release = bindViewport(element);
    if (handoffRetryFocus) {
      queueMicrotask(handoffRetryFocus);
    }
    return release;
  };
  const { bind: bindScrollToLatestButton, read: getScrollToLatestElement } =
    connectedElementRef<HTMLButtonElement>();
  const replacementComposer = connectedElementRef<HTMLElement>();
  const composerTargetId = createUniqueId();
  const { bind: bindComposerFooter, read: getComposerFooter } =
    connectedElementRef<HTMLDivElement>();
  const application = useOptionalApplication();
  const gateway = application && projectGateway(application.gateway);
  const skillFileHovercard = createSkillFileHovercard({
    get client() {
      return gateway?.read().snapshot.client ?? null;
    },
    get agentId() {
      return input.props.currentAgentId ?? undefined;
    },
    get sessionKey() {
      return input.props.sessionKey;
    },
    onOpenFile: (file, line) =>
      input.props.onOpenSidebar?.({
        kind: "file",
        ...file,
        name: "SKILL.md",
        language: "markdown",
        line,
      }),
  });
  const presentation = createMemo(() => projectPresentation(input.props.presented ?? true));
  const presented = () => presentation().read();
  const frame = createMemo(() => {
    return createChatViewFrame(
      input.sessionChat ?? input.props,
      (replacement) => {
        const replacementElement = replacement && replacementComposer.read();
        const footer = getComposerFooter();
        const composer = getChatComposerState(input.props.paneId).composerTextarea;
        const target =
          replacementElement || (composer && composerInputFocusElement(composer)) || footer;
        if (target === footer) {
          footer?.setAttribute("tabindex", "-1");
        }
        target?.focus({ preventScroll: true });
      },
      input.questions.source()!.asyncQuestions,
      () => input.props,
    );
  });
  const viewProps = () => ({
    questions: input.questions,
    props: input.props,
    frame: frame(),
    showComposerSessionCards: !input.props.detailsEnabled && !input.props.hideComposerSessionCards,
    presented: presented(),
    application,
    bindTranscriptViewport,
    getTranscriptElement,
    getScrollToLatestElement,
  });
  const historyMessage = () => {
    const state = frame().historyLoadState;
    return state?.phase === "failed" ? state.message : "";
  };
  const retryControl = connectedElementRef<HTMLButtonElement>();
  const conversationFrame = connectedElementRef<HTMLDivElement>();
  const retryHistory = (event: MouseEvent & { currentTarget: HTMLButtonElement }) => {
    const state = input.props.historyState;
    if (!state || getChatHistoryLoadState(state).phase !== "failed") {
      return;
    }
    const action = event.currentTarget;
    const document = action.ownerDocument;
    const wasFocused = document.activeElement === action;
    const sessionKey = input.props.sessionKey;
    const cold = frame().transcriptEmpty;
    const read = input.props.onRefresh();
    if (!read || !wasFocused) {
      return;
    }
    const view = document.defaultView;
    const isCurrent = () => presented() && input.props.sessionKey === sessionKey;
    const focusConversation = () => {
      const transcript = getTranscriptElement();
      const target = retryControl.read() ?? (transcript?.role === "log" ? transcript : null);
      target?.focus({ preventScroll: true });
    };
    let interim: HTMLDivElement | null = null;
    let settled = false;
    const finishHandoff = () => {
      if (settled && interim && document.activeElement === interim && isCurrent()) {
        focusConversation();
      }
    };
    view?.requestAnimationFrame(() => {
      if (action.isConnected || document.activeElement !== document.body || !isCurrent()) {
        return;
      }
      if (!cold || settled) {
        focusConversation();
      }
      if (document.activeElement === document.body) {
        interim = conversationFrame.read();
        interim?.setAttribute("tabindex", "-1");
        interim?.focus({ preventScroll: true });
        if (interim && document.activeElement === interim) {
          handoffRetryFocus = finishHandoff;
        }
      }
    });
    const settle = () => {
      settled = true;
      view?.requestAnimationFrame(finishHandoff);
    };
    void read.then(settle, settle);
  };
  const forwardWheel = (event: WheelEvent) =>
    forwardChatWheelToTranscript(event, input.props.transcript.scrollElement);
  const historyFailure = (inline: boolean) => (
    <div
      class={["chat-history-error", { "chat-history-error--inline": inline }]}
      role={inline ? "status" : "alert"}
      onWheel={inline ? forwardWheel : undefined}
    >
      {inline ? (
        <>
          <span>{historyMessage()}</span>
          <button
            class="btn btn--sm"
            type="button"
            ref={[elementRef(retryControl.bind)]}
            onClick={retryHistory}
          >
            {t("common.retry")}
          </button>
        </>
      ) : (
        <ChatConversationHistoryError
          message={historyMessage()}
          onRetry={retryHistory}
          bindRetry={retryControl.bind}
        />
      )}
    </div>
  );
  return (
    <section
      class={["chat", { "chat--bubbles": input.props.chatBubbleMode }]}
      data-chat-session-key={input.props.sessionKey}
      style={
        input.props.chatMessageMaxWidth
          ? {
              "--chat-thread-max-width": input.props.chatMessageMaxWidth,
              "--chat-message-max-width": "100%",
            }
          : {}
      }
      onDrop={(event) => frame().attachmentDropHandlers.onDrop(event)}
      onDragEnter={(event) => frame().attachmentDropHandlers.onDragenter(event)}
      onDragLeave={(event) => frame().attachmentDropHandlers.onDragleave(event)}
      onDragOver={(event) => frame().attachmentDropHandlers.onDragover(event)}
      onClick={(event) => openInlineChatImage(event, frame().openImmediateImage)}
      onKeyDown={(event) => {
        if (isImageLightboxEvent(event)) {
          return;
        }
        if (
          (event.key === "Enter" || event.key === " ") &&
          openInlineChatImage(event, frame().openImmediateImage)
        ) {
          return;
        }
        if (
          event.key === "Escape" &&
          input.props.replyTarget &&
          !event.defaultPrevented &&
          !event.isComposing &&
          event.keyCode !== 229 &&
          !getChatComposerState(input.props.paneId).composerComposing
        ) {
          event.preventDefault();
          input.props.onClearReply?.();
          return;
        }
        if (matchesShortcutCombo(KEYBOARD_SHORTCUT_COMBOS.transcriptSearch, event)) {
          event.preventDefault();
          const origin = event.target;
          const focusComposer = frame().threadProps.onFocusComposer;
          toggleTranscriptSearch(input.props.paneId, () => {
            if (!(origin instanceof HTMLElement) || !origin.isConnected) {
              focusComposer?.();
            } else if (origin instanceof HTMLTextAreaElement) {
              focusComposerInput(origin, { preventScroll: true });
            } else {
              origin.focus({ preventScroll: true });
            }
          });
        }
      }}
    >
      <Show when={!input.props.suggestionComposer}>
        <ChatCommentController
          paneId={input.props.paneId}
          onFocusComposer={frame().threadProps.onFocusComposer}
          visiblePin={(id) => getTranscriptState(input.props.paneId).commentPins?.visiblePin(id)}
          sourceBubbles={frame().commentSourceBubbles}
          props={input.props}
          disabled={!input.props.canSend}
          sessionKey={input.props.sessionKey}
          presented={presented()}
        />
      </Show>
      <div class="chat-workbench">
        <div class="chat-workbench__main">
          <div class="chat-split-container">
            <div class="chat-main">
              <div class="chat-main__conversation-column">
                <Show when={!input.props.detailsEnabled}>
                  <ChatTopbarNotices {...input.props} />
                </Show>
                <Show when={application}>
                  <openclaw-plugin-contributions
                    prop:kind="header"
                    prop:sessionKey={input.props.sessionKey}
                    prop:agentId={input.props.currentAgentId}
                    prop:presented={presented()}
                  />
                </Show>
                <TranscriptSearch
                  search={getTranscriptState(input.props.paneId).search}
                  chat={input.props}
                />
                <div
                  class="chat-main__conversation-frame"
                  ref={[
                    elementRef(input.props.onConversationFrameRef),
                    elementRef(conversationFrame.bind),
                  ]}
                  onBlur={(event) => {
                    if (event.target === event.currentTarget) {
                      handoffRetryFocus = undefined;
                      event.currentTarget.removeAttribute("tabindex");
                    }
                  }}
                >
                  <div class="chat-main__conversation" ref={skillFileHovercard}>
                    <Show when={!input.props.suggestionComposer}>
                      <a
                        class="shell-skip-link chat-composer-skip-link"
                        href={`#${composerTargetId}`}
                        onWheel={forwardWheel}
                        onClick={(event) => {
                          event.preventDefault();
                          frame().threadProps.onFocusComposer?.();
                        }}
                      >
                        {t("chat.actions.skipToComposer")}
                      </a>
                    </Show>
                    <Show when={frame().historyFailed && !frame().transcriptEmpty}>
                      {historyFailure(true)}
                    </Show>
                    <Show
                      when={!(frame().historyFailed && frame().transcriptEmpty)}
                      fallback={historyFailure(false)}
                    >
                      <ChatSurface
                        binding={{
                          "prop:surface": "transcript",
                          "prop:props": {
                            sessionKey: input.props.sessionKey,
                            agentId: input.props.currentAgentId,
                            messages: input.props.messages,
                            stream: input.props.stream,
                            loading: input.props.loading,
                          },
                        }}
                        viewProps={viewProps()}
                        view={ChatTranscript}
                      />
                    </Show>
                    {}
                    <Show when={input.props.onScrollToBottom}>
                      <div class="chat-scroll-to-bottom-wrap" onWheel={forwardWheel}>
                        <button
                          class="chat-scroll-to-bottom"
                          ref={elementRef(bindScrollToLatestButton)}
                          data-visible={input.props.showNewMessages ? "true" : "false"}
                          type="button"
                          inert={!input.props.showNewMessages}
                          aria-hidden={!input.props.showNewMessages ? "true" : "false"}
                          onClick={(event) => {
                            const transcript = getTranscriptElement();
                            if (
                              transcript &&
                              transcript.ownerDocument.activeElement === event.currentTarget
                            ) {
                              transcript.focus({ preventScroll: true });
                            }
                            input.props.onScrollToBottom?.({ smooth: true });
                          }}
                          aria-label={t("chat.actions.scrollToLatest")}
                        >
                          <Icon name="arrowDown" />
                        </button>
                      </div>
                    </Show>
                    <Show when={input.props.detailsEnabled}>
                      <div class="chat-gutter-stack" onWheel={forwardWheel}>
                        <div class="chat-gutter-header">
                          <ChatTopbarNotices {...input.props} />
                        </div>
                      </div>
                    </Show>
                    <div
                      id={composerTargetId}
                      class="chat-footer"
                      onBlur={(event) => event.currentTarget.removeAttribute("tabindex")}
                      ref={[bindComposerFooter, elementRef(input.props.onFooterElementRef)]}
                      onWheel={forwardWheel}
                    >
                      <TemplateSetupComposer chat={input.props}>
                        <ChatSurface
                          binding={{
                            "prop:surface": "composer",
                            "prop:props": {
                              sessionKey: input.props.sessionKey,
                              agentId: input.props.currentAgentId,
                              draft: input.props.draft,
                              canSend: input.props.canSend && !input.props.submitDisabledReason,
                              sending: input.props.sending,
                              disabledReason:
                                input.props.submitDisabledReason ?? input.props.disabledReason,
                              setDraft: input.props.onDraftChange,
                              send: async () => input.props.onSend(),
                              abort: input.props.onAbort,
                            },
                          }}
                          viewProps={viewProps()}
                          view={ChatComposerView}
                          companion={ChatComposerCompanion}
                          replacementRef={replacementComposer.bind}
                        />
                      </TemplateSetupComposer>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
