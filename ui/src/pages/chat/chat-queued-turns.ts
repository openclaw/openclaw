import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import type {
  ChatInputReceipts,
  ChatPendingInputsPage,
} from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { queuedSendThreadMessage } from "./chat-thread-items.ts";
import { hasDirectSessionRun } from "./run-lifecycle.ts";

type PendingInput = ChatPendingInputsPage["items"][number];

const queuedTurns = new WeakMap<object, Set<string>>();

export function queuesForNextTurn(queueMode: ChatQueueItem["queueMode"]): boolean {
  return queueMode === "followup" || queueMode === "collect";
}

export function rememberQueuedTurn(
  host: ChatHost,
  runId: string,
  queueMode: ChatQueueItem["queueMode"],
): void {
  if (queuesForNextTurn(queueMode) && host.chatRunId !== runId && hasDirectSessionRun(host)) {
    const runIds = queuedTurns.get(host) ?? new Set();
    queuedTurns.set(host, runIds.add(runId));
  }
}

export function settleQueuedTurns(
  host: object,
  inputs: readonly PendingInput[],
  receipts: ChatInputReceipts = [],
): void {
  const runIds = queuedTurns.get(host);
  for (const input of inputs) {
    if (input.runId && (input.queued || input.state !== "queued")) {
      runIds?.delete(input.runId);
    }
  }
  for (const receipt of receipts) {
    if (receipt.state === "consumed" || receipt.cancelled || receipt.queued) {
      runIds?.delete(receipt.runId);
    }
  }
}

export function holdQueuedTurns<T extends { queue: ChatQueueItem[]; messages: unknown[] }>(
  owner: { historyState?: object; runActive?: boolean; runId?: string | null },
  display: T & { inputs: PendingInput[] },
): T & { inputs: PendingInput[] } {
  const runIds = owner.historyState && queuedTurns.get(owner.historyState);
  if (!runIds?.size || !owner.runActive) {
    return display;
  }
  const waits = (runId: string | null | undefined): runId is string =>
    Boolean(runId) && runId !== owner.runId && runIds.has(runId!);
  const waiting = new Map<string, PendingInput>();
  const hold = (runId: string, acceptedAt: number, message: unknown) =>
    waiting.set(runId, { id: runId, runId, acceptedAt, state: "queued", queued: true, message });
  const messages = display.messages.filter((message) => {
    const identity = readSessionMessageIdentity(message);
    if (identity?.id !== null || identity.sequence !== null || !waits(identity.sendId)) {
      return true;
    }
    hold(identity.sendId, (message as { timestamp: number }).timestamp, message);
    return false;
  });
  const queue = display.queue.filter((item) => {
    const message =
      item.sendState === "sending" && waits(item.sendRunId) && queuedSendThreadMessage(item);
    if (message) {
      hold(item.sendRunId!, item.createdAt, message);
    }
    return !message;
  });
  const inputs = display.inputs.map((input) => {
    if (!waits(input.runId) || input.state !== "queued") {
      return input;
    }
    waiting.delete(input.runId);
    return input.steerNow ? input : { ...input, queued: true as const };
  });
  return { ...display, messages, queue, inputs: [...inputs, ...waiting.values()] };
}
