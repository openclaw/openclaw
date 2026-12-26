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
import { isNonSteerableTextSlashCommand } from "./chat-queue.ts";
import type { ChatThreadDisplayProps } from "./chat-thread-display.ts";
import {
  buildMessageItems,
  hasRenderableNormalizedMessage,
  insertChatItemsByTimestamp,
  isPendingSendMessage,
  queuedSendThreadMessage,
  readPendingSendStatus,
} from "./chat-thread-items.ts";
import { createRunTurnLookup } from "./chat-thread-run-identity.ts";
import { chatInputSuccessors, selectChatInputDisplay } from "./history-merge.ts";
import { steerTargetRunId } from "./stream-causal-boundary.ts";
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

export type ChatInputOrderState = {
  keys: string[];
  targets?: Map<string, string | null>;
  unresolved?: Map<string, string | null>;
};

export type ChatInputPlacementProps = PendingInputDisplayOptions &
  Pick<ChatThreadDisplayProps, "runId" | "soleActiveRunId"> & {
    runActive?: boolean;
    runFinishing?: boolean;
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
  const { queue, pendingInputs, hasHistory } = selectChatInputDisplay(
    history,
    orderedQueue,
    props.pendingInputs ?? [],
    (message, input) =>
      readPendingSendStatus(message)?.state === "sending" &&
      Boolean(input.steerNow || pendingInputSetupStatus(input, props)),
  );
  const historicalKeys = new Set<string>();
  const pendingKeys = new Set<string>();
  const unstartedRunIds = new Set<string>();
  const blocks: InputBlock[] = [];
  const unresolved = orderState.unresolved;
  orderState.unresolved = undefined;
  const previousTargets = orderState.targets;
  orderState.targets = undefined;
  const rememberTarget = (key: string, sendId?: string | null) => {
    const target = previousTargets?.get(key) ?? currentRunId;
    if (!target || sendId === target) {
      return undefined;
    }
    (orderState.targets ??= new Map()).set(key, target);
    return target;
  };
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
        targetRunId: input.steerNow ? rememberTarget(first.key, input.runId) : undefined,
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

  const acceptedBlocks = new Map(
    blocks.flatMap((block) => (block.runId ? [[block.runId, block] as const] : [])),
  );
  const acceptedKeys = new Map(blocks.map((block) => [block.items[0]!.key, block]));
  const historyItems = new Map<string, ChatItem>();
  let lookupTurn: ReturnType<typeof createRunTurnLookup> | undefined;
  const nextTurn = (runId: string) => {
    lookupTurn ??= createRunTurnLookup(
      items.filter(
        (item) =>
          !pendingKeys.has(item.key) &&
          (item.kind !== "message" ||
            !isPendingSendMessage(item.message) ||
            readSessionMessageIdentity(item.message)?.sendId === currentRunId),
      ),
    );
    return lookupTurn(runId)?.beforeKey;
  };
  for (const [index, item] of items.entries()) {
    if (
      (currentRunId || previousTargets) &&
      item.kind === "message" &&
      isPendingSendMessage(item.message) &&
      !steerTargetRunId(item.message) &&
      (previousTargets?.has(item.key) || readPendingSendStatus(item.message)?.state === "sending")
    ) {
      const target = rememberTarget(item.key, readSessionMessageIdentity(item.message)?.sendId);
      const before = target && nextTurn(target);
      const anchor = before && historyItems.get(before);
      if (anchor) {
        const turnEnd = items.indexOf(anchor);
        items.splice(index, 1);
        items.splice(turnEnd, 0, item);
      }
    }
    if (
      currentRunId &&
      previousTargets?.get(item.key) === currentRunId &&
      item.kind === "message" &&
      !steerTargetRunId(item.message) &&
      readSessionMessageIdentity(item.message)?.role === "user"
    ) {
      (orderState.targets ??= new Map()).set(item.key, currentRunId);
    }
    historyItems.set(item.key, item);
  }
  let followingChatInput: ReturnType<typeof chatInputSuccessors> | undefined;
  for (const block of blocks) {
    const key = block.items[0]!.key;
    const existing = historyItems.get(key);
    if (existing?.kind === "message" && isPendingSendMessage(existing.message)) {
      continue;
    }
    if (block.targetRunId ? !previousTargets?.has(key) : !orderState.keys.includes(key)) {
      continue;
    }
    followingChatInput ??= chatInputSuccessors(
      orderState.keys,
      historyItems,
      (item) =>
        item.kind === "message" && !historicalKeys.has(item.key)
          ? readSessionMessageIdentity(item.message)
          : null,
      (candidate) => historicalKeys.has(candidate) || acceptedKeys.has(candidate),
    );
    block.beforeKey = followingChatInput(key, block.targetRunId);
  }
  const activeRunId = props.runId ?? props.soleActiveRunId;
  for (const queued of queue) {
    if (!shouldRenderQueuedSendInThread(queued)) {
      continue;
    }
    const nonSteerableCommand = isNonSteerableTextSlashCommand(queued);
    const renderedQueued = nonSteerableCommand
      ? {
          ...queued,
          queueMode: undefined,
          displayTargetRunId: null,
          waitingForInjection: undefined,
        }
      : queued;
    const message = queuedSendThreadMessage(renderedQueued);
    if (!message) {
      continue;
    }
    const key = renderedQueued.sendRunId
      ? buildMessageItems([message])[0]!.key
      : `pending-send:${renderedQueued.id}`;
    let target = renderedQueued.displayTargetRunId;
    if (!target && renderedQueued.waitingForInjection) {
      target = previousTargets?.get(key);
      if (!target && queued.sendState === "sending" && queued.sendAttempts === 1) {
        let original = unresolved?.get(key);
        if (original === undefined) {
          const prompt = items.findLast(
            (item) =>
              item.kind === "message" && readSessionMessageIdentity(item.message)?.role === "user",
          );
          original =
            prompt?.kind === "message"
              ? (steerTargetRunId(prompt.message) ??
                previousTargets?.get(prompt.key) ??
                readSessionMessageIdentity(prompt.message)?.runId ??
                null)
              : null;
        }
        if (
          original &&
          props.runActive &&
          !props.runFinishing &&
          activeRunId === original &&
          activeRunId !== queued.sendRunId
        ) {
          target = original;
        } else {
          (orderState.unresolved ??= new Map()).set(key, original);
        }
      }
    } else if (target === undefined) {
      const canSteer =
        !queued.sendAttempts &&
        !nonSteerableCommand &&
        (queued.queueMode === "steer" ||
          (!queued.queueMode && !queued.intent && !queued.offlineTarget));
      if (canSteer && props.runActive && !props.runFinishing && !activeRunId) {
        message["__openclaw"].awaitingInjection = true;
      }
      target = previousTargets?.has(key)
        ? previousTargets.get(key)
        : canSteer && activeRunId !== queued.sendRunId
          ? activeRunId
          : undefined;
    }
    (orderState.targets ??= new Map()).set(key, target ?? null);
    if (target) {
      message["__openclaw"].steerTargetRunId = target;
    }
    const block: InputBlock = {
      items: [{ kind: "message", key, message }],
      runId: queued.sendRunId,
      targetRunId: target ?? undefined,
      initial: queued.id === props.initialTurnId,
      local: true,
      bypassesQueue:
        Boolean(target) ||
        (!nonSteerableCommand && queued.queueMode === "steer") ||
        queued.queueMode === "interrupt",
    };
    hideSearchMiss(message, key);
    if (!activeInputKey && !isQueuedSendInlineState(queued)) {
      activeInputKey = key;
    }
    const position = orderedQueue.indexOf(queued);
    const previousPosition = orderState.keys.indexOf(key);
    const previousSuccessor =
      previousPosition < 0 || block.initial
        ? undefined
        : orderState.keys
            .slice(previousPosition + 1)
            .find((candidate) => acceptedKeys.has(candidate) || historyItems.has(candidate));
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
    const key = block.items[0]!.key;
    const existing = historyItems.get(key);
    if (!block.local && existing?.kind === "message" && isPendingSendMessage(existing.message)) {
      const index = items.indexOf(existing);
      items.splice(index, 1, ...block.items);
      insertionCeiling = Math.min(insertionCeiling, index);
      pendingKeys.add(key);
      continue;
    }
    const turnEnd = block.targetRunId ? nextTurn(block.targetRunId) : undefined;
    let index = block.initial ? 0 : insertionCeiling;
    let hasOwnedOutput = false;
    for (const [at, item] of items.entries()) {
      if (at >= index && (block.initial || !block.bypassesQueue)) {
        break;
      }
      if (item.key === block.beforeKey || item.key === turnEnd) {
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
        steerTargetRunId(item.message) === block.runId
      ) {
        index = Math.min(index, at);
      }
    }
    items.splice(index, 0, ...block.items);
    insertionCeiling =
      block.initial || (block.bypassesQueue && hasOwnedOutput)
        ? insertionCeiling + block.items.length
        : index;
    pendingKeys.add(key);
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
  const steersCurrentRun = (item: ChatItem) =>
    currentRunId !== null &&
    item.kind === "message" &&
    (orderState.targets?.get(item.key) === currentRunId ||
      previousTargets?.get(item.key) === currentRunId ||
      steerTargetRunId(item.message) === currentRunId);
  return { pendingKeys, historicalKeys, activeInputKey, steersCurrentRun };
}
