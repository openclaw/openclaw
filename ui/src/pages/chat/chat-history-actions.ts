import { estimateBase64DecodedBytes, isValidBase64 } from "@openclaw/media-core/base64";
import {
  isNativeAudioMime,
  MAX_AUDIO_BYTES,
  MAX_DOCUMENT_BYTES,
  MAX_VIDEO_BYTES,
  mediaKindFromMime,
} from "@openclaw/media-core/constants";
import type { SessionsRewindResult } from "../../api/types.ts";
import type { ChatAttachment } from "../../lib/chat/chat-types.ts";
import { formatUiError } from "../../lib/format-error.ts";
import type { SessionCapability } from "../../lib/sessions/index.ts";
import {
  scopedAgentParamsForSession,
  visibleSessionMatches,
} from "../../lib/sessions/navigation.ts";
import { generateAttachmentId, releaseChatAttachmentPayloads } from "./attachment-payload-store.ts";
import { restoreRecordingIntent } from "./attachment-restoration.ts";
import { requestChatAbort } from "./chat-abort-request.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { refreshChatBranches } from "./chat-history-branches.ts";
import {
  chatHistoryRequests,
  pendingChatBranchChange,
  resetChatHistoryProjection,
  setChatError,
} from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import { getChatPendingInputs, mutateChatPendingInput } from "./chat-pending-inputs.ts";
import type { ChatPendingInputView } from "./chat-pending-inputs.types.ts";
import { clearRetainedReconnectReply } from "./chat-reconnect-reply.ts";
import { chatRunPresentation } from "./chat-run-presentation.ts";
import type { ChatHistoryHost, ChatState } from "./chat-state-contract.ts";
import type { ChatAttachmentReadLifecycle } from "./components/chat-attachment-reads.ts";
import {
  captureChatComposerReplacement,
  loadChatComposerState,
  persistChatComposerState,
} from "./composer-draft-storage.ts";
import { chatAttachmentDraftSignature } from "./composer-draft.ts";
import { isIncognitoComposerScope } from "./composer-persistence-state.ts";
import { getChatSessionProjection } from "./history-merge.ts";
import { scheduleChatScroll } from "./scroll.ts";
import { clearChatMessagesFromCache } from "./session-message-cache.ts";
import type { SessionSnapshotInvalidationReason } from "./session-snapshot-invalidation-events.ts";

export async function withdrawQueuedChatInput(
  state: ChatHistoryHost,
  view: ChatPendingInputView,
  input: ChatPendingInputView["queuedInputs"][number],
  reload = true,
): Promise<boolean> {
  const { client } = state;
  if (!client || !state.connected || !input.runId || view.cancelling?.has(input.id)) {
    return false;
  }
  const cancelling = (view.cancelling ??= new Set());
  cancelling.add(input.id);
  chatRunPresentation(state).publish();
  const connectionIsCurrent = captureChatConnectionOwner(state);
  try {
    const result = await requestChatAbort(client, {
      sessionKey: view.sessionKey,
      agentId: view.agentId,
      runId: input.runId,
      ...(isIncognitoComposerScope(state, view) ? {} : { discardPendingInput: true }),
    });
    const current = getChatPendingInputs(state) === view && connectionIsCurrent();
    if (!current) {
      return false;
    }
    if (result.ok) {
      if (reload) {
        await loadChatHistory(state, { supersedeInFlight: true });
      }
    } else {
      state.chatError = formatUiError(result.error);
    }
    return result.ok && result.stopped;
  } finally {
    cancelling.delete(input.id);
    if (getChatPendingInputs(state) === view) {
      chatRunPresentation(state).publish();
    }
  }
}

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
  if (!view || !input?.runId) {
    return false;
  }
  void withdrawQueuedChatInput(state, view, input);
  return true;
}

type RewindChatHistoryState = ChatHistoryHost &
  Parameters<typeof persistChatComposerState>[0] &
  Parameters<typeof scheduleChatScroll>[0] & {
    handleChatDraftChange: (next: string, mentions?: ChatState["chatMentions"]) => void;
    canRestoreComposer?: () => boolean;
    sessions: Pick<SessionCapability, "rewind">;
  };

type SwitchChatHistoryBranchState = ChatHistoryHost &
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

const RESTORED_MEDIA_MAX_BYTES = 5 * 1024 * 1024;
const RESTORED_ATTACHMENT_MIME = /^[\w.+-]+\/[\w.+-]+(?:;[^,\r\n]*)?$/u;

export function restoreChatEditorDraft(
  result: SessionsRewindResult,
  current?: readonly ChatAttachment[],
) {
  releaseChatAttachmentPayloads(current);
  const attachments: ChatAttachment[] = [];
  let incomplete = result.editorAttachmentsIncomplete;
  for (const {
    type,
    mimeType,
    data,
    fileName,
    origin,
    recordingRevision,
  } of result.editorAttachments ?? []) {
    const kind = mediaKindFromMime(mimeType);
    const recording = restoreRecordingIntent(type, mimeType, recordingRevision);
    const limit = recording.recordedAudio
      ? MAX_AUDIO_BYTES
      : kind === "document" || (origin && isNativeAudioMime(mimeType))
        ? MAX_DOCUMENT_BYTES
        : kind === "video"
          ? MAX_VIDEO_BYTES
          : RESTORED_MEDIA_MAX_BYTES;
    if (
      !RESTORED_ATTACHMENT_MIME.test(mimeType) ||
      estimateBase64DecodedBytes(data) > limit ||
      !isValidBase64(data)
    ) {
      incomplete = true;
      continue;
    }
    attachments.push({
      id: generateAttachmentId(),
      mimeType,
      ...recording,
      ...(origin ? { origin } : {}),
      ...(fileName ? { fileName } : {}),
      dataUrl: `data:${mimeType};base64,${data}`,
    });
  }
  return { draft: result.editorText ?? "", attachments, editorAttachmentsIncomplete: incomplete };
}

function beginChatBranchChange(
  state: ChatState,
  isCurrent: () => boolean,
  ownsRewind?: (id: string) => boolean,
) {
  state.chatInputRecall?.pending?.controller.abort();
  const changes = (chatHistoryRequests(state).branchChanges ??= new Set());
  const ready = Promise.withResolvers<boolean>();
  const change = { isCurrent, ready: ready.promise, ownsRewind };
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

export async function rewindChatHistory(
  state: RewindChatHistoryState,
  entryId: string,
  attachmentReads: Pick<ChatAttachmentReadLifecycle, "abortReads" | "readSignal">,
  onIncompleteRestore?: () => void,
  recovery?: {
    prepare: () => Promise<void>;
    complete: (kept?: SessionsRewindResult) => void;
    composerIsFree: () => boolean;
    formatError: (error: unknown) => string | undefined;
  },
): Promise<{ editorText?: string } | null> {
  if (!state.client || !state.connected || pendingChatBranchChange(state, entryId)) {
    return null;
  }
  const { sessionKey, agentParams, connectionIsCurrent, viewMatches, viewIsCurrent } =
    captureChatHistoryView(state);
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
  const ownsComposer = captureChatComposerReplacement(state, sessionKey, agentParams.agentId);
  const ownsRewind = (id: string) => id === entryId && ownsComposer();
  const finishChange = beginChatBranchChange(state, viewIsCurrent, ownsRewind);
  try {
    if (recovery) {
      await recovery.prepare();
      if (!connectionIsCurrent()) {
        return null;
      }
    }
    const result = await state.sessions.rewind(sessionKey, entryId, agentParams);
    const editorText = result.editorText ?? "";
    clearCachedChatMessagesForSession(state, sessionKey, agentParams.agentId, "cache-eviction");
    const reload = async () => {
      if (!viewMatches()) {
        return;
      }
      const entries = getChatSessionProjection(state).entries;
      const rewindIndex = entries.findIndex((entry) => entry.identity?.id === entryId);
      const retainedHistory = entries
        .slice(0, Math.max(0, rewindIndex))
        .filter((entry) => !entry.pending)
        .map((entry) => entry.message);
      clearRetainedReconnectReply(state);
      resetChatHistoryProjection(state, agentParams.agentId, retainedHistory);
      state.chatRunError = null;
      const history = loadChatHistory(state);
      finishChange(history);
      await Promise.all([history, refreshChatBranches(state)]);
    };
    if (
      state.canRestoreComposer?.() === false ||
      !connectionIsCurrent() ||
      !ownsComposer() ||
      readComposer() !== composerSignature ||
      (viewMatches() && recovery?.composerIsFree() === false)
    ) {
      if (editorText || result.editorAttachments?.length || result.editorAttachmentsIncomplete) {
        recovery?.complete(result);
      }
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
    recovery?.complete();
    if (!viewMatches()) {
      await reload();
      return null;
    }
    state.chatGoalDraftMode = null;
    state.chatReplyTarget = null;
    const restored = restoreChatEditorDraft(result, state.chatAttachments);
    state.chatAttachments = restored.attachments;
    state.handleChatDraftChange(restored.draft, []);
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
      setChatError(state, recovery?.formatError(error) ?? formatUiError(error));
      scheduleChatScroll(state);
    }
    return null;
  } finally {
    finishChange();
  }
}

export async function switchChatHistoryBranch(
  state: SwitchChatHistoryBranchState,
  leafEntryId: string,
): Promise<boolean> {
  if (!state.client || !state.connected) {
    return false;
  }
  const { sessionKey, agentParams, viewMatches, viewIsCurrent } = captureChatHistoryView(state);
  const finishChange = beginChatBranchChange(state, viewIsCurrent);
  try {
    await state.sessions.switchBranch(sessionKey, leafEntryId, agentParams);
    clearCachedChatMessagesForSession(state, sessionKey, agentParams.agentId, "cache-eviction");
    if (!viewMatches()) {
      return false;
    }
    clearRetainedReconnectReply(state);
    resetChatHistoryProjection(state, agentParams.agentId);
    state.chatRunError = null;
    const history = loadChatHistory(state);
    finishChange(history);
    await Promise.all([history, refreshChatBranches(state)]);
    return viewIsCurrent();
  } catch (error) {
    if (viewIsCurrent()) {
      setChatError(state, formatUiError(error));
      scheduleChatScroll(state);
    }
    return false;
  } finally {
    finishChange();
  }
}
