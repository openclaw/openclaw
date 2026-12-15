import type {
  QaBusMessage,
  QaBusSnapshotConversation,
  QaBusThread,
} from "openclaw/plugin-sdk/qa-channel-protocol";

type ConversationIdentity = Pick<QaBusSnapshotConversation, "accountId" | "id" | "kind">;

export function conversationSelectionKey(identity: ConversationIdentity): string {
  return JSON.stringify([identity.accountId, identity.kind, identity.id]);
}

export function findConversationBySelectionKey(
  conversations: QaBusSnapshotConversation[],
  selectionKey: string | null,
): QaBusSnapshotConversation | undefined {
  if (!selectionKey) {
    return undefined;
  }
  return conversations.find(
    (conversation) => conversationSelectionKey(conversation) === selectionKey,
  );
}

export function messageConversationSelectionKey(message: QaBusMessage): string {
  return conversationSelectionKey({
    accountId: message.accountId,
    id: message.conversation.id,
    kind: message.conversation.kind,
  });
}

export function threadConversationSelectionKey(thread: QaBusThread): string {
  return conversationSelectionKey({
    accountId: thread.accountId,
    id: thread.conversationId,
    kind: "channel",
  });
}
