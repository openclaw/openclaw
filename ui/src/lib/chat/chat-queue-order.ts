import type { ChatQueueDisplayItem, ChatQueueItem } from "./chat-types.ts";

type ChatQueuePosition = Pick<ChatQueueItem, "createdAt" | "orderKey">;

export function chatQueueOrderKey(item: ChatQueuePosition): number {
  return item.orderKey ?? item.createdAt;
}

export function compareChatQueueOrder(left: ChatQueuePosition, right: ChatQueuePosition): number {
  return chatQueueOrderKey(left) - chatQueueOrderKey(right);
}

export const isCapturedInterrupt = (item: ChatQueueItem) =>
  item.offlineTarget === "captured" && item.queueMode === "interrupt";

export function isMovableChatQueueItem(
  item: ChatQueueItem,
  action: "move" | "edit" = "move",
): boolean {
  const interrupt = isCapturedInterrupt(item);
  return (
    (!interrupt || (action === "edit" && item.sendRequestStartedAtMs === undefined)) &&
    !item.pendingRunId &&
    !item.intent &&
    (item.sendAttempts ?? 0) === 0 &&
    (item.sendState === undefined ||
      (item.sendState === "held" && interrupt) ||
      item.sendState === "waiting-idle" ||
      item.sendState === "waiting-reconnect" ||
      item.sendState === "failed")
  );
}

export function isMovableGatewayQueueItem(item: ChatQueueDisplayItem): boolean {
  return (
    item.serverQueued === true &&
    item.orderKey !== undefined &&
    !item.steering &&
    !item.unconfirmed &&
    !item.cancelled &&
    !item.removing
  );
}

export function chatQueueMovableSegments(
  queue: readonly ChatQueueItem[],
  isMovable: (item: ChatQueueItem) => boolean = isMovableChatQueueItem,
): ChatQueueItem[][] {
  const segments: ChatQueueItem[][] = [];
  let run: ChatQueueItem[] = [];
  for (const item of queue.toSorted(compareChatQueueOrder)) {
    if (isMovable(item)) {
      run.push(item);
      continue;
    }
    if (run.length > 0) {
      segments.push(run);
      run = [];
    }
  }
  if (run.length > 0) {
    segments.push(run);
  }
  return segments;
}

export function reorderChatQueueItems(
  queue: readonly ChatQueueItem[],
  id: string,
  toIndex: number,
): ChatQueueItem[] {
  const ordered = queue.toSorted(compareChatQueueOrder);
  const from = ordered.findIndex((item) => item.id === id);
  const to = Math.min(Math.max(toIndex, 0), ordered.length - 1);
  if (from < 0 || from === to) {
    return [];
  }
  const keys = ordered.map(chatQueueOrderKey);
  for (let index = 1; index < keys.length; index += 1) {
    keys[index] = Math.max(keys[index]!, keys[index - 1]! + 1);
  }
  const moved = ordered.splice(from, 1)[0]!;
  ordered.splice(to, 0, moved);
  return ordered.flatMap((item, index) =>
    chatQueueOrderKey(item) === keys[index] ? [] : [{ ...item, orderKey: keys[index]! }],
  );
}

export function isFollowUpQueueMode(mode: ChatQueueItem["queueMode"]): boolean {
  return mode === "followup" || mode === "collect";
}
