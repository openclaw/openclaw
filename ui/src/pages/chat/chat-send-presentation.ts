import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { t } from "../../lib/reactive/i18n.ts";

export type ChatQueueRetryActions = {
  onRetryQueuedMessage?: (id: string) => void;
  editingQueuedMessageId?: string | null;
  queuedMessageAction?: {
    id: string;
    label?: string;
    waitingForPlacement?: boolean;
    onAction?: () => void;
    onDiscard?: () => void;
  };
};

export function chatQueueRetryAction(
  status: {
    id: string;
    state: ChatQueueItem["sendState"];
    savedRecording?: ChatQueueItem["savedRecording"];
  },
  actions: ChatQueueRetryActions,
) {
  if (
    status.savedRecording === "local" ||
    status.id === actions.editingQueuedMessageId ||
    (status.state !== "failed" && status.state !== "held")
  ) {
    return undefined;
  }
  return actions.queuedMessageAction?.id === status.id
    ? (actions.queuedMessageAction.onAction ?? actions.onRetryQueuedMessage)
    : actions.onRetryQueuedMessage;
}

export function isChatSendReconnecting(
  state: ChatQueueItem["sendState"],
  connected: boolean | undefined,
): boolean {
  return state === "waiting-reconnect" && connected !== true;
}

export function describeChatQueueAttachmentLabels(
  labels: readonly (string | undefined)[],
  imageCount = 0,
): string {
  let annotations = 0;
  const descriptions: string[] = [];
  for (const label of labels) {
    if (label === "selection-comment.txt") {
      annotations += 1;
    } else if (label) {
      descriptions.push(label);
    }
  }
  if (annotations) {
    descriptions.unshift(
      t(annotations === 1 ? "chat.queue.annotationCount" : "chat.queue.annotationsCount", {
        count: String(annotations),
      }),
    );
  }
  return (
    descriptions.join(", ") ||
    (imageCount ? t("chat.queue.imageCount", { count: String(imageCount) }) : "")
  );
}
