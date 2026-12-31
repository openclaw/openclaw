import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { t } from "../../lib/reactive/i18n.ts";

export function chatQueueRetryPositions(queue: readonly ChatQueueItem[]) {
  const positions = new Map<string, number>();
  for (const item of queue) {
    if (item.sendState === "failed" || item.sendState === "held") {
      positions.set(item.id, positions.size + 1);
    }
  }
  return positions;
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
