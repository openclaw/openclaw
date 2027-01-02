import { registerListener } from "../../../../src/shared/listeners.js";
import {
  chatQueueOrderKey,
  isCapturedInterrupt,
  isMovableChatQueueItem,
} from "../../lib/chat/chat-queue-order.ts";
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
import { shouldRenderQueuedSendInThread } from "./chat-progress.ts";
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

export function isBlankInterruptEdit(edit: QueuedMessageEdit): boolean {
  return isCapturedInterrupt(edit.source) && !edit.draftText.trim() && !edit.attachments.length;
}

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

type QueuedMessageEditResult = "started" | "unavailable" | "conflict";

export const QUEUED_MESSAGE_EDIT_CONFLICT_ERROR =
  "A queued message is being edited in another pane. Finish or cancel that edit before editing it here.";
export const QUEUED_MESSAGE_EDIT_COMMAND_ERROR =
  "Queued-row edits cannot run commands. Cancel this edit and send the command from the composer.";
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
  const owner = edit && currentQueuedMessageEditOwner(host);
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

function isEditableQueuedItem(
  host: QueuedMessageEditHost,
  item: ChatQueueItem,
  source?: "transcript" | ChatQueueItem,
) {
  return (
    item.savedRecording !== "local" &&
    (source !== "transcript" ||
      (item.sendState === "failed" &&
        item.sendAttempts === 0 &&
        item.sendRequestStartedAtMs === undefined &&
        item.retryLifecycleRevision === undefined &&
        !item.workContextUnavailable &&
        !item.widgetPrompt &&
        item.text.trim().length > 0 &&
        shouldRenderQueuedSendInThread(item) &&
        !chatOutboxOwner(host).hasVolatile(host, item.id))) &&
    (typeof source === "object" || isMovableChatQueueItem(item, "edit")) &&
    !item.localCommandName &&
    !item.attachmentStorageError &&
    !item.attachments?.some((attachment) => !getChatAttachmentDataUrl(attachment))
  );
}

export function editableFailedMessageIds(
  host: QueuedMessageEditHost,
): ReadonlySet<string> | undefined {
  let ids: Set<string> | undefined;
  if (host.chatQueue.length && currentQueuedMessageEditOwner(host)) {
    for (const item of host.chatQueue) {
      if (
        isEditableQueuedItem(host, item, "transcript") &&
        !isQueuedMessageBeingEdited(host, item.id)
      ) {
        (ids ??= new Set()).add(item.id);
      }
    }
  }
  return ids;
}

export function beginQueuedMessageEdit(
  host: QueuedMessageEditHost,
  id: string,
  source?: "transcript" | ChatQueueItem,
): QueuedMessageEditResult {
  const owner = currentQueuedMessageEditOwner(host);
  const located =
    typeof source === "object"
      ? { item: source, durable: undefined }
      : locateVisibleQueuedMessage(host, id);
  if (
    !owner ||
    !located ||
    !isEditableQueuedItem(host, located.item, source) ||
    activeQueuedMessageEdit(host)
  ) {
    return "unavailable";
  }
  if (isQueuedMessageBeingEdited(host, id)) {
    return "conflict";
  }
  const { item, durable } = located;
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
    sourceWasDurable: durable !== undefined,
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

export function holdQueuedMessageEdit(
  host: QueuedMessageEditHost,
  previous: ChatQueueItem,
  held: ChatQueueItem,
): void {
  anyChatOutboxPaneMatches(host, (pane) => {
    const edit = activeQueuedMessageEdit(pane);
    if (!edit || !sameQueuedDeliveryVersion(edit.source, previous)) {
      return false;
    }
    pane.chatQueuedEdit = {
      ...edit,
      source: { ...edit.source, sendState: held.sendState, sendError: held.sendError },
    };
    publishQueuedMessageEdit(pane);
    return true;
  });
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
