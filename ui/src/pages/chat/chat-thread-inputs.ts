import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import type { ChatPendingInputsPage } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { compareChatQueueOrder } from "../../lib/chat/chat-queue-order.ts";
import type { ChatItem, ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { isRealUserInput } from "../../lib/chat/message-normalizer.ts";
import {
  pendingInputSetupStatus,
  type PendingInputDisplayOptions,
} from "./chat-pending-input-display.ts";
import { buildPendingInputItems } from "./chat-pending-input-presentation.ts";
import { isQueuedSendInlineState, shouldRenderQueuedSendInThread } from "./chat-progress.ts";
import {
  buildMessageItems,
  insertChatItemsByTimestamp,
  isPendingSendMessage,
  queuedSendThreadMessage,
  rawMessageTimestamp,
  readPendingSendStatus,
} from "./chat-thread-items.ts";
import { selectChatInputDisplay } from "./history-merge.ts";
import { steerTargetRunId } from "./stream-causal-boundary.ts";
import { isLiveTerminalForRun } from "./terminal-message-identity.ts";

type InputBlock = {
  items: ChatItem[];
  runId?: string;
  initial?: boolean;
  handoffAt?: number;
};

export type ChatInputPlacementProps = PendingInputDisplayOptions & {
  runActive?: boolean;
  queue?: ChatQueueItem[];
  initialTurnId?: string;
  pendingInputs?: ChatPendingInputsPage["items"];
};

export function placeChatInputs(
  items: ChatItem[],
  history: readonly unknown[],
  props: ChatInputPlacementProps,
  currentRunId: string | null,
  hideSearchMiss: (message: unknown, key: string) => void,
) {
  const orderedQueue = (props.queue ?? []).toSorted(compareChatQueueOrder);
  const { queue, pendingInputs, hasHistory } = selectChatInputDisplay(
    history,
    orderedQueue,
    props.pendingInputs ?? [],
    (message, input) =>
      readPendingSendStatus(message)?.state === "sending" &&
      Boolean(pendingInputSetupStatus(input, props)),
  );
  const historicalKeys = new Set<string>();
  const pendingKeys = new Set<string>();
  const unstartedRunIds = new Set<string>();
  const blocks: InputBlock[] = [];
  let activeInputKey: string | undefined;
  let interruptInputKey: string | undefined;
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
        handoffAt: isRealUserInput(input.message) ? undefined : input.acceptedAt,
      });
      if (currentRunId ? input.runId === currentRunId : !hasHistory && !activeInputKey) {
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
  if (unstartedRunIds.size > 0) {
    for (let index = items.length - 1; index >= 0; index--) {
      const item = items[index]!;
      if (item.kind === "notice" && item.runError && unstartedRunIds.has(item.runError.runId)) {
        items.splice(index, 1);
      }
    }
  }

  const acceptedRunIds = new Set(blocks.map((block) => block.runId));
  for (const queued of queue) {
    const message = shouldRenderQueuedSendInThread(queued) && queuedSendThreadMessage(queued);
    if (!message) {
      continue;
    }
    const key = queued.sendRunId
      ? buildMessageItems([message])[0]!.key
      : `pending-send:${queued.id}`;
    hideSearchMiss(message, key);
    if (
      currentRunId &&
      currentRunId !== (queued.sendRunId ?? queued.pendingRunId) &&
      queued.queueMode === "interrupt" &&
      (queued.sendState === "submitting" || queued.sendState === "sending")
    ) {
      interruptInputKey ??= key;
    } else if (!activeInputKey && !isQueuedSendInlineState(queued)) {
      activeInputKey = key;
    }
    const nextAccepted = orderedQueue
      .slice(orderedQueue.indexOf(queued) + 1)
      .find((candidate) => candidate.sendRunId && acceptedRunIds.has(candidate.sendRunId));
    const index = nextAccepted
      ? blocks.findIndex((block) => block.runId === nextAccepted.sendRunId)
      : blocks.length;
    blocks.splice(index, 0, {
      items: [{ kind: "message", key, message }],
      runId: queued.sendRunId,
      initial: queued.id === props.initialTurnId,
    });
  }

  let end = items.length;
  for (const { items: input, runId, initial, handoffAt } of blocks.toReversed()) {
    const key = input[0]!.key;
    pendingKeys.add(key);
    const shown = items.findIndex((item) => item.key === key);
    if (shown >= 0) {
      items.splice(shown, 1, ...input);
      end = Math.min(end, shown);
      continue;
    }
    const output = initial
      ? 0
      : items.findIndex(
          (item) =>
            (runId && startsAfterInput(item, runId)) ||
            (handoffAt !== undefined && startsLaterTurn(item, handoffAt)),
        );
    if (output >= 0) {
      end = Math.min(end, output);
    }
    items.splice(end, 0, ...input);
  }
  for (const item of items) {
    if (item.kind === "message" && isPendingSendMessage(item.message)) {
      const sendId = readSessionMessageIdentity(item.message)?.sendId;
      if (sendId && sendId !== currentRunId && !pendingKeys.has(item.key)) {
        pendingKeys.add(item.key);
        historicalKeys.add(item.key);
      }
    }
  }
  return { pendingKeys, historicalKeys, activeInputKey, interruptInputKey };
}

function startsLaterTurn(item: ChatItem, time: number): boolean {
  return (
    item.kind === "message" &&
    readSessionMessageIdentity(item.message)?.role === "user" &&
    (rawMessageTimestamp(item.message) ?? 0) > time
  );
}

function startsAfterInput(item: ChatItem, runId: string): boolean {
  if (item.kind !== "message") {
    return false;
  }
  const identity = readSessionMessageIdentity(item.message);
  return (
    isLiveTerminalForRun(item.message, runId) ||
    (identity !== null &&
      !identity.isImported &&
      (identity.role === "assistant"
        ? identity.runId === runId
        : identity.role === "user" && steerTargetRunId(item.message) === runId))
  );
}
