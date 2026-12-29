import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import type { ChatInputReceipts } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import type { ChatPendingInputView } from "./chat-pending-inputs.types.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { queuedSendThreadMessage } from "./chat-thread-items.ts";
import { hasDirectSessionRun } from "./run-lifecycle.ts";

type PendingInput = ChatPendingInputView["queuedInputs"][number];
type Split = { key: string; rest: unknown[]; held: PendingInput[]; started: Set<string> };
type QueuedTurns = { runIds: Set<string>; splits: WeakMap<readonly unknown[], Split> };

const queuedTurns = new WeakMap<object, QueuedTurns>();
const unconfirmedInputs = new WeakMap<PendingInput, PendingInput>();

function updateQueuedTurns(host: object, update: (runIds: Set<string>) => void): void {
  const runIds = new Set(queuedTurns.get(host)?.runIds);
  update(runIds);
  if (runIds.size) {
    queuedTurns.set(host, { runIds, splits: new WeakMap() });
  } else {
    queuedTurns.delete(host);
  }
}

export function queuesForNextTurn(queueMode: ChatQueueItem["queueMode"]): boolean {
  return queueMode === "followup" || queueMode === "collect";
}

export function rememberQueuedTurn(
  host: ChatHost,
  runId: string,
  queueMode: ChatQueueItem["queueMode"],
): boolean {
  const waits =
    queuesForNextTurn(queueMode) && host.chatRunId !== runId && hasDirectSessionRun(host);
  if (waits) {
    updateQueuedTurns(host, (runIds) => runIds.add(runId));
  }
  return waits;
}

export function forgetQueuedTurn(host: object, runId: string): void {
  if (queuedTurns.get(host)?.runIds.has(runId)) {
    updateQueuedTurns(host, (runIds) => runIds.delete(runId));
  }
}

export function settleQueuedTurns(
  host: object,
  inputs: readonly PendingInput[],
  receipts: ChatInputReceipts = [],
): void {
  for (const input of inputs) {
    if (input.runId && (input.queued || input.state !== "queued")) {
      forgetQueuedTurn(host, input.runId);
    }
  }
  for (const receipt of receipts) {
    if (receipt.state === "consumed" || receipt.cancelled || receipt.queued) {
      forgetQueuedTurn(host, receipt.runId);
    }
  }
}

function unconfirmed(input: PendingInput): PendingInput {
  const cached = unconfirmedInputs.get(input) ?? { ...input, queued: true, unconfirmed: true };
  unconfirmedInputs.set(input, cached);
  return cached;
}

export function holdQueuedTurns(
  owner: { historyState?: object; runActive?: boolean; runId?: string | null },
  display: { queue: ChatQueueItem[]; messages: unknown[]; inputs: PendingInput[] },
): typeof display {
  const turns = owner.historyState && queuedTurns.get(owner.historyState);
  if (!turns || !owner.runActive) {
    return display;
  }
  const waits = (runId: string | null | undefined): runId is string =>
    Boolean(runId) && runId !== owner.runId && turns.runIds.has(runId!);
  const split = <T>(
    list: T[],
    key: string,
    read: (
      entry: T,
      started: Set<string>,
    ) => { runId: string; acceptedAt: number; message: unknown } | false,
  ): Split & { rest: T[] } => {
    let cached = turns.splits.get(list);
    if (cached?.key !== key) {
      const held: PendingInput[] = [];
      const started = new Set<string>();
      const rest = list.filter((entry) => {
        const local = read(entry, started);
        if (local) {
          held.push(unconfirmed({ ...local, id: local.runId, state: "queued" }));
        }
        return !local;
      });
      cached = { key, held, started, rest: held.length ? rest : list };
      turns.splits.set(list, cached);
    }
    return cached as Split & { rest: T[] };
  };
  const messages = split(display.messages, owner.runId ?? "", (message, started) => {
    const identity = readSessionMessageIdentity(message);
    if (!waits(identity?.sendId)) {
      return false;
    }
    const runId = identity!.sendId!;
    if (identity!.id !== null || identity!.sequence !== null) {
      started.add(runId);
      return false;
    }
    return { runId, acceptedAt: (message as { timestamp: number }).timestamp, message };
  });
  const queue = split(display.queue, [owner.runId, ...messages.started].join(" "), (item) => {
    const message =
      item.sendState === "sending" &&
      waits(item.sendRunId) &&
      !messages.started.has(item.sendRunId) &&
      queuedSendThreadMessage(item);
    return Boolean(message) && { runId: item.sendRunId!, acceptedAt: item.createdAt, message };
  });
  const local = new Map([...messages.held, ...queue.held].map((input) => [input.runId, input]));
  const inputs = display.inputs.map((input) => {
    if (!waits(input.runId) || input.state !== "queued") {
      return input;
    }
    local.delete(input.runId);
    return input.steerNow ? input : unconfirmed(input);
  });
  return { messages: messages.rest, queue: queue.rest, inputs: [...inputs, ...local.values()] };
}
