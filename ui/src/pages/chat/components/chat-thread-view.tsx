import type { JSX } from "@solidjs/web";
import {
  merge,
  For,
  Loading,
  Show,
  lazy,
  createMemo,
  createSignal,
  onSettled,
  useContext,
} from "solid-js";
import { routeIdFromPath } from "../../../app-route-paths.ts";
import { handleMarkdownCodeBlockClick } from "../../../components/markdown-code-blocks.ts";
import {
  linkReaderPrefetchRef as createLinkReaderPrefetchRef,
  markdownBlocksRef as createMarkdownBlocksRef,
} from "../../../components/markdown-element-refs-solid.ts";
import {
  markdownFileLinkFromEvent,
  markdownFileLinkFromKeyboardEvent,
} from "../../../components/markdown-file-links.ts";
import {
  markdownSessionLinkFromEvent,
  markdownSessionLinkFromKeyboardEvent,
} from "../../../components/markdown-session-links.ts";
import { handleMarkdownTableInteraction } from "../../../components/markdown-tables.ts";
import { LoadingState } from "../../../components/solid/loading-state.tsx";
import { PanelLoadingSkeleton } from "../../../components/solid/panel-loading-skeleton.tsx";
import type { TemplateReference } from "../../../components/template-reference-surface.tsx";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import { cancelLayout, scheduleLayout } from "../../../lib/layout-frame.ts";
import {
  anchorFromNavigationEvent,
  shouldHandleNavigationClick,
} from "../../../lib/navigation-click.ts";
import { elementRef } from "../../../lib/reactive/element-ref.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { createParkedProjection } from "../../../lib/reactive/parked-projection.ts";
import { projectOwner, projectSource } from "../../../lib/reactive/projection.ts";
import { createTimeout } from "../../../lib/reactive/timers.ts";
import { TemplateCreatorReview } from "../../templates/creator-review.tsx";
import {
  hasAutomationActivity,
  loadAutomationProjection,
  type AutomationProjection,
} from "../chat-automation-projection-loader.ts";
import { nativeHistoryMessagePosition } from "../chat-history-pagination.ts";
import { usePanePresentation } from "../chat-pane-presentation.ts";
import {
  getExpandedToolCards,
  getExpandedUserMessages,
  getExpansionStateVersion,
  subscribeExpansionState,
} from "../chat-thread.ts";
import { retainLinkFaviconCache } from "../link-favicon-cache.ts";
import { splitChatConstruction, yieldChatTask } from "../yield-chat-task.ts";
import { ChatConversationLoading } from "./chat-conversation-loading.tsx";
import { ChatConversationMobile } from "./chat-conversation-presentation.ts";
import {
  CHAT_CONTEXT_BOUNDARY_HEIGHT_PX,
  CHAT_HISTORY_BOUNDARY_HEIGHT_PX,
  ChatHistoryBoundary,
} from "./chat-history-boundary.tsx";
import { handoffRetiringChatHistoryAction } from "./chat-history-focus.ts";
import { ChatErrorBoundary } from "./chat-lazy-boundary.tsx";
import { ChatPositionRail } from "./chat-position-rail-solid.tsx";
import { watchChatSearchHighlight } from "./chat-search-highlight.ts";
import {
  getTranscriptState,
  handleTranscriptContextMenu,
  handleTranscriptCopy,
  handleTranscriptSelectionMouseDown,
  handleTranscriptPointerUp,
  registerTranscriptElement,
  type ChatThreadProps,
} from "./chat-thread-interactions.ts";
import type { ChatTranscript } from "./chat-transcript-controller.ts";
import { resolveTranscriptAvatarPlacement } from "./chat-transcript-identity.ts";
import { projectChatTranscript } from "./chat-transcript-projection.ts";
import type { TranscriptHeader } from "./chat-transcript-session.ts";
import { resolveAssistantDisplayAvatar } from "./chat-welcome.ts";
import { WIDGET_COMMENT_INTENT, type WidgetCommentIntent } from "./widget-comment-intent.ts";
import "../../../styles/chat/selection-annotations.css";

registerEnglishCatalog(registerChatComposerEnglish);
registerEnglishCatalog(registerChatSessionEnglish);

const TemplateReferenceView = lazy(
  () => import("../../../components/template-reference-view.tsx"),
  { export: "TemplateReferenceView" },
);

const ChatCommentPins = lazy(() => import("./chat-comment-pins.tsx"), {
  export: "ChatCommentPins",
});

const EMPTY_ENTRY_KEYS: ReadonlyMap<string, string> = new Map();

function navigateCronRunLink(event: Event, props: ChatThreadProps): boolean {
  const anchor = anchorFromNavigationEvent(event);
  if (!props.onNavigate || !anchor?.hasAttribute("data-cron-run-link")) {
    return false;
  }
  event.preventDefault();
  props.onNavigate("cron", { search: anchor.search });
  return true;
}

function navigatePluginLink(event: MouseEvent, props: ChatThreadProps): void {
  const anchor = anchorFromNavigationEvent(event);
  if (
    !props.onNavigate ||
    !anchor ||
    anchor.hasAttribute("download") ||
    (anchor.target && anchor.target !== "_self")
  ) {
    return;
  }
  const url = URL.parse(anchor.href, window.location.href);
  if (
    !url ||
    url.origin !== window.location.origin ||
    routeIdFromPath(url.pathname, props.basePath) !== "plugin"
  ) {
    return;
  }
  event.preventDefault();
  props.onNavigate("plugin", { pathname: url.pathname, search: url.search, hash: url.hash });
}

function openManagedArtifactLink(event: Event, props: ChatThreadProps): boolean {
  const anchor = anchorFromNavigationEvent(event);
  if (!anchor || anchor.hasAttribute("download") || !props.onOpenManagedArtifact?.(anchor.href)) {
    return false;
  }
  event.preventDefault();
  return true;
}

type ChatThreadInput = {
  props: ChatThreadProps;
  transcript: ChatTranscript;
  bindViewport?: (element: HTMLDivElement) => () => void;
  historySupplement?: TranscriptHeader;
  children?: JSX.Element;
};

export function ChatThread(input: ChatThreadInput) {
  const initialRestoring = Boolean(input.props.restoring);
  const heldWarmBoot =
    initialRestoring &&
    document.documentElement.getAttribute("data-openclaw-warm-frame") === "holding";
  const initialReady =
    (initialRestoring && !heldWarmBoot) || Boolean(input.props.initialSubmission);
  const [ready, setReady] = createSignal(initialReady);
  const needsAutomation = createMemo(
    () =>
      input.props.messages.some(hasAutomationActivity) ||
      input.props.toolMessages.some(hasAutomationActivity),
  );
  const projectAutomations = createMemo(
    () => (needsAutomation() ? loadAutomationProjection().catch(() => undefined) : undefined),
    { loadingValue: undefined },
  );
  const isPresented = usePanePresentation(() => input.props.transcriptVisible ?? true);
  const reveal = createTimeout(() => {
    if (isPresented()) {
      setReady(true);
    }
  });
  return (
    <div class="chat-thread-viewport" ref={[elementRef(input.props.onScrollPortRef)]}>
      <Show when={ready() || isPresented()}>
        {(_presented) => {
          onSettled(() => {
            let active = true;
            if (heldWarmBoot) {
              void yieldChatTask().then(() => {
                if (active && isPresented()) {
                  setReady(true);
                }
              });
            } else {
              scheduleLayout(reveal, () => () => reveal.schedule());
            }
            return () => {
              active = false;
              cancelLayout(reveal);
              reveal.cancel();
            };
          });
          return (
            <>
              {ready() ? (
                <ChatErrorBoundary>
                  <ChatThreadContent
                    {...input}
                    presented={isPresented()}
                    projectAutomations={projectAutomations()}
                  />
                </ChatErrorBoundary>
              ) : (
                <div
                  class={[
                    "chat-thread",
                    {
                      "chat-thread--annotations": input.props.commentAttachments !== undefined,
                      "chat-thread--direct": resolveTranscriptAvatarPlacement(input.props, [])
                        .isDirectThread,
                    },
                  ]}
                  ref={[elementRef(input.bindViewport)]}
                >
                  {!heldWarmBoot && input.props.selectedSession?.hasMessages === true && (
                    <div class="chat-thread-content">
                      <div class="chat-thread-inner">
                        <ChatConversationLoading route />
                      </div>
                    </div>
                  )}
                </div>
              )}
            </>
          );
        }}
      </Show>
    </div>
  );
}

function publishLoadingColumn(element: HTMLDivElement) {
  const observer = new ResizeObserver(() => {
    if (element.clientWidth) {
      element
        .closest<HTMLElement>(".chat-main__conversation")
        ?.style.setProperty("--chat-footer-column-width", `${element.clientWidth}px`);
    }
  });
  observer.observe(element);
  return () => observer.disconnect();
}

function ChatThreadContent(
  input: ChatThreadInput & { presented: boolean; projectAutomations?: AutomationProjection },
) {
  const mobile = useContext(ChatConversationMobile);
  const [templateIntent, setTemplateIntent] = createSignal<TemplateReference | null>(null);
  function handleTemplateReference(event: Event) {
    const anchor = anchorFromNavigationEvent(event);
    const client = input.props.gatewayClient;
    if (
      !anchor?.matches("a.markdown-template-link") ||
      !client ||
      !input.props.applicationContext
    ) {
      return false;
    }
    if (event.type === "click") {
      event.preventDefault();
    }
    setTemplateIntent({ anchor, client, sessionKey: input.props.sessionKey, type: event.type });
    return true;
  }
  const [root, setRoot] = createSignal<HTMLDivElement>();
  let stopSelectionGesture: (() => void) | undefined;
  const historyIntent = (event: Event) => input.props.onHistoryIntent?.(event);
  const paneId = createMemo(() => input.props.paneId);
  onSettled(() => {
    const element = root();
    const unregister = element && registerTranscriptElement(paneId(), element);
    const stopWidgetComments =
      element &&
      listen(element, WIDGET_COMMENT_INTENT, (event) => {
        if (!(event instanceof CustomEvent) || !input.presented || !input.props.onAddToChat) {
          return;
        }
        const widget: WidgetCommentIntent = event.detail;
        event.stopPropagation();
        event.preventDefault();
        input.props.onAddToChat(
          { text: widget.text, start: 0, end: widget.text.length },
          widget.anchor,
          widget,
        );
      });
    return () => {
      unregister?.();
      stopWidgetComments?.();
    };
  });
  const search = createMemo(() =>
    projectOwner(getTranscriptState(paneId()).search, (owner) => owner.snapshot, Object.is),
  );
  const transcript = createMemo(() => input.transcript);
  const geometry = createMemo(() => projectOwner(transcript(), (owner) => owner));
  const presentation = createMemo(
    () =>
      input.transcript.renderSession(input.props.sessionKey, (session) => ({
        session,
        maps: [
          getExpandedToolCards(input.props.sessionKey),
          getExpandedUserMessages(input.props.sessionKey),
          session.expandedAssistantMessages,
        ],
      })),
    {
      equals: (previous, next) =>
        previous.session === next.session &&
        previous.maps.every((value, index) => value === next.maps[index]),
    },
  );
  const expansions = createMemo(() =>
    presentation().maps.map((values) =>
      projectSource(values, {
        read: getExpansionStateVersion,
        subscribe: subscribeExpansionState,
        equality: Object.is,
      }),
    ),
  );
  const expansionVersions = createParkedProjection(
    () => expansions().map((expansion) => expansion.read()),
    () => {
      const visible = input.props.transcriptVisible ?? true;
      return typeof visible === "object" ? visible.isPresented() : visible;
    },
  );
  const splitColdRows =
    !input.props.restoring && !input.props.initialSubmission && splitChatConstruction;
  const started = splitColdRows ? performance.now() : 0;
  const [expandedContext, setExpandedContext] = createSignal<string | undefined>(undefined);
  const localMessages = createMemo(() => {
    if (input.props.selectedSession?.createdSurface !== "side-chat") {
      return undefined;
    }
    const messages = input.props.messages;
    const local = messages.filter((message) => !nativeHistoryMessagePosition(message)?.inherited);
    return local.length === messages.length ? undefined : local;
  });
  const contextExpanded = () =>
    expandedContext() === input.props.sessionKey || search().read().open;
  const collapsed = () => localMessages() !== undefined && !contextExpanded();
  const contextThread = createMemo(() => {
    const messages = localMessages();
    if (!messages) {
      return input.props;
    }
    const thread = merge(input.props, { messages });
    return thread;
  });
  const current = createMemo(() => {
    const searchState = search().read();
    const { session } = presentation();
    const thread = collapsed() ? contextThread() : input.props;
    const projection = projectChatTranscript(
      thread,
      session,
      searchState,
      input.projectAutomations,
    );
    expansionVersions();
    if (projection.isEmpty || projection.isLoading) {
      session.entryAnimations.sync(
        EMPTY_ENTRY_KEYS,
        input.props.announceTranscript !== false && !projection.searchOpen && !input.props.loading,
      );
    }
    return { session, projection };
  });
  const [renderReady, setRenderReady] = createSignal(
    !splitColdRows || performance.now() - started <= 15,
  );
  onSettled(() => {
    if (!renderReady()) {
      void yieldChatTask().then(() => setRenderReady(true));
    }
  });
  const showLoadingSkeleton = createMemo(() => current().projection.showLoadingSkeleton);
  const isLoading = createMemo(() => current().projection.isLoading);
  const isEmpty = createMemo(() => current().projection.isEmpty);
  const noSearchMatches = createMemo(() => current().projection.noSearchMatches());
  const routeLoading = createMemo(() => input.props.routeLoadingSkeleton && showLoadingSkeleton());
  const commentPins = () =>
    input.props.commentAttachments?.some((attachment) => attachment.selectionAnnotation);
  const prefetchRef = createLinkReaderPrefetchRef(() => [
    input.props.sessionKey,
    current().projection.showLoadingSkeleton ? false : (input.props.transcriptVisible ?? true),
    Boolean(input.props.gatewayClient?.connected),
  ]);
  const markdownRef = createMarkdownBlocksRef(
    () => input.props.transcriptVisible ?? true,
    (links) => input.props.onWorkspaceFileLinks?.(links),
    () => input.props.workspaceFileLinkScope,
  );
  const headerContent = (
    <>
      <Show when={!collapsed()}>
        <Show when={input.props.historyPagination} fallback={input.historySupplement?.content}>
          {(pagination) => (
            <ChatHistoryBoundary
              {...pagination()}
              bindAction={(button) => handoffRetiringChatHistoryAction(button, root)}
            />
          )}
        </Show>
      </Show>
      <Show when={localMessages() && !search().read().open}>
        <div class="chat-history-boundary chat-history-boundary--context">
          <span class="chat-history-boundary__line" aria-hidden="true" />
          <button
            type="button"
            class="chat-history-boundary__action"
            aria-expanded={contextExpanded() ? "true" : "false"}
            onClick={() =>
              setExpandedContext(contextExpanded() ? undefined : input.props.sessionKey)
            }
          >
            {contextExpanded() ? t("chat.thread.hideContext") : t("chat.thread.showContext")}
          </button>
          <span
            class="chat-history-boundary__line chat-history-boundary__line--trailing"
            aria-hidden="true"
          />
        </div>
      </Show>
    </>
  );
  const historyHeader = (): TranscriptHeader | null => {
    const height = collapsed()
      ? 0
      : input.props.historyPagination
        ? CHAT_HISTORY_BOUNDARY_HEIGHT_PX
        : (input.historySupplement?.height ?? 0);
    const contextHeight =
      localMessages() && !search().read().open ? CHAT_CONTEXT_BOUNDARY_HEIGHT_PX : 0;
    return height + contextHeight === 0
      ? null
      : { content: headerContent, height: height + contextHeight };
  };
  const contents = createMemo(() => {
    if (!renderReady()) {
      return (
        <div class="chat-thread-inner" ref={[elementRef(publishLoadingColumn)]}>
          {input.props.selectedSession?.hasMessages === true && <ChatConversationLoading route />}
        </div>
      );
    }
    geometry().read();
    if (routeLoading() && mobile()) {
      return (
        <div class="chat-thread-inner">
          <ChatConversationLoading route />
        </div>
      );
    }
    if (isLoading() || isEmpty()) {
      return (
        <div class="chat-thread-inner" ref={[elementRef(publishLoadingColumn)]}>
          {isEmpty() && !showLoadingSkeleton() ? historyHeader()?.content : undefined}
          {showLoadingSkeleton() ? (
            mobile() ? (
              <ChatConversationLoading route={false} />
            ) : routeLoading() ? (
              <LoadingState messagesOnly />
            ) : (
              <PanelLoadingSkeleton variant="chat" label={t("chat.thread.loading")} />
            )
          ) : undefined}
          {isEmpty() && !collapsed() && !showLoadingSkeleton() && !noSearchMatches() ? (
            <div class="agent-chat__empty">{t("chat.thread.noMessages")}</div>
          ) : undefined}
        </div>
      );
    }
    return current().projection.renderRows(historyHeader());
  });
  const announcement = createMemo(() => {
    contents();
    return current().session.liveAnnouncement;
  });
  return (
    <>
      <Show when={input.presented && root()}>
        {(element) => {
          onSettled(() => {
            const initialStopSearch = watchChatSearchHighlight(
              element(),
              getTranscriptState(paneId()).search,
            );
            return () => {
              initialStopSearch();
              setTemplateIntent(null);
            };
          });
          return null;
        }}
      </Show>
      <Show when={input.props.fetchLinkFavicon} keyed>
        {(fetcher) => {
          onSettled(() => retainLinkFaviconCache(fetcher));
          return null;
        }}
      </Show>
      <div
        ref={[
          elementRef((element: HTMLDivElement) => {
            setRoot(element);
            const releaseViewport = input.bindViewport?.(element);
            const stopHistory = ["wheel", "touchstart", "touchmove"].map((type) =>
              listen(element, type, historyIntent, { passive: true }),
            );
            return () => {
              stopSelectionGesture?.();
              stopHistory.forEach((stop) => stop());
              releaseViewport?.();
            };
          }),
          markdownRef,
          prefetchRef,
          elementRef(input.props.onScrollPortRef),
        ]}
        class={[
          "chat-thread",
          {
            "chat-thread--direct": current().projection.isDirectThread,
            "chat-thread--route-loading": mobile() && routeLoading(),
            "chat-thread--comment-pins": commentPins(),
            "chat-thread--annotations": input.props.commentAttachments !== undefined,
          },
        ]}
        role="log"
        data-restoring={input.props.restoring ? "" : undefined}
        aria-label={t("chat.sidePanel.conversation")}
        aria-live="off"
        aria-relevant="additions"
        tabindex={0}
        onPointerOver={handleTemplateReference}
        onFocusIn={(event) => {
          handleTemplateReference(event);
          current().session.handleFocusIn(event);
        }}
        onFocusOut={(event) => {
          current().session.handleFocusOut(event);
        }}
        onKeyDown={(event) => {
          if (
            event.target instanceof Element &&
            event.target.matches("openclaw-diagram-viewport")
          ) {
            input.props.onHistoryIntent?.(event);
            return;
          }
          if (
            !event.defaultPrevented &&
            !event.isComposing &&
            !event.altKey &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.shiftKey &&
            (event.key === "Enter" || event.key === " ") &&
            openManagedArtifactLink(event, input.props)
          ) {
            return;
          }
          if (
            !event.defaultPrevented &&
            !event.isComposing &&
            (event.key === "Enter" || event.key === " ") &&
            navigateCronRunLink(event, input.props)
          ) {
            return;
          }
          const target = markdownFileLinkFromKeyboardEvent(event);
          if (target) {
            input.props.onOpenWorkspaceFile?.(target);
            return;
          }
          const sessionTarget = markdownSessionLinkFromKeyboardEvent(event, input.props.basePath);
          if (sessionTarget) {
            input.props.onOpenSessionLink?.(sessionTarget);
            return;
          }
          input.props.onHistoryIntent?.(event);
        }}
        onTouchEnd={(event) => input.props.onHistoryIntent?.(event)}
        onTouchCancel={(event) => input.props.onHistoryIntent?.(event)}
        onClick={(event) => {
          handleMarkdownCodeBlockClick(event);
          handleMarkdownTableInteraction(event);
          const navigation = shouldHandleNavigationClick(event);
          if (
            navigation &&
            (handleTemplateReference(event) ||
              openManagedArtifactLink(event, input.props) ||
              navigateCronRunLink(event, input.props))
          ) {
            return;
          }
          const target = markdownFileLinkFromEvent(event);
          if (target) {
            input.props.onOpenWorkspaceFile?.(target);
            return;
          }
          const sessionTarget = markdownSessionLinkFromEvent(event, input.props.basePath);
          if (sessionTarget && navigation) {
            event.preventDefault();
            input.props.onOpenSessionLink?.(sessionTarget);
          } else if (navigation) {
            navigatePluginLink(event, input.props);
          }
        }}
        onMouseDown={(event) => {
          stopSelectionGesture?.();
          stopSelectionGesture = handleTranscriptSelectionMouseDown(event);
        }}
        onPointerDown={(event) => {
          if (event.button === 2 && event.target instanceof Element) {
            event.target.setPointerCapture(event.pointerId);
          }
        }}
        onCopy={handleTranscriptCopy}
        onContextMenu={(event) =>
          handleTranscriptContextMenu(
            event,
            input.props,
            presentation().session.messageElements.elements.values(),
          )
        }
        onPointerUp={(event) =>
          handleTranscriptPointerUp(
            event,
            input.props,
            presentation().session.messageElements.elements.values(),
          )
        }
      >
        <span
          ref={[elementRef(input.props.onTranscriptAnnouncementRef)]}
          class="chat-transcript-announcement sr-only"
          role="status"
          aria-live={input.props.announceTranscript !== false ? "polite" : "off"}
          aria-atomic="true"
        >
          <Show when={announcement()} keyed>
            {(entry) => <span>{entry.text}</span>}
          </Show>
        </span>
        <span
          class="chat-delivery-announcement sr-only"
          role="status"
          aria-live={input.props.announceTranscript !== false ? "polite" : "off"}
          aria-atomic="false"
          aria-relevant="additions"
        >
          <For each={current().projection.pendingDeliveryKeys}>
            {() => <span>{t("chat.queue.states.waitingToSend")}</span>}
          </For>
        </span>
        <ChatPositionRail
          positions={current().projection.positionIndex}
          transcript={current().session}
          assistant={{
            ...resolveAssistantDisplayAvatar(input.props),
            name: input.props.assistantName,
          }}
        />
        <div class="chat-thread-content">
          <Show when={noSearchMatches()}>
            <div class="chat-thread-inner agent-chat__empty" role="status">
              {t("chat.thread.noMatches")}
            </div>
          </Show>
          {contents()}
          {input.children}
          <Show when={input.props.applicationContext}>
            {(context) => (
              <TemplateCreatorReview context={context()} sessionKey={input.props.sessionKey} />
            )}
          </Show>
        </div>
        <Show when={commentPins() ? getTranscriptState(paneId()) : undefined} keyed>
          {(threadState) => (
            <Loading>
              <ChatCommentPins
                threadState={threadState}
                transcript={current().session}
                attachments={input.props.commentAttachments}
                sessionKey={input.props.sessionKey}
                disabled={input.props.commentsDisabled ?? false}
              />
            </Loading>
          )}
        </Show>
      </div>
      <Show when={templateIntent()}>
        <TemplateReferenceView
          presented={input.presented}
          source={() => input.props}
          intent={templateIntent()!}
          onDismiss={() => setTemplateIntent(null)}
        />
      </Show>
    </>
  );
}
