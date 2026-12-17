import { estimateBase64DecodedBytes, isValidBase64 } from "@openclaw/media-core/base64";
import {
  MAX_DOCUMENT_BYTES,
  MAX_VIDEO_BYTES,
  mediaKindFromMime,
} from "@openclaw/media-core/constants";
import type { SessionsRewindResult } from "../../api/types.ts";
import type { ChatAttachment } from "../../lib/chat/chat-types.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { generateAttachmentId, releaseChatAttachmentPayloads } from "./attachment-payload-store.ts";
import { requestChatAbort } from "./chat-abort-request.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { loadChatHistory } from "./chat-history.ts";
import { getChatPendingInputs, mutateChatPendingInput } from "./chat-pending-inputs.ts";
import { chatRunPresentation } from "./chat-run-presentation.ts";
import type { ChatHistoryHost } from "./chat-state-contract.ts";
import { isIncognitoComposerScope } from "./composer-persistence-state.ts";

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
