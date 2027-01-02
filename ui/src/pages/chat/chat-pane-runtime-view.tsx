import {
  createEffect,
  createMemo,
  createSignal,
  Errored,
  lazy,
  Loading,
  onCleanup,
  onSettled,
  Show,
} from "solid-js";
import { createDeferredCore, type Deferred } from "../../../../src/shared/deferred.ts";
import { bootComposerElement, finishBootFrame } from "../../app/boot-composer.ts";
import { chatInputOwnerForContext } from "../../app/chat-input-owner.ts";
import {
  availableLinkReaders,
  availableLinkPreviewReaders,
} from "../../app/link-reader-routing.ts";
import { nativeGatewaysCapability } from "../../app/native-gateways.runtime.ts";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { LoadingState } from "../../components/solid/loading-state.tsx";
import { i18n } from "../../i18n/lib/translate.ts";
import { isChatControlCommand } from "../../lib/chat/commands.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { cancelLayout, yieldAfterLayout } from "../../lib/layout-frame.ts";
import { projectGateway } from "../../lib/reactive/application.ts";
import { projectProgressCard } from "../../lib/reactive/domain-keyed.ts";
import { i18nRevision, t } from "../../lib/reactive/i18n.ts";
import { createParkedProjection } from "../../lib/reactive/parked-projection.ts";
import { projectOwner, projectSource } from "../../lib/reactive/projection.ts";
import { projectTheme } from "../../lib/reactive/theme.ts";
import { useVisiblePoll } from "../../lib/reactive/visible-poll.ts";
import { parseAgentSessionKey } from "../../lib/sessions/session-key.ts";
import { readFailedReply } from "./chat-failed-reply-loader.ts";
import { projectChatFields } from "./chat-field-projection.ts";
import { chatGoalOperations } from "./chat-goals.ts";
import { getChatHistoryLoadState } from "./chat-history-state.ts";
import {
  inlineCommandPresentation,
  type InlineCommandPresentation,
} from "./chat-inline-command-presentation.ts";
import { adoptBootComposer } from "./chat-pane-boot-composer.ts";
import { chatPanePropertyKeys } from "./chat-pane-inputs.ts";
import { PaneLayout } from "./chat-pane-layout-view.tsx";
import type { ChatPaneRuntime } from "./chat-pane-render.ts";
import type { ChatProviderReviewOwner } from "./chat-provider-review-controller.tsx";
import { selectedChatSessionRow } from "./chat-state-route.ts";
import { createComposerQuestions } from "./components/chat-composer-questions.ts";
import { ChatLazyBoundary } from "./components/chat-lazy-boundary.tsx";
import { installChatComposerPickerDismissal } from "./components/chat-picker-overlay.ts";
import { sessionWorkspaceForHost } from "./components/chat-session-workspace-state.ts";
import { activeQueuedMessageEdit, subscribeQueuedMessageEdit } from "./queued-message-edit.ts";
import { notifyRenderLifecycleForTest } from "./render-lifecycle.ts";
import { readChatSessionSnapshot } from "./session-message-cache.ts";
import { resolveChatSnapshotKey } from "./session-snapshot-key.ts";
import { waitForPrewarmedChatSnapshot } from "./session-snapshot-store.ts";
import { splitChatConstruction, yieldChatTask } from "./yield-chat-task.ts";

const ChatComposerCapabilityDialogs = lazy(() => import("./chat-composer-capability-host.tsx"), {
  export: "ChatComposerCapabilityDialogs",
});

const ChatProviderReviewHost = lazy(() => import("./chat-provider-review-controller.tsx"), {
  export: "ChatProviderReviewHost",
});

export function createChatPaneView(runtime: ChatPaneRuntime) {
  for (const owner of [
    runtime.publication,
    runtime.repository,
    runtime.headerPresentation,
    runtime.collaboration,
    runtime.companionIntents,
    runtime.presentation,
    runtime.resetConfirmation,
    runtime.progressVisibility,
    runtime.dashboardPresentation,
    runtime.sessionCreation,
    runtime.swarm,
    runtime.boardPresentation,
    runtime.pendingPanelToggles,
    runtime.workspaceConflicts,
    runtime.mobilePresentation,
  ]) {
    projectChatFields(owner);
  }
  projectChatFields(runtime, [
    ...chatPanePropertyKeys,
    "composerCapabilities",
    "paneWidth",
    "desktopFocus",
    "sessionHydration",
    "dashboardControls",
    "replyNavigationSessionKey",
    "replyNavigationId",
    "revealedMessage",
  ]);
  const [ready, setReady] = createSignal(false);
  let preparedInlineCommands: InlineCommandPresentation | undefined;
  let preparationError: string | undefined;
  let disposed = false;
  let pendingLayout: Promise<void> | undefined;
  let pendingCommit: Deferred<boolean> | undefined;
  let previousFocusComposer: boolean | undefined;
  let focusPending = false;

  function waitForCommit(): Promise<boolean> {
    return (pendingCommit ??= createDeferredCore<boolean>()).promise;
  }

  Object.defineProperty(runtime, "updateComplete", {
    configurable: true,
    get: () =>
      new Promise<boolean>((resolve) => {
        queueMicrotask(() => onSettled(() => resolve(pendingCommit?.promise ?? true)));
      }),
  });
  runtime.awaitDomCommit = () => {
    const promise = waitForCommit();
    queueMicrotask(() =>
      onSettled(() => {
        if (
          pendingCommit?.promise === promise &&
          (disposed ||
            (!pendingLayout && runtime.presented && runtime.presentation.documentVisible))
        ) {
          const finish = pendingCommit;
          pendingCommit = undefined;
          finish.resolve(true);
        }
      }),
    );
    return promise;
  };

  onSettled(() => {
    const gateway = runtime.context.gateway;
    const root = document.documentElement;
    const joinDetails =
      runtime.routeFace === "dashboard" ||
      !root.hasAttribute("data-openclaw-boot-chat") ||
      root.hasAttribute("data-openclaw-boot-reload");
    const scope = !runtime.chatMessagesBySession?.size && runtime.context.readWarmScope?.();
    const pendingSnapshot = waitForPrewarmedChatSnapshot(
      resolveChatSnapshotKey(
        {
          settings: gateway.connection,
          client: scope ? { offlineRecoveryScope: scope } : gateway.snapshot.client,
          hello: gateway.snapshot.hello,
          agentsList: runtime.context.agents.state.agentsList,
        },
        { sessionKey: runtime.sessionKey },
      ),
      joinDetails,
      runtime.ownsRouteComposer && scope && scope === gateway.snapshot.hello?.auth?.recoveryScope
        ? runtime.sessionSnapshotStore
        : undefined,
    );
    if (!pendingSnapshot && !runtime.context.theme.settings.chatInlineCommands) {
      setReady(true);
      return;
    }
    const prepare = async () => {
      await pendingSnapshot;
      if (runtime.context.theme.settings.chatInlineCommands) {
        preparedInlineCommands = await inlineCommandPresentation();
      }
    };
    void prepare()
      .catch((error: unknown) => {
        preparationError = formatUiError(error);
      })
      .finally(() => {
        if (!disposed) {
          setReady(true);
        }
      });
  });
  onCleanup(() => {
    disposed = true;
    cancelLayout(runtime);
    runtime.dispose();
    pendingCommit?.resolve(true);
    pendingCommit = undefined;
  });

  function prepareRender() {
    void waitForCommit();
    focusPending ||= runtime.focusComposer !== previousFocusComposer;
    previousFocusComposer = runtime.focusComposer;
    runtime.chatState.captureRenderChanges();
    runtime.synchronizeInputs({});
  }
  function commitRender() {
    const finish = pendingCommit;
    pendingCommit = undefined;
    const focus = focusPending;
    focusPending = false;
    runtime.afterRender(focus);
    adoptBootComposer(runtime);
    runtime.chatState.commitRender();
    if (runtime.ownsRouteComposer && runtime.transcript.isPositionSettled) {
      finishBootFrame("transcript");
    }
    if (runtime.presented && runtime.presentation.documentVisible) {
      notifyRenderLifecycleForTest(runtime.element, "commit");
    }
    finish?.resolve(true);
  }

  function PreparedPane() {
    if (!runtime.isConnected) {
      runtime.start(preparedInlineCommands, preparationError);
    }
    const initialState = runtime.state;
    const initialCachedSession = Boolean(
      initialState &&
      readChatSessionSnapshot(initialState.chatMessagesBySession, initialState, {
        sessionKey: initialState.sessionKey,
      }),
    );
    const bootComposer = bootComposerElement();
    const splitColdBoot =
      !initialCachedSession &&
      !document.documentElement.hasAttribute("data-openclaw-warm-frame") &&
      bootComposer &&
      splitChatConstruction;
    if (runtime.ownsRouteComposer && !initialCachedSession) {
      finishBootFrame();
    }
    if (!splitColdBoot && (!initialCachedSession || i18n.getLocale() !== "en") && bootComposer) {
      pendingLayout = yieldAfterLayout(runtime);
    }
    const draft = runtime.chatState.composerPersistence.initialRead;
    if (
      draft &&
      runtime.ownsRouteComposer &&
      bootComposer?.value === "" &&
      !initialState?.chatMessage
    ) {
      pendingLayout = pendingLayout ? Promise.all([pendingLayout, draft]).then(() => {}) : draft;
    }
    if (!pendingLayout) {
      return <PreparedFrame />;
    }
    const [mounted, setMounted] = createSignal(false);
    void waitForCommit();
    void pendingLayout.then(() => {
      if (!disposed) {
        setMounted(true);
      }
    });
    function PreparedFrame() {
      pendingLayout = undefined;
      const context = runtime.context;
      onSettled(() => runtime.observeMobileViewport());
      const parentSession = projectOwner(runtime.parentSession, (owner) => owner.read(), Object.is);
      const transcriptPosition = projectOwner(
        runtime.transcript,
        (owner) => owner.isPositionSettled,
        Object.is,
      );
      const repository = createMemo(() => {
        const target = runtime.repository.target;
        return target
          ? projectOwner(target.store, (owner) => owner.get(target.key), Object.is)
          : undefined;
      });
      const publication = createMemo(() => {
        const binding = runtime.publication.binding;
        return binding ? projectOwner(binding, (owner) => owner.view()) : undefined;
      });
      const gateway = projectGateway(context.gateway);
      const theme = projectTheme(context.theme);
      const state = runtime.state;
      const realtime = createMemo(() => {
        const owner = runtime.state?.realtimeTalk;
        return (
          owner && {
            view: projectOwner(
              owner,
              (source) => source.snapshot,
              (previous, next) =>
                Object.entries(previous).every(
                  ([key, value]) =>
                    key === "realtimeTalkConversationState" ||
                    Object.is(value, Reflect.get(next, key)),
                ),
            ),
            conversation: projectOwner(
              owner,
              (source) => source.snapshot.realtimeTalkConversationState.entries,
              Object.is,
            ),
          }
        );
      });
      const readRealtimeTalkConversation = () => realtime()?.conversation.read() ?? [];
      const composerDraft = projectOwner(
        runtime.chatState.composerDraft,
        (source) => source.read(),
        Object.is,
      );
      const controlCommand = createMemo(() => isChatControlCommand(composerDraft.read().draft));
      const attachments = createMemo(() => composerDraft.read().attachments);
      const queuedEdit =
        state &&
        projectSource(state, {
          read: activeQueuedMessageEdit,
          subscribe: subscribeQueuedMessageEdit,
          equality: "revision",
        });
      const swarm = createMemo(() => {
        const hydrator = runtime.swarm.hydrator;
        return hydrator ? projectOwner(hydrator, (owner) => owner) : undefined;
      });
      const board = createMemo(() => {
        const provider = runtime.boardPresentation.provider;
        return provider
          ? [
              projectOwner(provider.snapshot$, (source) => source.value),
              projectOwner(provider.loadError$, (source) => source.value),
            ]
          : [];
      });
      runtime.mountPanelActions();
      runtime.mountToolIcons(() => gateway.read().snapshot);
      const progressScope = createMemo(
        () => {
          gateway.read();
          return runtime.readProgressCardScope();
        },
        {
          equals: (a, b) =>
            a.deferred === b.deferred &&
            a.store === b.store &&
            a.client === b.client &&
            a.hello === b.hello &&
            a.target?.sessionKey === b.target?.sessionKey &&
            a.target?.agentId === b.target?.agentId,
        },
      );
      const progress = projectProgressCard(progressScope);
      const cacheProgress = () => {
        const { target, store, options } = runtime.readProgressCardScope();
        if (target && options.admitAutomaticRead()) {
          runtime.cacheProgressCard(target, store.get(target, "saved"));
        }
      };
      onSettled(() => {
        const stop = progress.subscribe(cacheProgress);
        cacheProgress();
        return stop;
      });
      const composerCapabilities = createMemo(() => {
        const owner = runtime.composerCapabilities;
        return owner && projectOwner(owner, (source) => source);
      });
      const sources = [
        context.plugins,
        context.agents,
        context.config,
        context.overlays,
        context.navigation,
        context.placementStartup,
        context.runtimeConfig,
        runtime.presence,
        state && sessionWorkspaceForHost(state),
        chatInputOwnerForContext(context),
        runtime.sessionDiscussion,
        runtime.questionPromptState,
        state && chatGoalOperations(state),
        runtime.activeSessionResources,
        nativeGatewaysCapability(),
      ].map((source) => source && projectOwner(source, (capability) => capability));
      const retry = createMemo(() =>
        readFailedReply()?.createChatPaneRetryTimer(
          state,
          () => runtime.state,
          () => ({
            draft: composerDraft.read().draft,
            draftRevision: runtime.chatState.composerPersistence.draftRevision,
            ownsComposer: runtime.active && runtime.presented,
            addingCollaborator: runtime.collaboration.addOperation !== undefined,
          }),
          () => {
            const current = gateway.read();
            return `${current.connectionRevision}:${current.snapshot.phase}:${current.snapshot.client?.connectionGeneration}`;
          },
        ),
      );
      onSettled(() => installChatComposerPickerDismissal(runtime.element.ownerDocument));
      const [relativeTime, setRelativeTime] = createSignal(Date.now());
      const minutePoll = useVisiblePoll(60_000, () => setRelativeTime(Date.now()));
      const historyPoll = useVisiblePoll(5_000, () => {
        void runtime.checkQuietRunHistory();
        void runtime.pollCatalogSession();
      });
      const [providerReview, setProviderReview] = createSignal<ChatProviderReviewOwner>();
      const sessionFrame = createParkedProjection(
        () => {
          relativeTime();
          gateway.read();
          publication()?.read();
          repository()?.read();
          parentSession.read();
          transcriptPosition.read();
          progress.read();
          realtime()?.view.read();
          theme.preferences.read();
          controlCommand();
          attachments();
          queuedEdit?.read();
          swarm()?.read();
          board().forEach((source) => source.read());
          i18nRevision();
          sources.forEach((source) => source?.read());
          composerCapabilities()?.read();
          prepareRender();
          return runtime.render(providerReview, readRealtimeTalkConversation, retry()?.retryTimer);
        },
        () => runtime.presented && runtime.presentation.documentVisible,
      );
      const frame = createParkedProjection(
        () => ({ layout: sessionFrame().layout }),
        () => runtime.presented && runtime.presentation.documentVisible,
      );
      const reviewVisited = createMemo<boolean>((previous) => {
        const source = sessionFrame().providerReviewSource;
        return previous || Boolean(source && selectedChatSessionRow(source.state)?.providerReview);
      });
      const questions = createComposerQuestions(
        runtime.presentationId,
        () => sessionFrame().sessionChat ?? null,
        () => frame().layout?.primary.chat.transcriptVisible,
      );
      if (!splitColdBoot) {
        return <MountedPane />;
      }
      const [constructed, setConstructed] = createSignal(false);
      onSettled(() => {
        frame();
        pendingLayout = yieldChatTask().then(() => {
          pendingLayout = undefined;
          if (!disposed) {
            setConstructed(true);
          }
        });
      });
      return (
        <Show
          when={constructed()}
          fallback={<LoadingState route composer={runtime.ownsRouteComposer} />}
        >
          <MountedPane />
        </Show>
      );
      function MountedPane() {
        const messageRoute = createMemo(() =>
          runtime.routeMessageId
            ? projectOwner(
                context.router,
                (router) => router.getState().matches[0]?.location,
                Object.is,
              )
            : undefined,
        );
        const selection = createMemo(() => {
          const location = messageRoute()?.read();
          if (!location) {
            return undefined;
          }
          const search = new URLSearchParams(location.search);
          const id = search.get("message");
          if (!id || id !== runtime.routeMessageId) {
            return undefined;
          }
          const fragment = new URLSearchParams(location.hash.slice(1));
          return {
            id,
            location,
            transcript: search.get("transcript"),
            passage: fragment.has("hit") ? fragment.getAll("line").join(",") : undefined,
          };
        });
        let opened: ReturnType<typeof selection>;
        let revealedRetry: typeof runtime.history.olderError;
        createEffect(
          () => {
            const layout = frame();
            const presented = runtime.presented;
            const selected =
              runtime.routeMessageId &&
              presented &&
              state &&
              getChatHistoryLoadState(state).phase === "committed"
                ? selection()
                : undefined;
            const followingPassage = selected && runtime.replyNavigationId === selected.id;
            return {
              frame: layout,
              presented,
              selected,
              followingPassage,
              ready:
                selected &&
                (transcriptPosition.read() || !state?.chatMessages.length || followingPassage),
            };
          },
          (next, previous) => {
            if (next.frame !== previous?.frame) {
              commitRender();
            }
            const target = next.selected;
            if (!target) {
              opened = undefined;
            } else if (
              next.ready &&
              target.location.pathname === window.location.pathname &&
              target.location.search === window.location.search
            ) {
              const previousTarget = opened;
              const sameMessage =
                target.id === previousTarget?.id && target.transcript === previousTarget.transcript;
              const failure =
                target.transcript === state?.currentSessionId ? runtime.history.olderError : null;
              if (sameMessage && failure?.retryMessage) {
                if (!next.followingPassage && revealedRetry !== failure) {
                  revealedRetry = failure;
                  runtime.revealHistoryRetry();
                }
              } else if (
                !sameMessage ||
                (!next.followingPassage &&
                  (target.location.pathname !== previousTarget.location.pathname ||
                    target.passage !== previousTarget.passage))
              ) {
                void runtime.openReplyMessage(target.id, new URL(window.location.href));
              }
              opened = target;
            }
            if (next.presented) {
              minutePoll.start();
              historyPoll.start();
            } else {
              minutePoll.stop();
              historyPoll.stop();
            }
          },
        );
        return (
          <openclaw-link-reader-hovercard-provider
            data-cached-session={initialCachedSession ? "true" : "false"}
            prop:client={
              gateway.read().snapshot.phase === "connected" ? gateway.read().snapshot.client : null
            }
            prop:readers={availableLinkPreviewReaders(gateway.read().snapshot)}
            prop:claimedReaders={availableLinkReaders(gateway.read().snapshot)}
            prop:pagePreviewContext={context}
            prop:agentId={runtime.agentId ?? parseAgentSessionKey(runtime.sessionKey)?.agentId}
            prop:sessionKey={runtime.sessionKey}
          >
            <PaneLayout
              layout={frame().layout}
              sessionChat={sessionFrame().sessionChat ?? undefined}
              questions={questions}
            />
            <Show when={reviewVisited()}>
              <Errored
                fallback={(error, reset) => (
                  <InlineAlert tone="danger" role="alert">
                    {formatUiError(error())}
                    <button class="btn btn--sm" type="button" onClick={reset}>
                      {t("common.retry")}
                    </button>
                  </InlineAlert>
                )}
              >
                <Loading>
                  <ChatProviderReviewHost
                    source={() => sessionFrame().providerReviewSource}
                    readState={() => runtime.state}
                    onReady={(owner) => setProviderReview(owner)}
                  />
                </Loading>
              </Errored>
            </Show>
            <Show when={sessionFrame().capabilityDialogs}>
              {(dialogs) => (
                <ChatLazyBoundary>
                  <ChatComposerCapabilityDialogs {...dialogs()} />
                </ChatLazyBoundary>
              )}
            </Show>
          </openclaw-link-reader-hovercard-provider>
        );
      }
    }

    return (
      <Show when={mounted()} fallback={<LoadingState route composer={runtime.ownsRouteComposer} />}>
        <PreparedFrame />
      </Show>
    );
  }

  return (
    <Show when={ready()} fallback={<LoadingState route composer={runtime.ownsRouteComposer} />}>
      <PreparedPane />
    </Show>
  );
}
