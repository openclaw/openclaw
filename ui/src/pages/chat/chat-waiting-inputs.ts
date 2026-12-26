import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import type { ChatPendingInputsPage } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { ChatQueueDisplayItem, ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { findChatSubmissionMessage } from "../../lib/chat/history-message-identity.ts";
import { isRealUserInput } from "../../lib/chat/message-normalizer.ts";
import { isSteeringPendingInput } from "./chat-pending-input-display.ts";
import {
  buildSentQueueItem,
  buildPendingInputQueueItems,
} from "./chat-pending-input-presentation.ts";
import { shouldRenderQueuedSendInThread } from "./chat-progress.ts";
import { isPendingSendMessage } from "./chat-thread-item-identity.ts";
import { readPendingSendStatus } from "./chat-thread-items.ts";
import { selectChatInputDisplay } from "./history-merge.ts";
import { steerTargetRunId } from "./stream-causal-boundary.ts";

type PendingInput = ChatPendingInputsPage["items"][number];

type ChatInputProjectionSource = {
  messages: readonly unknown[];
  queue: readonly ChatQueueItem[];
  pendingInputs?: readonly PendingInput[];
  runId?: string | null;
  activeRunIds?: readonly string[];
  initialTurnId?: string;
  cancelling?: ReadonlySet<string>;
};

const filteredLists = new WeakMap<readonly unknown[], unknown[]>();

function stableFilter<T>(source: readonly T[], keep: (item: T) => boolean): T[] {
  const next = source.filter(keep);
  if (next.length === source.length) {
    return source as T[];
  }
  const previous = filteredLists.get(source) as T[] | undefined;
  if (previous?.length === next.length && previous.every((item, index) => item === next[index])) {
    return previous;
  }
  filteredLists.set(source, next);
  return next;
}

type UnsavedTail = { runIds: readonly string[]; answered: ReadonlySet<string> };
const unsavedTails = new WeakMap<readonly unknown[], UnsavedTail>();

function readUnsavedTail(messages: readonly unknown[]): UnsavedTail {
  let tail = unsavedTails.get(messages);
  if (!tail) {
    const runIds: string[] = [];
    const answered = new Set<string>();
    let replied = false;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      const identity = readSessionMessageIdentity(message);
      if (!identity || identity.isImported) {
        continue;
      }
      if (identity.role !== "user") {
        replied = true;
        if (identity.runId) {
          answered.add(identity.runId);
        }
        continue;
      }
      if (identity.id !== null || identity.sequence !== null) {
        if (replied) {
          break;
        }
        continue;
      }
      if (
        identity.sendId &&
        !replied &&
        !isPendingSendMessage(message) &&
        !steerTargetRunId(message)
      ) {
        runIds.unshift(identity.sendId);
      }
    }
    tail = { runIds, answered };
    unsavedTails.set(messages, tail);
  }
  return tail;
}

function joinsActiveRun(item: ChatQueueItem): boolean {
  return Boolean(item.waitingForInjection || item.displayTargetRunId || item.queueMode === "steer");
}

export function projectChatInputs(source: ChatInputProjectionSource) {
  const { activeRunIds = [] } = source;
  const currentRunId = source.runId ?? (activeRunIds.length === 1 ? activeRunIds[0] : undefined);
  const { runIds: unsaved, answered } = readUnsavedTail(source.messages);
  const waitsForAnotherRun = (runId: string | null | undefined) =>
    currentRunId
      ? runId !== currentRunId
      : activeRunIds.length > 1 || Boolean(unsaved.length && unsaved[0] !== runId);
  const isSaved = (runId: string | undefined) => {
    const saved = runId && findChatSubmissionMessage(source.messages, runId, true);
    return Boolean(saved && (saved.id !== null || saved.sequence !== null));
  };
  const accepted = source.pendingInputs ?? [];
  const waitingIds = new Set<string>();
  const waitingRunIds = new Set<string>();
  let followUpWaits = false;
  for (const input of accepted.toSorted((left, right) => left.acceptedAt - right.acceptedAt)) {
    if (input.state !== "queued" || !isRealUserInput(input.message) || isSaved(input.runId)) {
      continue;
    }
    if (input.steerNow || input.queued || followUpWaits || waitsForAnotherRun(input.runId)) {
      waitingIds.add(input.id);
      if (input.runId) {
        waitingRunIds.add(input.runId);
      }
      followUpWaits ||= !isSteeringPendingInput(input);
    }
  }
  const isCurrentRun = (runId: string | null | undefined) =>
    Boolean(runId && runId === currentRunId && !waitingRunIds.has(runId));
  const messageWaits = (message: unknown) => {
    const pending = isPendingSendMessage(message);
    if (!pending && !unsaved.length) {
      return false;
    }
    const runId = readSessionMessageIdentity(message)?.sendId;
    if (pending) {
      return (
        readPendingSendStatus(message)?.state === "sending" &&
        !isCurrentRun(runId) &&
        !(runId && answered.has(runId))
      );
    }
    return Boolean(
      runId &&
      unsaved.includes(runId) &&
      !isCurrentRun(runId) &&
      (followUpWaits || waitsForAnotherRun(runId)),
    );
  };
  const queueWaits = (item: ChatQueueItem) => {
    if (item.id === source.initialTurnId) {
      return false;
    }
    if (!shouldRenderQueuedSendInThread(item)) {
      return item.sendState !== "submitting" && item.sendState !== "sending";
    }
    const runId = item.sendRunId ?? item.pendingRunId;
    return (
      !isCurrentRun(runId) &&
      (joinsActiveRun(item) ||
        (item.sendState !== "failed" &&
          item.sendState !== "held" &&
          (followUpWaits || waitsForAnotherRun(runId))))
    );
  };

  const display = selectChatInputDisplay(
    source.messages,
    source.queue,
    [...accepted],
    messageWaits,
  );
  const waitingInputs = accepted.filter((input) => waitingIds.has(input.id));
  const waitingMessages = source.messages.filter(messageWaits);
  const localRowsByRun = new Map(
    waitingMessages.flatMap((message) => {
      const row = buildSentQueueItem(message);
      return row?.pendingRunId ? [[row.pendingRunId, row] as const] : [];
    }),
  );
  const serverRows = buildPendingInputQueueItems(
    [
      ...waitingInputs,
      ...accepted.filter((input) => input.state === "cancelled" && input.endCause === "revoked"),
    ],
    source.cancelling,
  );
  for (const row of serverRows) {
    const local = row.pendingRunId ? localRowsByRun.get(row.pendingRunId) : undefined;
    if (local) {
      row.attachments = local.attachments;
      if (row.settling && local.steering) {
        row.steering = true;
      }
      localRowsByRun.delete(row.pendingRunId!);
    }
  }
  const localRows: ChatQueueDisplayItem[] = [];
  for (const item of display.queue) {
    if (queueWaits(item)) {
      localRows.push(
        joinsActiveRun(item) && item.sendAttempts ? { ...item, steering: true } : item,
      );
    }
  }
  const rows = [...serverRows, ...localRowsByRun.values(), ...localRows];

  return {
    messages: stableFilter(source.messages, (message) => !messageWaits(message)),
    queue: stableFilter(source.queue, (item) => !queueWaits(item)),
    pendingInputs: source.pendingInputs?.filter((input) => !waitingIds.has(input.id)),
    waiting: [...rows.filter((row) => row.steering), ...rows.filter((row) => !row.steering)],
  };
}
