import { registerListener } from "../../../../src/shared/listeners.js";
import { chatQueueOrderKey, isMovableChatQueueItem } from "../../lib/chat/chat-queue-order.ts";
import type { ChatAttachment, ChatQueueItem, HumanMention } from "../../lib/chat/chat-types.ts";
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
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import {
  anyChatOutboxPaneMatches,
  readQueuedMessageById,
  locateVisibleQueuedMessage,
  type ChatQueueScopedSessionHost,
} from "./chat-queue.ts";

export type QueuedMessageEdit = {
  readonly agentId?: string;
  readonly gatewayOwner: string;
  readonly recoveryScope?: string;
  attachments: readonly ChatAttachment[];
  draftText: string;
  mentions?: readonly HumanMention[];
  id: string;
  orderKey: number;
  revision: number;
  replyToId?: string;
  readonly sessionKey: string;
  // An inline edit belongs to the live pane even when its source has only a legacy bucket address.
  readonly paneSessionKey: string;
  source: ChatQueueItem;
  sourceWasDurable: boolean;
};

type QueuedMessageEditHost = ChatQueueScopedSessionHost & {
  chatQueuedEdit?: QueuedMessageEdit | null;
};

const listeners = new WeakMap<QueuedMessageEditHost, Set<() => void>>();

export function subscribeQueuedMessageEdit(
  host: QueuedMessageEditHost,
  listener: () => void,
): () => void {
  let subscribers = listeners.get(host);
  if (!subscribers) {
    subscribers = new Set();
    listeners.set(host, subscribers);
  }
  return registerListener(subscribers, listener);
}

export function publishQueuedMessageEdit(host: QueuedMessageEditHost): void {
  for (const listener of listeners.get(host) ?? []) {
    listener();
  }
}

function currentQueuedMessageEditOwner(host: QueuedMessageEditHost) {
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

type QueuedMessageEditResult = "started" | "unavailable";

export const QUEUED_MESSAGE_EDIT_CONFLICT_ERROR =
  "A queued message is being edited in another pane. Finish or cancel that edit before editing it here.";
export const QUEUED_MESSAGE_EDIT_COMMAND_ERROR =
  "Queued-row edits cannot run commands. Cancel this edit and send the command from the composer.";
export const QUEUED_MESSAGE_EDIT_GONE_ERROR =
  "This message is no longer waiting. Your changes are still here, copy them into a new message.";
export const QUEUED_MESSAGE_EDIT_UNSENT_ERROR =
  "This edit wasn’t sent. The original message may already have run. Retry to send this one as well, or remove it.";
export const QUEUED_MESSAGE_REMOVAL_CONFLICT_ERROR =
  "A queued message is being edited in another pane. Finish or cancel that edit before removing it.";
export const QUEUED_MESSAGE_REORDER_CONFLICT_ERROR =
  "A queued message is being edited in another pane. Finish or cancel that edit before reordering it.";
export const QUEUED_MESSAGE_RETRY_CONFLICT_ERROR =
  "A queued message is being edited in another pane. Finish or cancel that edit before retrying it.";
export const QUEUED_MESSAGE_STEER_CONFLICT_ERROR =
  "A queued message is being edited in another pane. Finish or cancel that edit before steering it.";

export function activeQueuedMessageEdit(host: QueuedMessageEditHost): QueuedMessageEdit | null {
  const edit = host.chatQueuedEdit;
  const owner = currentQueuedMessageEditOwner(host);
  if (
    !edit ||
    !owner ||
    edit.gatewayOwner !== owner.gatewayOwner ||
    edit.recoveryScope !== owner.recoveryScope ||
    storedChatOutboxScopeKey(edit) !== storedChatOutboxScopeKey(owner) ||
    !uiConversationMatches(
      host,
      owner.paneSessionKey,
      edit.paneSessionKey,
      edit.agentId,
      owner.agentId,
    )
  ) {
    return null;
  }
  return edit;
}

export function isQueuedMessageBeingEdited(
  host: ChatQueueScopedSessionHost & Pick<QueuedMessageEditHost, "chatQueuedEdit">,
  id: string,
): boolean {
  const gatewayOwner = storageTargetForGateway(host.settings?.gatewayUrl).gatewayOwner;
  return anyChatOutboxPaneMatches(host, (pane) => {
    const edit = activeQueuedMessageEdit(pane);
    return edit?.id === id && edit.gatewayOwner === gatewayOwner;
  });
}

export function beginQueuedMessageEdit(
  host: QueuedMessageEditHost,
  id: string,
  gatewayItem?: ChatQueueItem,
): QueuedMessageEditResult {
  const owner = currentQueuedMessageEditOwner(host);
  const item = gatewayItem ?? locateVisibleQueuedMessage(host, id)?.item;
  if (
    !owner ||
    !item ||
    (!gatewayItem && !isMovableChatQueueItem(item)) ||
    Boolean(item.attachmentStorageError) ||
    Boolean(item.attachments?.some((attachment) => !getChatAttachmentDataUrl(attachment))) ||
    item.localCommandName ||
    activeQueuedMessageEdit(host) ||
    isQueuedMessageBeingEdited(host, id)
  ) {
    return "unavailable";
  }
  host.chatQueuedEdit = {
    ...owner,
    attachments: item.attachments ?? [],
    draftText: item.text,
    mentions: item.mentions,
    id,
    orderKey: chatQueueOrderKey(item),
    revision: 0,
    ...(item.replyToId ? { replyToId: item.replyToId } : {}),
    source: { ...item },
    sourceWasDurable: chatOutboxOwner(host).durable(host, id) !== undefined,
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
  if (!activeQueuedMessageEdit(host)) {
    return false;
  }
  host.chatQueuedEdit = null;
  publishQueuedMessageEdit(host);
  return true;
}

export function retireEditedQueuedMessageSource(
  host: QueuedMessageEditHost,
  admittedDurably: boolean,
  nextAttachments: readonly ChatAttachment[] = [],
  editOverride?: QueuedMessageEdit,
): void {
  const edit = editOverride ?? activeQueuedMessageEdit(host);
  if (!edit || (editOverride && host.chatQueuedEdit !== edit)) {
    return;
  }
  if (!admittedDurably) {
    const source = readQueuedMessageById(host, edit.id);
    if (
      edit.sourceWasDurable ||
      chatOutboxOwner(host).durable(host, edit.id) !== undefined ||
      !source ||
      !sameQueuedDeliveryVersion(source, edit.source)
    ) {
      return;
    }
  }
  host.chatQueuedEdit = null;
  chatOutboxOwner(host).remove(host, edit.id);
  releaseDisplacedChatAttachmentPayloads(edit.attachments, [nextAttachments]);
  publishQueuedMessageEdit(host);
}
