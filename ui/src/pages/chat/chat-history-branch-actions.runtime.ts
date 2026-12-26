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
import { generateAttachmentId, releaseChatAttachmentPayloads } from "./attachment-payload-store.ts";
import { restoreRecordingIntent } from "./attachment-restoration.ts";
import {
  clearCachedChatMessagesForSession,
  type ChatHistoryView,
  type FinishChatBranchChange,
  type RewindChatHistoryState,
  type SwitchChatHistoryBranchState,
} from "./chat-history-actions.ts";
import { refreshChatBranches } from "./chat-history-branches.ts";
import { resetChatHistoryProjection } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import { clearRetainedReconnectReply } from "./chat-reconnect-reply.ts";
import { loadChatComposerState, persistChatComposerState } from "./composer-draft-storage.ts";
import { getChatSessionProjection } from "./history-merge.ts";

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

async function reloadChangedChatHistory(
  state: RewindChatHistoryState | SwitchChatHistoryBranchState,
  finishChange: FinishChatBranchChange,
  ...projection: [agentId: string | undefined, retainedHistory?: unknown[]]
) {
  clearRetainedReconnectReply(state);
  resetChatHistoryProjection(state, ...projection);
  state.chatRunError = null;
  const history = loadChatHistory(state);
  finishChange(history);
  await Promise.all([history, refreshChatBranches(state)]);
}

export async function applyChatHistoryRewind(
  state: RewindChatHistoryState,
  entryId: string,
  view: ChatHistoryView,
  finishChange: FinishChatBranchChange,
  composer: {
    isCurrent: () => boolean;
    abortReads: () => void;
    onIncompleteRestore?: () => void;
  },
): Promise<{ editorText?: string } | null> {
  const { sessionKey, agentParams, connectionIsCurrent, viewMatches } = view;
  const result = await state.sessions.rewind(sessionKey, entryId, agentParams);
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
    await reloadChangedChatHistory(state, finishChange, agentParams.agentId, retainedHistory);
  };
  if (!connectionIsCurrent() || !composer.isCurrent()) {
    await reload();
    return null;
  }
  persistChatComposerState(state, sessionKey, {
    agentId: agentParams.agentId,
    draft: result.editorText ?? "",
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
  composer.abortReads();
  if (restored.editorAttachmentsIncomplete) {
    composer.onIncompleteRestore?.();
  }
  await reload();
  return result;
}

export async function applyChatHistoryBranchSwitch(
  state: SwitchChatHistoryBranchState,
  leafEntryId: string,
  view: ChatHistoryView,
  finishChange: FinishChatBranchChange,
): Promise<boolean> {
  const { sessionKey, agentParams, viewMatches, viewIsCurrent } = view;
  await state.sessions.switchBranch(sessionKey, leafEntryId, agentParams);
  clearCachedChatMessagesForSession(state, sessionKey, agentParams.agentId, "cache-eviction");
  if (!viewMatches()) {
    return false;
  }
  await reloadChangedChatHistory(state, finishChange, agentParams.agentId);
  return viewIsCurrent();
}
