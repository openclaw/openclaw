import { estimateBase64DecodedBytes } from "@openclaw/media-core/base64";
import { MAX_DOCUMENT_BYTES, mediaKindFromMime } from "@openclaw/media-core/constants";
import type { SessionsRewindResult } from "../../api/types.ts";
import { retireInitialChatSubmission } from "../../app/chat-submissions.ts";
import type { ChatAttachment } from "../../lib/chat/chat-types.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { visibleSessionMatches } from "../../lib/sessions/navigation.ts";
import { generateAttachmentId, releaseChatAttachmentPayloads } from "./attachment-payload-store.ts";
import { RESTORED_ATTACHMENT_BASE64 } from "./attachment-restoration.ts";
import type {
  ClearChatHistoryOperation,
  ClearChatHistoryResult,
  ClearChatHistoryState,
  RewindChatHistoryOperation,
  SwitchChatHistoryOperation,
} from "./chat-history-actions.ts";
import { captureChatHistoryView } from "./chat-history-actions.ts";
import { loadChatBranches } from "./chat-history-branches.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { resetChatHistoryProjection, setChatError } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import type { ChatState } from "./chat-state-contract.ts";
import { loadChatComposerState, persistChatComposerState } from "./composer-draft-storage.ts";
import { getChatSessionProjection } from "./history-merge.ts";
import { reconcileChatRunLifecycle } from "./run-lifecycle.ts";
import { scheduleChatScroll } from "./scroll.ts";
import { clearChatMessagesFromCache } from "./session-message-cache.ts";
import type { SessionSnapshotInvalidationReason } from "./session-snapshot-invalidation-events.ts";

function clearCachedChatMessagesForSession(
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

function clearPostResetBranchPrecondition(
  state: ClearChatHistoryState,
  sameView: () => boolean,
  history: ChatHistoryResult | undefined,
) {
  if (
    !history ||
    !Object.hasOwn(history.sessionInfo ?? {}, "activeLeafEntryId") ||
    history.sessionInfo?.activeLeafEntryId !== null ||
    !state.connected ||
    !sameView()
  ) {
    return;
  }
  // Reset can leave old branch metadata visible after the transcript becomes
  // empty. The first post-reset send must establish the new branch itself.
  state.chatDisplayedLeafEntryId = undefined;
}

export async function clearChatHistory(
  operation: ClearChatHistoryOperation,
): Promise<ClearChatHistoryResult> {
  const { state, client, connectionEpoch, view, runId, initialSubmission, hadActiveRun, sessions } =
    operation;
  const { sessionKey, agentParams, sameView: ownsOriginalView } = view;
  if (!view.canIssue() || operation.admitReset?.() === false) {
    return "failed";
  }
  try {
    const resetResult = await sessions.reset(sessionKey, agentParams);
    if (resetResult === "not-started") {
      setChatError(
        state,
        "Couldn’t clear the conversation. The Gateway was unavailable before clearing started. Reconnect and try again.",
      );
      scheduleChatScroll(state);
      return "failed";
    }
    // Reset is destructive once issued. Drop the captured session's cached
    // transcript before classifying the result so an ambiguous response cannot
    // expose stale pre-reset history after a route switch.
    if (initialSubmission) {
      retireInitialChatSubmission(initialSubmission);
    }
    clearCachedChatMessagesForSession(state, sessionKey, agentParams.agentId);
    if (
      resetResult === "uncertain" ||
      state.client !== client ||
      state.connectionEpoch !== connectionEpoch ||
      !state.connected
    ) {
      const { sameView: ownsFeedbackView } = captureChatHistoryView(state, sessionKey, agentParams);
      let historyRefreshed = false;
      if (
        state.client &&
        state.connected &&
        visibleSessionMatches(state, sessionKey, agentParams.agentId)
      ) {
        // Do not let a failed refresh keep rendering the transcript that the
        // ambiguous reset may already have destroyed. Clearing first also
        // prevents history loading from preserving a pre-reset optimistic tail.
        resetChatHistoryProjection(state, agentParams.agentId);
        const history = await loadChatHistory(state);
        historyRefreshed = Boolean(history);
        clearPostResetBranchPrecondition(state, ownsOriginalView, history);
      }
      if (ownsFeedbackView()) {
        setChatError(
          state,
          historyRefreshed
            ? "The clear request may have completed. Current history was refreshed; review it before resuming queued messages."
            : "The clear request may have completed. Cached history was cleared, but current history could not be refreshed; reconnect and review it before resuming queued messages.",
        );
        scheduleChatScroll(state);
      }
      // sessions.reset is not idempotent. Treat an uncertain completion as
      // consumed so a durable /clear row cannot erase newer history on retry.
      return "uncertain";
    }
  } catch (err) {
    if (ownsOriginalView()) {
      setChatError(state, formatUiError(err));
      scheduleChatScroll(state);
    }
    return "failed";
  }
  if (!visibleSessionMatches(state, sessionKey, agentParams.agentId)) {
    return "completed";
  }
  resetChatHistoryProjection(state, agentParams.agentId);
  state.chatRunError = null;
  state.chatReplyTarget = null;
  reconcileChatRunLifecycle(state, {
    outcome: hadActiveRun ? "interrupted" : undefined,
    sessionStatus: "killed",
    runId,
    sessionKey,
    clearLocalRun: true,
    clearToolStream: true,
    clearRunStatus: !hadActiveRun,
  });
  const history = await loadChatHistory(state);
  clearPostResetBranchPrecondition(state, ownsOriginalView, history);
  if (ownsOriginalView()) {
    scheduleChatScroll(state);
  }
  return "completed";
}

const RESTORED_MEDIA_MAX_BYTES = 5 * 1024 * 1024;
const RESTORED_ATTACHMENT_MIME = /^[\w.+-]+\/[\w.+-]+(?:;[^,\r\n]*)?$/u;

export function restoreChatEditorDraft(
  result: SessionsRewindResult,
  current?: readonly ChatAttachment[],
) {
  releaseChatAttachmentPayloads(current);
  const attachments: ChatAttachment[] = [];
  let incomplete = result.editorAttachmentsIncomplete;
  for (const { mimeType, data, fileName } of result.editorAttachments ?? []) {
    const limit =
      mediaKindFromMime(mimeType) === "document" ? MAX_DOCUMENT_BYTES : RESTORED_MEDIA_MAX_BYTES;
    if (
      !RESTORED_ATTACHMENT_MIME.test(mimeType) ||
      data.length % 4 !== 0 ||
      estimateBase64DecodedBytes(data) > limit ||
      !RESTORED_ATTACHMENT_BASE64.test(data)
    ) {
      incomplete = true;
      continue;
    }
    attachments.push({
      id: generateAttachmentId(),
      mimeType,
      ...(fileName ? { fileName } : {}),
      dataUrl: `data:${mimeType};base64,${data}`,
    });
  }
  return { draft: result.editorText ?? "", attachments, editorAttachmentsIncomplete: incomplete };
}

export async function rewindChatHistory(operation: RewindChatHistoryOperation) {
  const {
    state,
    entryId,
    attachmentReads,
    sessions,
    view,
    readComposer,
    composerSignature,
    attachmentReadSignal,
    ownsComposer,
    onIncompleteRestore,
  } = operation;
  const { sessionKey, agentParams, connectionIsCurrent, viewMatches, viewIsCurrent } = view;
  if (!view.canIssue()) {
    return null;
  }
  try {
    const result = await sessions.rewind(sessionKey, entryId, agentParams);
    const editorText = result.editorText ?? "";
    clearCachedChatMessagesForSession(state, sessionKey, agentParams.agentId, "cache-eviction");
    // Restore the prompt before transcript reads so a busy history cannot delay editing.
    // A committed rewind still reloads when composer ownership has changed.
    const reload = async () => {
      if (!viewMatches()) {
        return;
      }
      const entries = getChatSessionProjection(state).entries;
      const index = entries.findIndex((entry) => entry.identity?.id === entryId);
      const retainedHistory = entries
        .slice(0, Math.max(0, index))
        .filter((entry) => !entry.pending && !entry.localOutput)
        .map((entry) => entry.message);
      resetChatHistoryProjection(state, agentParams.agentId, retainedHistory);
      await Promise.all([loadChatHistory(state), loadChatBranches(state)]);
    };
    // Rewind commits history independently; only its unchanged composer package
    // receives the restored prompt.
    if (!connectionIsCurrent() || !ownsComposer() || readComposer() !== composerSignature) {
      await reload();
      return null;
    }
    persistChatComposerState(state, sessionKey, {
      agentId: agentParams.agentId,
      draft: editorText,
      mentions: [],
      goalMode: null,
      replyTarget: null,
      expectedDraftRevision: loadChatComposerState(state, sessionKey, agentParams.agentId).revisions
        .committed,
    });
    if (!viewMatches()) {
      await reload();
      return null;
    }
    state.chatGoalDraftMode = null;
    state.chatReplyTarget = null;
    const restored = restoreChatEditorDraft(result, state.chatAttachments);
    state.chatAttachments = restored.attachments;
    state.handleChatDraftChange(restored.draft, []);
    // Publish the complete restored draft before cancellation notifies the pane.
    if (attachmentReads.readSignal === attachmentReadSignal) {
      attachmentReads.abortReads();
    }
    if (restored.editorAttachmentsIncomplete) {
      onIncompleteRestore?.();
    }
    await reload();
    return result;
  } catch (error) {
    if (viewIsCurrent()) {
      setChatError(state, formatUiError(error));
      scheduleChatScroll(state);
    }
    return null;
  }
}

export async function switchChatHistoryBranch(operation: SwitchChatHistoryOperation) {
  const { state, leafEntryId, sessions, view } = operation;
  const { sessionKey, agentParams, viewMatches, viewIsCurrent } = view;
  if (!view.canIssue()) {
    return false;
  }
  try {
    await sessions.switchBranch(sessionKey, leafEntryId, agentParams);
    clearCachedChatMessagesForSession(state, sessionKey, agentParams.agentId, "cache-eviction");
    if (!viewMatches()) {
      return false;
    }
    resetChatHistoryProjection(state, agentParams.agentId);
    await Promise.all([loadChatHistory(state), loadChatBranches(state)]);
    return viewIsCurrent();
  } catch (error) {
    if (viewIsCurrent()) {
      setChatError(state, formatUiError(error));
      scheduleChatScroll(state);
    }
    return false;
  }
}
