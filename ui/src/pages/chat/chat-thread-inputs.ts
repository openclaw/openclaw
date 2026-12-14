import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import type { ChatPendingInputsPage } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { compareChatQueueOrder } from "../../lib/chat/chat-queue-order.ts";
import type { ChatItem, ChatQueueItem } from "../../lib/chat/chat-types.ts";
import {
  pendingInputSetupStatus,
  type PendingInputDisplayOptions,
} from "./chat-pending-input-display.ts";
import { buildPendingInputItems } from "./chat-pending-input-presentation.ts";
import { isQueuedSendInlineState, shouldRenderQueuedSendInThread } from "./chat-progress.ts";
import {
  buildMessageItems,
  hasRenderableNormalizedMessage,
  insertChatItemsByTimestamp,
  isPendingSendMessage,
  queuedSendThreadMessage,
  readPendingSendStatus,
} from "./chat-thread-items.ts";
import { followingChatInput, selectChatInputDisplay } from "./history-merge.ts";
import { persistedSteerTargetRunId } from "./stream-causal-boundary.ts";
import { isLiveTerminalForRun } from "./terminal-message-identity.ts";

type InputBlock = {
  items: ChatItem[];
  runId?: string;
  initial?: boolean;
  local?: boolean;
  bypassesQueue?: boolean;
  targetRunId?: string;
  beforeKey?: string;
};

export type ChatInputOrderState = { keys: string[] };

export type ChatInputPlacementProps = PendingInputDisplayOptions & {
  queue?: ChatQueueItem[];
  initialTurnId?: string;
  pendingInputs?: ChatPendingInputsPage["items"];
};

export function placeChatInputs(
  items: ChatItem[],
  history: readonly unknown[],
  props: ChatInputPlacementProps,
  orderState: ChatInputOrderState,
  currentRunId: string | null,
  hideSearchMiss: (message: unknown, key: string) => void,
) {
  const orderedQueue = (props.queue ?? []).toSorted(compareChatQueueOrder);
  const inputs = props.pendingInputs ?? [];
  const displayed = inputs.length
    ? history.filter((message) => {
        if (readPendingSendStatus(message)?.state !== "sending") {
          return true;
        }
        const id = readSessionMessageIdentity(message)?.sendId;
        return !inputs.some(
          (input) =>
            input.runId &&
            input.runId === id &&
            (input.steerNow || pendingInputSetupStatus(input, props)),
        );
      })
    : history;
  const { queue, pendingInputs } = selectChatInputDisplay(displayed, orderedQueue, inputs);
  const historicalKeys = new Set<string>();
  const pendingKeys = new Set<string>();
  const unstartedRunIds = new Set<string>();
  const blocks: InputBlock[] = [];
  let activeInputKey: string | undefined;
  let previousStoppedKey: string | undefined;
  for (const input of pendingInputs) {
    const inputItems = buildPendingInputItems([input], props);
    const first = inputItems[0];
    if (!first) {
      continue;
    }
    if (
      input.state === "cancelled" &&
      input.runId &&
      inputItems.some((item) => item.kind === "notice" && item.retiredPendingInput)
    ) {
      unstartedRunIds.add(input.runId);
    }
    for (const item of inputItems) {
      hideSearchMiss(input.message, item.key);
    }
    if (input.state === "queued") {
      blocks.push({
        items: inputItems,
        runId: input.runId,
        targetRunId: input.steerNow ? (currentRunId ?? undefined) : undefined,
      });
      if (currentRunId ? input.runId === currentRunId : displayed.length === 0 && !activeInputKey) {
        activeInputKey = first.key;
      }
      continue;
    }
    insertChatItemsByTimestamp(items, [{ item: first, bounds: { afterKey: previousStoppedKey } }]);
    items.splice(items.indexOf(first) + 1, 0, ...inputItems.slice(1));
    for (const item of inputItems) {
      historicalKeys.add(item.key);
    }
    previousStoppedKey = inputItems.at(-1)!.key;
  }
  const acceptedBlocks = new Map(
    blocks.flatMap((block) => (block.runId ? [[block.runId, block] as const] : [])),
  );
  const acceptedKeys = new Map(blocks.map((block) => [block.items[0]!.key, block]));
  const historyItems = new Map(items.map((item) => [item.key, item]));
  if (unstartedRunIds.size || displayed.length !== history.length) {
    let nextKey: string | undefined;
    for (let index = items.length - 1; index >= 0; index--) {
      const item = items[index]!;
      const block = acceptedKeys.get(item.key);
      if (block && item.kind === "message" && isPendingSendMessage(item.message)) {
        block.beforeKey = nextKey;
        items.splice(index, 1);
      } else if (
        item.kind === "notice" &&
        item.runError &&
        unstartedRunIds.has(item.runError.runId)
      ) {
        items.splice(index, 1);
        historyItems.delete(item.key);
      } else {
        nextKey = item.key;
      }
    }
  }
  const observedKeys = blocks.length ? new Set(orderState.keys) : undefined;
  const lastObservedHistory = observedKeys
    ? items.findLastIndex((item) => !historicalKeys.has(item.key) && observedKeys.has(item.key))
    : -1;
  const observedOnlyCustody =
    observedKeys &&
    orderState.keys.every(
      (key) =>
        historicalKeys.has(key) ||
        blocks.some((block) => block.items.some((item) => item.key === key)),
    );
  const newInputs = observedKeys
    ? items
        .filter((item, index) => {
          const identity =
            item.kind === "message" ? readSessionMessageIdentity(item.message) : null;
          return (
            identity?.role === "user" &&
            !identity.isImported &&
            !historicalKeys.has(item.key) &&
            !observedKeys.has(item.key) &&
            ((identity.sendId && identity.id === null && identity.sequence === null) ||
              ((identity.id !== null || identity.sequence !== null) &&
                (observedOnlyCustody || (lastObservedHistory >= 0 && index > lastObservedHistory))))
          );
        })
        .map((item) => item.key)
    : [];
  for (const block of blocks) {
    const key = block.items[0]!.key;
    if (historyItems.has(key)) {
      continue;
    }
    block.beforeKey = followingChatInput(
      orderState.keys,
      key,
      block.targetRunId,
      (candidate) => {
        const item = historyItems.get(candidate);
        return item?.kind === "message" ? item.message : undefined;
      },
      newInputs,
    );
  }
  for (const queued of queue) {
    if (!shouldRenderQueuedSendInThread(queued)) {
      continue;
    }
    const message = queuedSendThreadMessage(queued);
    if (!message) {
      continue;
    }
    const block: InputBlock = {
      items: [
        {
          kind: "message",
          key: queued.sendRunId
            ? buildMessageItems([message])[0]!.key
            : `pending-send:${queued.id}`,
          message,
        },
      ],
      runId: queued.sendRunId,
      initial: queued.id === props.initialTurnId,
      local: true,
      bypassesQueue: queued.queueMode === "steer" || queued.queueMode === "interrupt",
    };
    hideSearchMiss(message, block.items[0]!.key);
    if (!activeInputKey && !isQueuedSendInlineState(queued)) {
      activeInputKey = block.items[0]!.key;
    }
    const position = orderedQueue.indexOf(queued);
    const previousPosition = orderState.keys.indexOf(block.items[0]!.key);
    const previousSuccessor =
      previousPosition < 0 || block.initial
        ? undefined
        : orderState.keys
            .slice(previousPosition + 1)
            .find((key) => acceptedKeys.has(key) || historyItems.has(key));
    if (previousSuccessor && historyItems.has(previousSuccessor)) {
      block.beforeKey = previousSuccessor;
    }
    const nextAccepted =
      orderedQueue
        .slice(position + 1)
        .map((candidate) =>
          candidate.sendRunId ? acceptedBlocks.get(candidate.sendRunId) : undefined,
        )
        .find((candidate) => candidate !== undefined) ??
      (previousSuccessor ? acceptedKeys.get(previousSuccessor) : undefined);
    const index = nextAccepted ? blocks.indexOf(nextAccepted) : -1;
    blocks.splice(index < 0 ? blocks.length : index, 0, block);
  }

  let insertionCeiling = items.length;
  for (const block of blocks.toReversed()) {
    let index = block.initial ? 0 : insertionCeiling;
    let hasOwnedOutput = false;
    for (const [at, item] of items.entries()) {
      if (at >= index && (block.initial || !block.bypassesQueue)) {
        break;
      }
      if (block.beforeKey && item.key === block.beforeKey) {
        index = Math.min(index, at);
      }
      if (!block.runId || item.kind !== "message") {
        continue;
      }
      const identity = readSessionMessageIdentity(item.message);
      if (
        block.local &&
        (isLiveTerminalForRun(item.message, block.runId) ||
          (identity?.role === "assistant" &&
            !identity.isImported &&
            identity.runId === block.runId))
      ) {
        hasOwnedOutput = true;
        index = Math.min(index, at);
        break;
      }
      if (
        identity?.role === "user" &&
        !identity.isImported &&
        persistedSteerTargetRunId(item.message) === block.runId
      ) {
        index = Math.min(index, at);
      }
    }
    items.splice(index, 0, ...block.items);
    insertionCeiling =
      block.initial || (block.bypassesQueue && hasOwnedOutput)
        ? insertionCeiling + block.items.length
        : index;
    pendingKeys.add(block.items[0]!.key);
  }
  orderState.keys = [];
  for (const item of items) {
    if (item.kind === "message") {
      if (!hasRenderableNormalizedMessage(item.message)) {
        continue;
      }
      if (isPendingSendMessage(item.message) && !pendingKeys.has(item.key)) {
        const sendId = readSessionMessageIdentity(item.message)?.sendId;
        if (sendId && sendId !== currentRunId) {
          pendingKeys.add(item.key);
          historicalKeys.add(item.key);
        }
      }
    }
    orderState.keys.push(item.key);
  }
  return { pendingKeys, historicalKeys, activeInputKey };
}
