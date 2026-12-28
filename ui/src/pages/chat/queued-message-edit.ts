import { registerListener } from "../../../../src/shared/listeners.js";
import { chatQueueOrderKey, isMovableChatQueueItem } from "../../lib/chat/chat-queue-order.ts";
import type { ChatQueueItem, HumanMention } from "../../lib/chat/chat-types.ts";
import { updateHumanMentions } from "../../lib/chat/human-mentions.ts";
import { sameQueuedDeliveryVersion } from "../../lib/chat/outbox-store-codec.ts";
import { storedChatOutboxScopeKey } from "../../lib/chat/outbox-store-scope.ts";
import { storageTargetForGateway } from "../../lib/chat/outbox-store.ts";
import {
  resolveStoredUiConversationIdentity,
  resolveUiConversationIdentity,
  uiConversationMatches,
} from "../../lib/sessions/session-key.ts";
import {
  getChatAttachmentDataUrl,
  releaseDisplacedChatAttachmentPayloads,
} from "./attachment-payload-store.ts";
import type { ChatOutboxHost, QueuedMessageEdit } from "./chat-outbox-owner.projection.ts";
import { chatOutboxOwner, chatOutboxPaneBinding } from "./chat-outbox-owner.ts";
import { locateVisibleQueuedMessage, type ChatQueueScopedSessionHost } from "./chat-queue.ts";

export type { QueuedMessageEdit };

type QueuedMessageEditHost = ChatQueueScopedSessionHost & {
  chatQueuedEdit?: QueuedMessageEdit | null;
};

const listeners = new WeakMap<ChatOutboxHost, Set<() => void>>();

export function subscribeQueuedMessageEdit(host: ChatOutboxHost, listener: () => void): () => void {
  let subscribers = listeners.get(host);
  if (!subscribers) {
    subscribers = new Set();
    listeners.set(host, subscribers);
  }
  return registerListener(subscribers, listener);
}

export function publishQueuedMessageEdit(host: ChatOutboxHost): void {
  for (const listener of listeners.get(host) ?? []) {
    listener();
  }
}

function currentQueuedMessageEditOwner(host: ChatOutboxHost) {
  if (host.connected && host.client && !host.client.recoveryScopeReady) {
    return null;
  }
  return {
    ...resolveStoredUiConversationIdentity(host, host.sessionKey),
    paneSessionKey: resolveUiConversationIdentity(host, host.sessionKey).sessionKey,
    gatewayOwner: storageTargetForGateway(host.settings?.gatewayUrl).gatewayOwner,
    recoveryScope: host.client?.recoveryScope?.trim() || undefined,
  };
}

type QueuedMessageEditResult = "started" | "restored" | "unavailable";

export const QUEUED_MESSAGE_EDIT_CONFLICT_ERROR =
  "A queued message is being edited in another pane. Finish or cancel that edit before editing it here.";
export const QUEUED_MESSAGE_REMOVAL_CONFLICT_ERROR =
  "A queued message is being edited in another pane. Finish or cancel that edit before removing it.";
export const QUEUED_MESSAGE_REORDER_CONFLICT_ERROR =
  "A queued message is being edited in another pane. Finish or cancel that edit before reordering it.";
export const QUEUED_MESSAGE_RETRY_CONFLICT_ERROR =
  "A queued message is being edited in another pane. Finish or cancel that edit before retrying it.";
export const QUEUED_MESSAGE_STEER_CONFLICT_ERROR =
  "A queued message is being edited in another pane. Finish or cancel that edit before steering it.";

export function activeQueuedMessageEdit(host: ChatOutboxHost): QueuedMessageEdit | null {
  return ownedEdit(host, host.chatQueuedEdit);
}

function ownedEdit(host: ChatOutboxHost, edit: QueuedMessageEdit | null | undefined) {
  const owner = edit && currentQueuedMessageEditOwner(host);
  return edit &&
    owner &&
    edit.gatewayOwner === owner.gatewayOwner &&
    edit.recoveryScope === owner.recoveryScope &&
    storedChatOutboxScopeKey(edit) === storedChatOutboxScopeKey(owner) &&
    uiConversationMatches(
      host,
      owner.paneSessionKey,
      edit.paneSessionKey,
      edit.agentId,
      owner.agentId,
    )
    ? edit
    : null;
}

export function queuedEditSettlementTarget(
  host: ChatOutboxHost,
  edit: QueuedMessageEdit,
  retain: boolean,
  target: ChatOutboxHost,
  findPane: (matches: (pane: ChatOutboxHost) => boolean) => ChatOutboxHost | undefined,
) {
  if (!retain) {
    return target.chatQueuedEdit === edit ? target : host;
  }
  const available = (pane: ChatOutboxHost) =>
    (!pane.chatQueuedEdit || pane.chatQueuedEdit === edit) && ownedEdit(pane, edit) === edit;
  const next =
    chatOutboxPaneBinding(target) !== null && available(target) ? target : findPane(available);
  if (next && next.chatQueuedEdit !== edit) {
    if (host.chatQueuedEdit === edit) {
      host.chatQueuedEdit = null;
    }
    next.chatQueuedEdit = edit;
  }
  return next;
}

export function isQueuedMessageBeingEdited(host: ChatOutboxHost, id: string): boolean {
  const owner = chatOutboxOwner(host);
  const editing = (pane: ChatOutboxHost) => activeQueuedMessageEdit(pane)?.id === id;
  return Boolean(
    owner.admissions.pending(id)?.sourceId || editing(host) || owner.findPane(editing),
  );
}

function isEditableQueuedItem(item: ChatQueueItem): boolean {
  return (
    isMovableChatQueueItem(item) &&
    !item.localCommandName &&
    !item.attachmentStorageError &&
    !item.attachments?.some((attachment) => !getChatAttachmentDataUrl(attachment))
  );
}

export function editableFailedMessageIds(host: QueuedMessageEditHost): ReadonlySet<string> {
  const ids = new Set<string>();
  if (currentQueuedMessageEditOwner(host)) {
    const owner = chatOutboxOwner(host);
    for (const item of host.chatQueue) {
      if (
        owner.failedDraft(item.id) &&
        isEditableQueuedItem(item) &&
        !isQueuedMessageBeingEdited(host, item.id)
      ) {
        ids.add(item.id);
      }
    }
  }
  return ids;
}

export function beginQueuedMessageEdit(
  host: QueuedMessageEditHost,
  id: string,
): QueuedMessageEditResult {
  const owner = currentQueuedMessageEditOwner(host);
  const outbox = chatOutboxOwner(host);
  let item = locateVisibleQueuedMessage(host, id)?.item;
  if (
    !owner ||
    !item ||
    !isEditableQueuedItem(item) ||
    host.chatQueuedEdit?.verify ||
    activeQueuedMessageEdit(host) ||
    isQueuedMessageBeingEdited(host, id)
  ) {
    return "unavailable";
  }
  const save = outbox.admissions.verifyForMutation(id);
  if (save === "unverified") {
    return "unavailable";
  }
  const draft = outbox.failedDraft(id);
  if (save === "missing") {
    if (!draft) {
      return "restored";
    }
    item = locateVisibleQueuedMessage(host, id)?.item;
    if (!item || !isEditableQueuedItem(item)) {
      return "unavailable";
    }
  }
  host.chatQueuedEdit = {
    ...owner,
    ...(draft ?? {
      attachments: item.attachments ?? [],
      draftText: item.text,
      mentions: item.mentions,
    }),
    id,
    orderKey: chatQueueOrderKey(item),
    revision: 0,
    ...(item.replyToId ? { replyToId: item.replyToId } : {}),
    source: { ...item },
    sourceWasDurable: outbox.durable(host, id) !== undefined,
  };
  publishQueuedMessageEdit(host);
  return "started";
}

export function updateQueuedMessageEdit(
  host: QueuedMessageEditHost,
  draftText: string,
  mentions?: readonly HumanMention[],
): boolean {
  const edit = activeQueuedMessageEdit(host);
  if (!edit) {
    return false;
  }
  edit.mentions = mentions ?? updateHumanMentions(edit.draftText, draftText, edit.mentions);
  edit.draftText = draftText;
  edit.revision += 1;
  publishQueuedMessageEdit(host);
  return true;
}

export function cancelQueuedMessageEdit(host: QueuedMessageEditHost): boolean {
  const edit = activeQueuedMessageEdit(host);
  if (!edit || edit.verify?.() === "unverified") {
    return false;
  }
  host.chatQueuedEdit = null;
  publishQueuedMessageEdit(host);
  return true;
}

export function retireEditedQueuedMessageSource(
  host: ChatOutboxHost,
  admittedDurably: boolean,
  replacement: ChatQueueItem,
  edit: QueuedMessageEdit,
  revision: number | undefined,
  recoveredEditor?: ChatOutboxHost,
): void {
  const editor = recoveredEditor ?? host;
  const unchanged = edit.revision === revision;
  if (editor.chatQueuedEdit !== edit && !(recoveredEditor && admittedDurably && unchanged)) {
    return;
  }
  if (!admittedDurably) {
    const source = chatOutboxOwner(host).locate(host, edit.id)?.item;
    if (
      edit.sourceWasDurable ||
      chatOutboxOwner(host).durable(host, edit.id) !== undefined ||
      !source ||
      !sameQueuedDeliveryVersion(source, edit.source)
    ) {
      return;
    }
  }
  if (editor.chatQueuedEdit === edit) {
    editor.chatQueuedEdit = unchanged
      ? null
      : { ...edit, id: replacement.id, source: replacement, sourceWasDurable: admittedDurably };
  }
  chatOutboxOwner(host).remove(host, edit.id);
  if (unchanged) {
    releaseDisplacedChatAttachmentPayloads(edit.attachments, [replacement.attachments ?? []]);
  }
  publishQueuedMessageEdit(editor);
}
