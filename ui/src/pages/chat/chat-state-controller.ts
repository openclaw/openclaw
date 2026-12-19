import { registerControlUiReloadGuard } from "../../app/document-reload-guard.ts";
import { t } from "../../i18n/index.ts";
import { MAX_DURABLE_DRAFT_ATTACHMENT_BYTES } from "../../lib/chat/attachment-storage.ts";
import type { ChatGoalDraftMode, ChatQueueItem, HumanMention } from "../../lib/chat/chat-types.ts";
import { createComposerDraftSource } from "../../lib/chat/composer-draft-changes.ts";
import { parseStoredChatOutboxScope } from "../../lib/chat/outbox-store.ts";
import { resolveStoredUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import { showToast } from "../../lib/toast.ts";
import { disposeSelectedSessionMessageSubscription } from "./chat-history-subscription.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { subscribeChatOutboxQueue } from "./chat-outbox-queue.ts";
import { loadPrivateDraftReview } from "./chat-outbox-reload-recovery.ts";
import { getChatPendingInputs } from "./chat-pending-inputs.ts";
import { stopChatRealtimeTalk } from "./chat-realtime.ts";
import { chatRunPresentation } from "./chat-run-presentation.ts";
import { activeChatRunStartupStatus } from "./chat-run-startup.ts";
import { isChatRunWorking } from "./chat-run-working.ts";
import { snapshotChatAttachments } from "./chat-send-composer.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { invalidateImageLightbox } from "./chat-state-page.ts";
import { resolveChatAgentId } from "./chat-state-route.ts";
import {
  chatDraftAttachmentBytes,
  resolveChatAttachmentLimits,
  showDraftAttachmentBudgetRefusal,
} from "./components/chat-attachment-admission.ts";
import { ChatAttachmentReadLifecycle } from "./components/chat-attachment-reads.ts";
import { releaseChatMediaResourceOwner } from "./components/chat-message-media.ts";
import {
  clearSessionWorkspacePreviews,
  clearWorkspaceTimer,
} from "./components/chat-session-workspace-state.ts";
import { draftMetadata, markChatComposerEdit } from "./composer-draft-storage.ts";
import { chatAttachmentPayloadSignature } from "./composer-draft.ts";
import {
  captureChatComposerOwner,
  isChatComposerOwnerCurrent,
  isIncognitoComposerScope,
} from "./composer-persistence-state.ts";
import { ChatComposerPersistence } from "./composer-persistence.ts";
import { activeChatInputRecall, chatDraftForPersistence } from "./input-history.ts";
import { activeQueuedMessageEdit, subscribeQueuedMessageEdit } from "./queued-message-edit.ts";
import {
  type AfterCommitEffect,
  notifyRenderLifecycleForTest,
  type RenderLifecycle,
} from "./render-lifecycle.ts";
import { hasDirectSessionRun } from "./run-lifecycle.ts";
import { cancelChatScroll, scheduleCommittedChatScroll } from "./scroll.ts";

const goalEditRecalls = new WeakMap<
  ChatGoalDraftMode,
  Pick<ChatPageHost, "chatMessage" | "chatMentions" | "chatInputRecall">
>();

type ChatRenderLifecycleScope = Set<() => void>;

function transcriptSources(state: ChatPageHost): readonly unknown[] {
  return [
    getChatPendingInputs(state)?.page,
    state.chatMessages,
    state.chatToolMessages,
    state.chatStreamSegments,
    state.chatReasoning,
    state.guardianNotices,
    state.realtimeTalk.snapshot.realtimeTalkConversationState.entries,
  ];
}

export function createChatState<TState extends ChatPageHost>(
  renderer: {
    awaitDomCommit: () => Promise<unknown>;
  },
  onStateChange?: () => void,
  onQueuedMessageDiscarded?: (item: ChatQueueItem) => void,
) {
  let stateValue: TState | undefined;
  const emptyMentions: readonly HumanMention[] = [];
  const composerDraft = createComposerDraftSource(() => ({
    draft: stateValue?.chatMessage ?? "",
    mentions: stateValue?.chatMentions ?? emptyMentions,
    attachments: stateValue?.chatAttachments ?? [],
    pendingAttachmentReads: attachmentReadsValue.pendingReads,
    attachmentReadRevision: attachmentReadsValue.revision,
    goalDraftMode: stateValue?.chatGoalDraftMode,
  }));
  const attachmentChanged = () => {
    if (disposed) {
      return;
    }
    publishStateEffects();
  };
  let attachmentReadsValue = new ChatAttachmentReadLifecycle(attachmentChanged);
  let attachmentDestination: ReturnType<typeof captureAttachmentDestination> | undefined;
  let publishedDraft: ReturnType<typeof composerDraft.read> | undefined;
  let publishedAttachmentReads: ChatAttachmentReadLifecycle | undefined;
  const composerPersistence = new ChatComposerPersistence(
    () => stateValue,
    () => {
      if (disposed || !stateValue) {
        return;
      }
      publishComposerDraft();
      onStateChange?.();
    },
    composerDraft.subscribe,
  );
  let privateDraftReview: { controller: AbortController; isCurrent: () => boolean } | undefined;
  let previousChatLoading = false;
  let previousTranscriptSources: readonly unknown[] = [];
  let previousChatStream: string | null = null;
  let pendingScroll: { force: boolean; contentChanged: boolean } | undefined;
  let pendingScrollCommit: (() => void) | undefined;
  const cleanups: Array<() => void> = [];
  let disposed = false;
  let renderLifecycleScope: ChatRenderLifecycleScope | undefined;
  let releaseRunPublication: (() => void) | undefined;

  const api = {
    composerPersistence,
    composerDraft,

    setGoalDraftMode(this: void, mode: ChatGoalDraftMode | null) {
      const state = stateValue;
      if (!state) {
        return;
      }
      const current = state.chatGoalDraftMode;
      if (mode?.action === "edit") {
        const recall = activeChatInputRecall(state);
        const edit = {
          ...mode,
          previousDraft: {
            ...(recall?.draft ?? mode.previousDraft),
            chatAttachments: snapshotChatAttachments(state.chatAttachments),
            attachmentSignature: chatAttachmentPayloadSignature(state.chatAttachments),
          },
        };
        if (recall) {
          goalEditRecalls.set(edit, {
            chatMessage: mode.previousDraft.chatMessage,
            chatMentions: mode.previousDraft.chatMentions,
            chatInputRecall: { ...recall, pending: undefined },
          });
        }
        state.chatGoalDraftMode = edit;
        state.chatMentions = emptyMentions;
        state.chatInputRecall = undefined;
      } else {
        state.chatGoalDraftMode = mode;
        if (current?.action === "edit") {
          const recall = goalEditRecalls.get(current);
          const draft = recall ?? current.previousDraft;
          state.chatMessage = draft.chatMessage;
          state.chatMentions = draft.chatMentions;
          state.chatInputRecall = recall?.chatInputRecall;
          const originals = current.previousDraft.chatAttachments;
          if (originals) {
            const originalIds = new Set(originals.map(({ id }) => id));
            state.chatAttachments = [
              ...originals,
              ...state.chatAttachments.filter(({ id }) => !originalIds.has(id)),
            ];
          }
          goalEditRecalls.delete(current);
        }
      }
      composerPersistence.schedule();
      publishComposerDraft();
    },

    get disposed() {
      return disposed;
    },

    dispose(this: void) {
      if (disposed) {
        return;
      }
      disposed = true;
      if (stateValue) {
        chatOutboxOwner(stateValue).admissions.cancelRequests(stateValue);
      }
      cancelRenderLifecycleScope();
      attachmentReadsValue.abortReads();
      composerPersistence.stop();
      stopChatEffects();
      stateValue = undefined;
      attachmentDestination = undefined;
      previousTranscriptSources = [];
    },

    get attachmentReads(): ChatAttachmentReadLifecycle {
      return attachmentReadsValue;
    },

    projectRunActivity(state: TState | undefined) {
      return state?.connected
        ? {
            client: state.client,
            agentId: resolveChatAgentId(state),
            working: isChatRunWorking({
              runActive: hasDirectSessionRun(state),
              queue: state.chatQueue,
              runStatus: state.chatRunStatus,
              sessionKey: state.sessionKey,
              startupStatus: activeChatRunStartupStatus(state.chatRunStartup),
            }),
            completion: state.chatRunStatus,
          }
        : null;
    },

    takeAttachmentReads(): ChatAttachmentReadLifecycle {
      const reads = attachmentReadsValue;
      attachmentReadsValue = new ChatAttachmentReadLifecycle(attachmentChanged);
      return reads;
    },

    adoptAttachmentReads(reads: ChatAttachmentReadLifecycle, state: TState): void {
      attachmentReadsValue.abortReads();
      attachmentReadsValue = reads;
      reads.retarget(api.attachmentInputProps(state), attachmentChanged);
    },

    attachmentInputProps(state: TState) {
      const reads = attachmentReadsValue;
      const readSignal = reads.readSignal;
      if (
        attachmentDestination?.state !== state ||
        attachmentDestination.reads !== reads ||
        attachmentDestination.readSignal !== readSignal
      ) {
        attachmentDestination = captureAttachmentDestination(state, reads, readSignal);
      }
      return {
        uploadConfig: state.uploadConfig,
        attachmentReads: reads,
        attachments: state.chatAttachments,
        attachmentLimits: resolveChatAttachmentLimits(state.hello?.policy),
        ...attachmentDestination.callbacks,
        pendingAttachmentReads: reads.pendingReads,
        readSignal,
      };
    },

    createRenderLifecycle(): Pick<RenderLifecycle, "afterCommit"> {
      cancelRenderLifecycleScope();
      const scope: ChatRenderLifecycleScope = new Set();
      renderLifecycleScope = scope;
      return {
        afterCommit: (effect, onCancel) => afterCommit(scope, effect, onCancel),
      };
    },

    attach(state: TState) {
      releaseRunPublication?.();
      if (stateValue && stateValue !== state) {
        chatOutboxOwner(stateValue).admissions.cancelRequests(stateValue);
        privateDraftReview?.controller.abort();
        disposeSelectedSessionMessageSubscription(stateValue);
        releaseChatMediaResourceOwner(stateValue);
        attachmentReadsValue.abortReads();
        composerPersistence.stop();
        chatRunPresentation(stateValue).cancelFrame();
        cancelChatScroll(stateValue);
        stopChatRealtimeTalk(stateValue);
      }
      stateValue = state;
      state.composerDraftChanged = () => {
        if (stateValue !== state || disposed) {
          return;
        }
        publishStateEffects();
      };
      publishComposerDraft();
      previousTranscriptSources = transcriptSources(state);
      state.canRestoreComposer = () => stateValue === state && composerPersistence.active;
      previousChatLoading = state.chatLoading;
      previousChatStream = state.chatStream;
      const presentation = chatRunPresentation(state);
      const releaseScroll = presentation.subscribe(() => {
        if (state.chatFollowLocked) {
          captureRenderLifecycleChanges();
          schedulePendingScroll(false);
        }
      });
      const releaseStateEffects = presentation.subscribeNonText(publishStateEffects);
      let previousCaptions = state.realtimeTalk.snapshot.realtimeTalkConversationState.entries;
      const releaseCaptions = state.realtimeTalk.subscribe(() => {
        const captions = state.realtimeTalk.snapshot.realtimeTalkConversationState.entries;
        if (captions === previousCaptions) {
          return;
        }
        previousCaptions = captions;
        if (captions.length > 0 && state.chatFollowLocked) {
          state.chatNewMessagesBelow = true;
        }
      });
      releaseRunPublication = () => {
        releaseScroll();
        releaseStateEffects();
        releaseCaptions();
      };
      cleanups.push(subscribeChatOutboxQueue(state, () => onStateChange?.()));
      cleanups.push(subscribeQueuedMessageEdit(state, () => onStateChange?.()));
      cleanups.push(
        chatOutboxOwner(state).subscribe(state, (item) => {
          if (stateValue === state) {
            onQueuedMessageDiscarded?.(item);
          }
        }),
      );
      cleanups.push(
        registerControlUiReloadGuard(
          () => stateValue !== state || (!state.chatQueuedEdit && !privateDraftSource(state)),
          () => {
            if (!state.chatQueuedEdit && privateDraftSource(state)) {
              offerPrivateDraftReview(state, "chat.privateDraftReload.blocked");
              return;
            }
            const edit = state.chatQueuedEdit;
            const client = state.client;
            showToast({
              severity: "error",
              actionPrimary: true,
              message: t("chat.queue.reloadBlocked"),
              actionLabel: state.reviewQueuedMessageEdit ? t("chat.queue.reviewEdit") : undefined,
              onAction: () => {
                if (
                  stateValue === state &&
                  state.client === client &&
                  edit &&
                  activeQueuedMessageEdit(state) === edit
                ) {
                  state.reviewQueuedMessageEdit?.();
                }
              },
            });
          },
        ),
      );
      const commitDraftChange = state.handleChatDraftChange;
      state.handleChatDraftChange = (next, mentions) => {
        commitDraftChange(next, mentions);
        composerPersistence.schedule();
        publishComposerDraft();
      };
      const navigateInputHistory = state.handleChatInputHistoryKey;
      state.handleChatInputHistoryKey = (input) => {
        const handled = navigateInputHistory(input);
        if (handled instanceof Promise) {
          void handled.then((recalled) => {
            if (recalled) {
              publishComposerDraft();
            }
          });
          return handled;
        }
        if (handled) {
          publishComposerDraft();
        }
        return handled;
      };
    },

    addCleanup(cleanup: () => void) {
      cleanups.push(cleanup);
    },

    handleTranscriptResize(): void {
      if (stateValue && !disposed) {
        scheduleCommittedChatScroll(stateValue, false, false, { source: "resize" });
      }
    },

    commitRender() {
      if (renderLifecycleScope && isRenderLifecycleScopeActive(renderLifecycleScope)) {
        notifyRenderLifecycleForTest(renderer, "commit");
      }
      schedulePendingScroll(true);
    },

    publishPendingRunState() {
      const state = stateValue;
      if (state?.chatStreamRenderFrame != null) {
        chatRunPresentation(state).publish("immediate", false);
      }
    },

    captureRenderChanges: captureRenderLifecycleChanges,
  };
  return api;

  function captureAttachmentDestination(
    state: TState,
    reads: ChatAttachmentReadLifecycle,
    readSignal: AbortSignal,
  ) {
    const availableDraftBytes = (attachments = state.chatAttachments) => {
      const goal = state.chatGoalDraftMode;
      if (
        goal?.action !== "edit" ||
        isIncognitoComposerScope(
          state,
          resolveStoredUiConversationIdentity(state, state.sessionKey),
        )
      ) {
        return undefined;
      }
      return (
        MAX_DURABLE_DRAFT_ATTACHMENT_BYTES -
        chatDraftAttachmentBytes(attachments, goal.previousDraft.chatAttachments ?? []) -
        reads.pendingBytes(resolveChatAttachmentLimits(state.hello?.policy), attachments)
      );
    };
    return {
      state,
      reads,
      readSignal,
      callbacks: {
        getAttachments: () => state.chatAttachments,
        getAvailableDraftAttachmentBytes: () => availableDraftBytes(),
        getPendingAttachmentReads: () => reads.pendingReads,
        onPendingReadsChange: (delta: 1 | -1) => {
          if (delta === 1 && readSignal === reads.readSignal) {
            markChatComposerEdit(state);
          }
          reads.updatePending(readSignal, delta);
        },
        onAttachmentsChange: (next: ChatPageHost["chatAttachments"]) => {
          if (
            (availableDraftBytes(next) ?? Infinity) < Math.min(0, availableDraftBytes() ?? Infinity)
          ) {
            showDraftAttachmentBudgetRefusal();
            return false;
          }
          state.chatAttachments = next;
          attachmentChanged();
          return true;
        },
      },
    };
  }

  function publishComposerDraft() {
    abortStalePrivateDraftReview();
    publishedDraft = composerDraft.read();
    publishedAttachmentReads = attachmentReadsValue;
    composerDraft.publish();
  }

  function privateDraftSource(state: TState, draft = chatDraftForPersistence(state)) {
    if (
      isIncognitoComposerScope(
        state,
        resolveStoredUiConversationIdentity(state, state.sessionKey),
      ) &&
      (draft.chatMessage ||
        state.chatAttachments.length ||
        state.chatGoalDraftMode ||
        state.chatReplyTarget ||
        draft.chatMentions?.length ||
        attachmentReadsValue.pendingReads)
    ) {
      return true;
    }
    return Object.entries(state.chatComposerFallbackByScope).find(([key, fallback]) => {
      const scope = parseStoredChatOutboxScope(key);
      return (
        (fallback.incognito || (scope && isIncognitoComposerScope(state, scope))) &&
        Boolean(
          fallback.message ||
          fallback.attachments.length ||
          fallback.goalMode ||
          fallback.replyTarget ||
          fallback.mentions?.length,
        )
      );
    });
  }

  function offerPrivateDraftReview(
    state: TState,
    message: "chat.privateDraftReload.blocked" | "chat.privateDraftReload.changed",
  ) {
    showToast({
      severity: "error",
      actionPrimary: true,
      message: t(message),
      actionLabel: t("chat.privateDraftReload.review"),
      onAction: () => void reviewPrivateDraft(state),
    });
  }

  async function reviewPrivateDraft(state: TState): Promise<void> {
    if (stateValue !== state || privateDraftReview) {
      return;
    }
    const draft = chatDraftForPersistence(state);
    const source = privateDraftSource(state, draft);
    if (!source) {
      return;
    }
    const owner = captureChatComposerOwner(state);
    const fallback = source === true ? undefined : source;
    const { sessionKey, connectionEpoch, chatGoalDraftMode, chatReplyTarget } = state;
    const hasGoal = Boolean(fallback ? fallback[1].goalMode : chatGoalDraftMode);
    const chatMessage = fallback?.[1].message ?? draft.chatMessage;
    const mentionsMetadata = draftMetadata(draft.chatMentions);
    const attachments = [...(fallback?.[1].attachments ?? state.chatAttachments)];
    const reads = attachmentReadsValue;
    const pendingReads = fallback ? 0 : reads.pendingReads;
    const retryReload = state.captureComposerRecoveryReload?.();
    const sameSession = () =>
      stateValue === state && state.client === owner.client && state.sessionKey === sessionKey;
    const controller = new AbortController();
    const { signal } = controller;
    const isCurrent = () => {
      const current = chatDraftForPersistence(state);
      return (
        !signal.aborted &&
        sameSession() &&
        isChatComposerOwnerCurrent(state, owner) &&
        state.connectionEpoch === connectionEpoch &&
        (fallback
          ? state.chatComposerFallbackByScope[fallback[0]] === fallback[1]
          : current.chatMessage === chatMessage &&
            draftMetadata(current.chatMentions) === mentionsMetadata &&
            state.chatGoalDraftMode === chatGoalDraftMode &&
            state.chatReplyTarget === chatReplyTarget &&
            attachmentReadsValue === reads &&
            reads.pendingReads === pendingReads &&
            state.chatAttachments.length === attachments.length &&
            attachments.every((attachment, index) => state.chatAttachments[index] === attachment))
      );
    };
    const review = { controller, isCurrent };
    privateDraftReview = review;
    try {
      const { recoverPrivateDraft } = await loadPrivateDraftReview();
      await recoverPrivateDraft(
        state,
        fallback,
        reads,
        {
          text: chatMessage,
          attachments,
          hasGoal,
          pendingReads,
          isCurrent,
          signal,
        },
        publishStateEffects,
        retryReload,
      );
    } catch {
      if (isCurrent()) {
        showToast({ severity: "error", message: t("chat.privateDraftReload.unavailable") });
      }
    } finally {
      if (privateDraftReview === review) {
        privateDraftReview = undefined;
      }
      if (!isCurrent() && sameSession() && privateDraftSource(state)) {
        offerPrivateDraftReview(state, "chat.privateDraftReload.changed");
      }
    }
  }

  function isRenderLifecycleScopeActive(scope: ChatRenderLifecycleScope): boolean {
    return !disposed && renderLifecycleScope === scope;
  }

  function abortStalePrivateDraftReview(): void {
    if (privateDraftReview && !privateDraftReview.isCurrent()) {
      privateDraftReview.controller.abort();
    }
  }

  function publishStateEffects(): void {
    abortStalePrivateDraftReview();
    composerPersistence.persistChangedState();
    const draft = composerDraft.read();
    if (
      !publishedDraft ||
      attachmentReadsValue !== publishedAttachmentReads ||
      draft.draft !== publishedDraft.draft ||
      draft.mentions !== publishedDraft.mentions ||
      draft.attachments !== publishedDraft.attachments ||
      draft.pendingAttachmentReads !== publishedDraft.pendingAttachmentReads ||
      draft.attachmentReadRevision !== publishedDraft.attachmentReadRevision ||
      draft.goalDraftMode !== publishedDraft.goalDraftMode
    ) {
      publishComposerDraft();
    }
    onStateChange?.();
  }

  function cancelRenderLifecycleScope(): void {
    const scope = renderLifecycleScope;
    if (!scope) {
      return;
    }
    renderLifecycleScope = undefined;
    for (const cancel of scope) {
      cancel();
    }
  }

  function afterCommit(
    scope: ChatRenderLifecycleScope,
    effect: AfterCommitEffect,
    onCancel?: () => void,
  ): () => void {
    if (!isRenderLifecycleScopeActive(scope)) {
      onCancel?.();
      return () => undefined;
    }
    let committed = false;
    let cleanup: (() => void) | undefined;
    const complete = () => {
      if (!scope.has(cancel)) {
        return;
      }
      cleanup = undefined;
      scope.delete(cancel);
    };
    const cancel = () => {
      if (!scope.has(cancel)) {
        return;
      }
      scope.delete(cancel);
      try {
        cleanup?.();
      } finally {
        cleanup = undefined;
        if (!committed) {
          onCancel?.();
        }
      }
    };
    scope.add(cancel);
    const completion = renderer.awaitDomCommit();
    void completion.then(() => {
      if (!scope.has(cancel)) {
        return;
      }
      if (!isRenderLifecycleScopeActive(scope)) {
        cancel();
        return;
      }
      committed = true;
      try {
        const nextCleanup = effect(complete);
        if (typeof nextCleanup === "function") {
          if (scope.has(cancel) && isRenderLifecycleScopeActive(scope)) {
            cleanup = nextCleanup;
          } else {
            nextCleanup();
          }
        } else {
          complete();
        }
      } catch (error) {
        complete();
        throw error;
      }
    }, cancel);
    return cancel;
  }

  function captureRenderLifecycleChanges() {
    const state = stateValue;
    if (!state) {
      return;
    }
    const sources = transcriptSources(state);
    const messagesChanged = sources.some(
      (source, index) => previousTranscriptSources[index] !== source,
    );
    const stream = chatRunPresentation<ChatPageHost>(state).values.chatStream ?? null;
    const streamChanged = previousChatStream !== stream;
    const loadingChanged = previousChatLoading !== state.chatLoading;
    const loadFinished = previousChatLoading && !state.chatLoading;
    const streamStarted = previousChatStream == null && typeof stream === "string";
    const streamEnded = previousChatStream !== null && stream === null;
    previousTranscriptSources = sources;
    previousChatLoading = state.chatLoading;
    previousChatStream = stream;
    if (!messagesChanged && !streamChanged && !loadingChanged) {
      return;
    }
    if (!messagesChanged && !loadingChanged && !streamStarted && !streamEnded) {
      if (state.chatFollowLocked) {
        state.chatNewMessagesBelow = true;
      }
      return;
    }
    pendingScroll = {
      contentChanged: pendingScroll?.contentChanged || messagesChanged || streamChanged,
      force: pendingScroll?.force || loadFinished || streamStarted || !state.chatHasAutoScrolled,
    };
  }

  function schedulePendingScroll(committed: boolean) {
    if (!stateValue?.chatScrollElement?.()) {
      return;
    }
    pendingScrollCommit?.();
    pendingScrollCommit = undefined;
    const pending = pendingScroll;
    if (pending) {
      if (!committed) {
        pendingScrollCommit = stateValue.renderLifecycle.afterCommit(() => {
          pendingScrollCommit = undefined;
          schedulePendingScroll(true);
        });
        return;
      }
      pendingScroll = undefined;
      scheduleCommittedChatScroll(stateValue, pending.force, stateValue.chatHasAutoScrolled, {
        contentChanged: pending.contentChanged,
      });
    }
  }

  function stopChatEffects() {
    releaseRunPublication?.();
    releaseRunPublication = undefined;
    privateDraftReview?.controller.abort();
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    const state = stateValue;
    if (state) {
      state.accessPreferences?.disconnect();
      disposeSelectedSessionMessageSubscription(state);
      releaseChatMediaResourceOwner(state);
      chatRunPresentation(state).cancelFrame();
      cancelChatScroll(state);
      invalidateImageLightbox(state);
      if (
        state.sidebarContent?.kind === "loading" ||
        state.sidebarContent?.kind === "unavailable"
      ) {
        state.sidebarContent = null;
      }
      clearSessionWorkspacePreviews(state);
      clearWorkspaceTimer(state.sessionWorkspaceState);
      stopChatRealtimeTalk(state);
      state.resetToolStream?.();
    }
  }
}
