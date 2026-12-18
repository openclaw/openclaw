import { estimateBase64DecodedBytes, isValidBase64 } from "@openclaw/media-core/base64";
import {
  MAX_DOCUMENT_BYTES,
  MAX_VIDEO_BYTES,
  mediaKindFromMime,
} from "@openclaw/media-core/constants";
import type { SessionsRewindResult } from "../../api/types.ts";
import type { ChatAttachment } from "../../lib/chat/chat-types.ts";
import type { ComposerDraftSource } from "../../lib/chat/composer-draft-changes.ts";
import { formatUiError } from "../../lib/format-error.ts";
import type { SessionCapability } from "../../lib/sessions/index.ts";
import {
  scopedAgentParamsForSession,
  visibleSessionMatches,
} from "../../lib/sessions/navigation.ts";
import { parseAgentSessionKey } from "../../lib/sessions/session-key.ts";
import { generateAttachmentId, releaseChatAttachmentPayloads } from "./attachment-payload-store.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { refreshChatBranches } from "./chat-history-branches.ts";
import { resetChatHistoryProjection, setChatError } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import type { ChatHistoryHost, ChatState } from "./chat-state-contract.ts";
import type { ChatAttachmentReadLifecycle } from "./components/chat-attachment-reads.ts";
import {
  captureChatComposerReplacement,
  loadChatComposerState,
  persistChatComposerState,
} from "./composer-draft-storage.ts";
import { chatAttachmentDraftSignature } from "./composer-draft.ts";
import { getChatSessionProjection } from "./history-merge.ts";
import { scheduleChatScroll } from "./scroll.ts";
import { clearChatMessagesFromCache } from "./session-message-cache.ts";
import type { SessionSnapshotInvalidationReason } from "./session-snapshot-invalidation-events.ts";

type RewindChatHistoryState = ChatHistoryHost &
  Parameters<typeof persistChatComposerState>[0] &
  Parameters<typeof scheduleChatScroll>[0] & {
    handleChatDraftChange: (next: string, mentions?: ChatState["chatMentions"]) => void;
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
  for (const { mimeType, data, fileName } of result.editorAttachments ?? []) {
    const kind = mediaKindFromMime(mimeType);
    const limit =
      kind === "document"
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
      ...(fileName ? { fileName } : {}),
      dataUrl: `data:${mimeType};base64,${data}`,
    });
  }
  return { draft: result.editorText ?? "", attachments, editorAttachmentsIncomplete: incomplete };
}

export async function rewindChatHistory(
  state: RewindChatHistoryState,
  entryId: string,
  attachmentReads: Pick<ChatAttachmentReadLifecycle, "abortReads" | "readSignal">,
  onIncompleteRestore?: () => void,
  owner?: () => boolean,
): Promise<{ editorText?: string } | null> {
  if (!state.client || !state.connected) {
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
  const ownsComposer =
    owner ?? captureChatComposerReplacement(state, sessionKey, agentParams.agentId);
  try {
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
      resetChatHistoryProjection(state, agentParams.agentId, retainedHistory);
      await Promise.all([loadChatHistory(state), refreshChatBranches(state)]);
    };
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

export async function switchChatHistoryBranch(
  state: SwitchChatHistoryBranchState,
  leafEntryId: string,
): Promise<boolean> {
  if (!state.client || !state.connected) {
    return false;
  }
  const { sessionKey, agentParams, viewMatches, viewIsCurrent } = captureChatHistoryView(state);
  try {
    await state.sessions.switchBranch(sessionKey, leafEntryId, agentParams);
    clearCachedChatMessagesForSession(state, sessionKey, agentParams.agentId, "cache-eviction");
    if (!viewMatches()) {
      return false;
    }
    resetChatHistoryProjection(state, agentParams.agentId);
    await Promise.all([loadChatHistory(state), refreshChatBranches(state)]);
    return viewIsCurrent();
  } catch (error) {
    if (viewIsCurrent()) {
      setChatError(state, formatUiError(error));
      scheduleChatScroll(state);
    }
    return false;
  }
}

export async function changeHistory(
  kind: "rewind" | "switch" | "fork",
  entryId: string,
  state: RewindChatHistoryState &
    SwitchChatHistoryBranchState & {
      sessions: Pick<SessionCapability, "forkAtMessage">;
    },
  reads: ChatAttachmentReadLifecycle,
  onIncomplete: () => void,
  rewind:
    | {
        draft: ReturnType<ComposerDraftSource["read"]>;
        reply: ChatState["chatReplyTarget"];
        ownsComposer: () => boolean;
      }
    | undefined,
  select: (sessionKey: string) => boolean,
  handoff: (sessionKey: string, draft: ReturnType<typeof restoreChatEditorDraft>) => void,
) {
  if (kind === "switch") {
    return switchChatHistoryBranch(state, entryId);
  }
  if (kind === "rewind") {
    if (!rewind?.ownsComposer()) {
      return false;
    }
    const { draft: before, reply } = rewind;
    if (
      before.attachmentReadRevision !== reads.revision ||
      chatAttachmentDraftSignature(
        before.draft,
        before.attachments,
        before.goalDraftMode,
        before.mentions,
        reply,
      ) !==
        chatAttachmentDraftSignature(
          state.chatMessage,
          state.chatAttachments,
          state.chatGoalDraftMode,
          state.chatMentions,
          state.chatReplyTarget,
        )
    ) {
      return false;
    }
    return Boolean(
      await rewindChatHistory(state, entryId, reads, onIncomplete, rewind.ownsComposer),
    );
  }
  const key = state.sessionKey;
  const result = await state.sessions.forkAtMessage(
    key,
    entryId,
    scopedAgentParamsForSession(state, key),
  );
  if (!select(result.sessionKey)) {
    return false;
  }
  const draft = restoreChatEditorDraft(result);
  persistChatComposerState(state, result.sessionKey, {
    agentId: parseAgentSessionKey(result.sessionKey)?.agentId,
    draft: draft.draft,
    mentions: [],
    replyTarget: null,
  });
  handoff(result.sessionKey, draft);
  return true;
}
