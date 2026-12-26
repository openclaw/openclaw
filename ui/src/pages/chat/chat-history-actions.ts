import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { formatUiError } from "../../lib/format-error.ts";
import type { SessionCapability } from "../../lib/sessions/index.ts";
import {
  scopedAgentParamsForSession,
  visibleSessionMatches,
} from "../../lib/sessions/navigation.ts";
import { requestChatAbort } from "./chat-abort-request.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { chatHistoryRequests, setChatError } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import { getChatPendingInputs, mutateChatPendingInput } from "./chat-pending-inputs.ts";
import { chatRunPresentation } from "./chat-run-presentation.ts";
import type { ChatHistoryHost, ChatState } from "./chat-state-contract.ts";
import type { ChatAttachmentReadLifecycle } from "./components/chat-attachment-reads.ts";
import {
  captureChatComposerReplacement,
  persistChatComposerState,
} from "./composer-draft-storage.ts";
import { chatAttachmentDraftSignature } from "./composer-draft.ts";
import { isIncognitoComposerScope } from "./composer-persistence-state.ts";
import { scheduleChatScroll } from "./scroll.ts";
import { clearChatMessagesFromCache } from "./session-message-cache.ts";
import type { SessionSnapshotInvalidationReason } from "./session-snapshot-invalidation-events.ts";

export function cancelPendingQueuedChatInput(state: ChatHistoryHost, id: string): boolean {
  const view = getChatPendingInputs(state);
  const cancelled = view?.page.items.find(
    (item) =>
      `pending-input:${item.id}` === id &&
      item.state === "cancelled" &&
      item.endCause === "revoked",
  );
  if (cancelled) {
    void mutateChatPendingInput(state, { kind: "dismiss", inputId: cancelled.id });
    return true;
  }
  const input = view?.queuedInputs.find(
    (item) => `pending-input:${item.id}` === id && item.queued && item.state === "queued",
  );
  const client = state.client;
  if (!view || !input?.runId) {
    return false;
  }
  if (!client || !state.connected || view.cancelling?.has(input.id)) {
    return true;
  }
  const cancelling = (view.cancelling ??= new Set());
  cancelling.add(input.id);
  chatRunPresentation(state).publish();
  const connectionIsCurrent = captureChatConnectionOwner(state);
  const current = () => getChatPendingInputs(state) === view && connectionIsCurrent();
  void requestChatAbort(client, {
    sessionKey: view.sessionKey,
    agentId: view.agentId,
    runId: input.runId,
    ...(isIncognitoComposerScope(state, view) ? {} : { discardPendingInput: true }),
  })
    .then(async (result) => {
      if (!current()) {
        return;
      }
      if (!result.ok) {
        state.chatError = formatUiError(result.error);
        return;
      }
      await loadChatHistory(state, { supersedeInFlight: true });
    })
    .finally(() => {
      cancelling.delete(input.id);
      if (getChatPendingInputs(state) === view) {
        chatRunPresentation(state).publish();
      }
    });
  return true;
}

export type RewindChatHistoryState = ChatHistoryHost &
  Parameters<typeof persistChatComposerState>[0] &
  Parameters<typeof scheduleChatScroll>[0] & {
    handleChatDraftChange: (next: string, mentions?: ChatState["chatMentions"]) => void;
    sessions: Pick<SessionCapability, "rewind">;
  };

export type SwitchChatHistoryBranchState = ChatHistoryHost &
  Parameters<typeof scheduleChatScroll>[0] & {
    sessions: Pick<SessionCapability, "listBranches" | "switchBranch">;
  };

export function clearCachedChatMessagesForSession(
  state: ChatState,
  sessionKey: string,
  agentId?: string,
  reason?: SessionSnapshotInvalidationReason,
) {
  if (!state.chatMessagesBySession) {
    return;
  }
  clearChatMessagesFromCache(state.chatMessagesBySession, state, { sessionKey, agentId }, reason);
}

export type ChatHistoryView = ReturnType<typeof captureChatHistoryView>;
export type FinishChatBranchChange = ReturnType<typeof beginChatBranchChange>;

export function captureChatHistoryView(
  state: ChatState,
  sessionKey = state.sessionKey,
  agentParams = scopedAgentParamsForSession(state, sessionKey),
) {
  const sameConnection = captureChatConnectionOwner(state, false);
  const connectionIsCurrent = () => state.connected && sameConnection();
  const viewMatches = () => visibleSessionMatches(state, sessionKey, agentParams.agentId);
  const sameView = () => sameConnection() && viewMatches();
  const viewIsCurrent = () => state.connected && sameView();
  return { sessionKey, agentParams, connectionIsCurrent, viewMatches, sameView, viewIsCurrent };
}

function beginChatBranchChange(state: ChatState, isCurrent: () => boolean) {
  state.chatInputRecall?.pending?.controller.abort();
  const changes = (chatHistoryRequests(state).branchChanges ??= new Set());
  const ready = Promise.withResolvers<boolean>();
  const change = { isCurrent, ready: ready.promise };
  changes.add(change);
  return (history?: ReturnType<typeof loadChatHistory>) => {
    if (changes.delete(change)) {
      ready.resolve(
        history
          ? history.then(
              (result) => Boolean(result) && isCurrent(),
              () => false,
            )
          : false,
      );
    }
  };
}

async function changeChatHistoryBranch<T>(
  state: ChatState & Parameters<typeof scheduleChatScroll>[0],
  view: ChatHistoryView,
  run: (
    runtime: typeof import("./chat-history-branch-actions.runtime.ts"),
    finishChange: FinishChatBranchChange,
  ) => Promise<T>,
): Promise<T | null> {
  const finishChange = beginChatBranchChange(state, view.viewIsCurrent);
  try {
    const runtime = await retryControlUiImport(
      () => import("./chat-history-branch-actions.runtime.ts"),
    );
    return view.connectionIsCurrent() ? await run(runtime, finishChange) : null;
  } catch (error) {
    if (view.viewIsCurrent()) {
      setChatError(state, formatUiError(error));
      scheduleChatScroll(state);
    }
    return null;
  } finally {
    finishChange();
  }
}

export async function rewindChatHistory(
  state: RewindChatHistoryState,
  entryId: string,
  attachmentReads: Pick<ChatAttachmentReadLifecycle, "abortReads" | "readSignal">,
  onIncompleteRestore?: () => void,
): Promise<{ editorText?: string } | null> {
  if (!state.client || !state.connected) {
    return null;
  }
  const view = captureChatHistoryView(state);
  const readComposer = () =>
    chatAttachmentDraftSignature(
      state.chatMessage,
      state.chatAttachments,
      state.chatGoalDraftMode,
      state.chatMentions,
      state.chatReplyTarget,
    );
  const composerSignature = readComposer();
  const attachmentReadSignal = attachmentReads.readSignal;
  const ownsComposer = captureChatComposerReplacement(
    state,
    view.sessionKey,
    view.agentParams.agentId,
  );
  return changeChatHistoryBranch(state, view, (runtime, finishChange) =>
    runtime.applyChatHistoryRewind(state, entryId, view, finishChange, {
      isCurrent: () => ownsComposer() && readComposer() === composerSignature,
      abortReads: () => {
        if (attachmentReads.readSignal === attachmentReadSignal) {
          attachmentReads.abortReads();
        }
      },
      onIncompleteRestore,
    }),
  );
}

export async function switchChatHistoryBranch(
  state: SwitchChatHistoryBranchState,
  leafEntryId: string,
): Promise<boolean> {
  if (!state.client || !state.connected) {
    return false;
  }
  const view = captureChatHistoryView(state);
  const switched = await changeChatHistoryBranch(state, view, (runtime, finishChange) =>
    runtime.applyChatHistoryBranchSwitch(state, leafEntryId, view, finishChange),
  );
  return switched ?? false;
}
