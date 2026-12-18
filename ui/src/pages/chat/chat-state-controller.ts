import { registerControlUiReloadGuard } from "../../app/document-reload-guard.ts";
import { t } from "../../i18n/index.ts";
import type { ChatGoalDraftMode, ChatQueueItem, HumanMention } from "../../lib/chat/chat-types.ts";
import { createComposerDraftSource } from "../../lib/chat/composer-draft-changes.ts";
import { parseStoredChatOutboxScope } from "../../lib/chat/outbox-store.ts";
import { resolveUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import { showToast } from "../../lib/toast.ts";
import { composerRetainedAttachments } from "./attachment-payload-lifecycle.ts";
import {
  restoreChatAttachmentCheckpoint,
  checkpointChatAttachments,
} from "./attachment-payload-store.ts";
import { goalEditAttachmentReads } from "./chat-goal-attachment-checkpoint.ts";
import { disposeSelectedSessionMessageSubscription } from "./chat-history-subscription.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { subscribeChatOutboxQueue } from "./chat-outbox-queue.ts";
import { loadPrivateDraftReview } from "./chat-outbox-reload-recovery.ts";
import { getChatPendingInputs } from "./chat-pending-inputs.ts";
import { stopChatRealtimeTalk } from "./chat-realtime.ts";
import { chatRunPresentation } from "./chat-run-presentation.ts";
import { activeChatRunStartupStatus } from "./chat-run-startup.ts";
import { isChatRunWorking } from "./chat-run-working.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { invalidateImageLightbox } from "./chat-state-page.ts";
import { resolveChatAgentId } from "./chat-state-route.ts";
import { resolveChatAttachmentLimits } from "./components/chat-attachment-admission.ts";
import { ChatAttachmentReadLifecycle } from "./components/chat-attachment-reads.ts";
import { releaseChatMediaResourceOwner } from "./components/chat-message-media.ts";
import {
  clearSessionWorkspacePreviews,
  clearWorkspaceTimer,
} from "./components/chat-session-workspace-state.ts";
import { draftMetadata, markChatComposerEdit } from "./composer-draft-storage.ts";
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
  const attachmentRecoveryBudget = {
    goalMode: () => stateValue?.chatGoalDraftMode,
    missingAttachments: (ready: Parameters<ChatComposerPersistence["unresolvedAttachments"]>[0]) =>
      composerPersistence.unresolvedAttachments(ready),
  };
  let attachmentReadsValue = new ChatAttachmentReadLifecycle(
    attachmentChanged,
    attachmentRecoveryBudget,
  );
  let attachmentDestination: ReturnType<typeof captureAttachmentDestination> | undefined;
  let publishedDraft: ReturnType<typeof composerDraft.read> | undefined;
  let publishedAttachmentReads: ChatAttachmentReadLifecycle | undefined;
  const composerPersistence = new ChatComposerPersistence(
    () => stateValue,
    (ownerChanged) => {
      if (disposed || !stateValue) {
        return;
      }
      if (ownerChanged) {
        attachmentReadsValue.abortReads();
      }
      attachmentReadsValue.reconcileRestoredOrder(stateValue.chatAttachments);
      attachmentReadsValue.resumeWaiting();
      publishComposerDraft();
      onStateChange?.();
    },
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
        if (current?.action === "edit") {
          return;
        }
        composerPersistence.setUnresolvedGoalAttachmentVisibility(true);
        const recall = activeChatInputRecall(state);
        const reads = attachmentReadsValue.checkpoint(state.chatAttachments);
        const edit = {
          ...mode,
          previousDraft: {
            ...(recall?.draft ?? mode.previousDraft),
            chatAttachments: checkpointChatAttachments(state.chatAttachments),
          },
        };
        goalEditAttachmentReads.set(edit, reads);
        if (recall) {
          goalEditRecalls.set(edit, {
            ...mode.previousDraft,
            chatInputRecall: { ...recall, pending: undefined },
          });
        }
        state.chatGoalDraftMode = edit;
        state.chatMentions = emptyMentions;
        state.chatInputRecall = undefined;
      } else {
        state.chatGoalDraftMode = mode;
        if (current?.action === "edit") {
          composerPersistence.setUnresolvedGoalAttachmentVisibility(false);
          const recall = goalEditRecalls.get(current);
          const draft = recall ?? current.previousDraft;
          state.chatMessage = draft.chatMessage;
          state.chatMentions = draft.chatMentions;
          state.chatInputRecall = recall?.chatInputRecall;
          if (current.previousDraft.chatAttachments) {
            state.chatAttachments = restoreChatAttachmentCheckpoint(
              state.chatAttachments,
              current.previousDraft.chatAttachments,
            );
          }
          const reads = goalEditAttachmentReads.get(current);
          if (reads) {
            const props = api.attachmentInputProps(state);
            state.chatAttachments = attachmentReadsValue.restoreCheckpoint(
              reads,
              state.chatAttachments,
              new Set(current.previousDraft.chatAttachments?.map(({ id }) => id)),
              props,
            );
          } else {
            attachmentReadsValue.reconcileRestoredOrder(state.chatAttachments);
          }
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
      attachmentReadsValue = new ChatAttachmentReadLifecycle(
        attachmentChanged,
        attachmentRecoveryBudget,
      );
      return reads;
    },

    adoptAttachmentReads(reads: ChatAttachmentReadLifecycle, state: TState): void {
      attachmentReadsValue.abortReads();
      attachmentReadsValue = reads;
      reads.retarget(api.attachmentInputProps(state), attachmentChanged, attachmentRecoveryBudget);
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
        get uploadConfig() {
          return state.uploadConfig;
        },
        attachmentReads: reads,
        attachments: state.chatAttachments,
        get attachmentLimits() {
          return resolveChatAttachmentLimits(state.hello?.policy);
        },
        ...attachmentDestination.callbacks,
        pendingAttachmentReads: reads.pendingReads,
        readSignal,
        waitForAttachmentMetadata: () => composerPersistence.waitForAttachmentMetadata(),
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
      state.waitForSubmissionAttachments = (policy, consumes) =>
        attachmentReadsValue
          .project(state.chatAttachments)
          .some(
            ({ state: readState, attachment }) =>
              readState !== "ready" && (!consumes || consumes(attachment)),
          )
          ? Promise.resolve(false)
          : composerPersistence.waitForSubmissionAttachments(policy, consumes);
      state.composerDraftChanged = (change) => {
        if (stateValue !== state || disposed) {
          return;
        }
        if (change === "replace") {
          composerPersistence.schedule(change);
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
    return {
      state,
      reads,
      readSignal,
      callbacks: {
        getAttachments: () => state.chatAttachments,
        getPendingAttachmentReads: () => reads.pendingReads,
        onPendingReadsChange: (delta: 1 | -1) => {
          if (delta === 1 && readSignal === reads.readSignal) {
            markChatComposerEdit(state);
          }
          reads.updatePending(readSignal, delta);
        },
        onAttachmentsChange: (next: ChatPageHost["chatAttachments"]) => {
          const mode = state.chatGoalDraftMode;
          const order = mode && goalEditAttachmentReads.get(mode)?.map(({ id }) => id);
          if (mode?.action === "edit" && order) {
            const original = mode.previousDraft.chatAttachments ?? [];
            const ids = new Set(original.map(({ id }) => id));
            const completed = next.filter(({ id }) => order.includes(id) && !ids.has(id));
            if (completed.length) {
              mode.previousDraft.chatAttachments = [
                ...original,
                ...checkpointChatAttachments(completed),
              ].toSorted((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
            }
          }
          if (stateValue === state) {
            const retained = new Set(next.map(({ id }) => id));
            composerPersistence.removeUnresolvedAttachments(
              state.chatAttachments.filter(({ id }) => !retained.has(id)),
            );
          }
          state.chatAttachments = next;
          reads.resumeWaiting();
          attachmentChanged();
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
      isIncognitoComposerScope(state, resolveUiConversationIdentity(state, state.sessionKey)) &&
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
    const visible = [...(fallback?.[1].attachments ?? state.chatAttachments)];
    const attachments = composerRetainedAttachments(
      visible,
      fallback?.[1].goalMode ?? chatGoalDraftMode,
    );
    const attachmentsCurrent = () => {
      const current = composerRetainedAttachments(
        fallback?.[1].attachments ?? state.chatAttachments,
        fallback?.[1].goalMode ?? state.chatGoalDraftMode,
      );
      return (
        current.length === attachments.length &&
        current.every((attachment, index) => attachment === attachments[index])
      );
    };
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
            state.chatAttachments.length === visible.length &&
            visible.every((attachment, index) => state.chatAttachments[index] === attachment)) &&
        attachmentsCurrent()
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
        () => {
          if (!fallback) {
            composerPersistence.schedule("replace");
          }
          publishStateEffects();
        },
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
