import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { ChatPendingInputsPage } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { isFollowUpQueueMode } from "../../lib/chat/chat-queue-order.ts";
import type { ChatQueueDisplayItem, ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { isRealUserInput } from "../../lib/chat/message-normalizer.ts";
import { isPendingSendMessage } from "./chat-thread-item-identity.ts";
import { queuedSendThreadMessage, readPendingSendStatus } from "./chat-thread-items.ts";

type PendingInput = ChatPendingInputsPage["items"][number];
export type UnreadSteer = PendingInput &
  Pick<ChatQueueDisplayItem, "waitingFor" | "steering" | "sendNow" | "unconfirmed">;
export type PendingSteeringInput = {
  id: string;
  runId?: string;
  message: unknown;
  sendNow?: true;
  unconfirmed?: true;
};

export function isActiveLocalSteeringItem(item: ChatQueueItem): boolean {
  return (
    item.waitingForInjection === true &&
    !isFollowUpQueueMode(item.queueMode) &&
    !item.sendError &&
    !item.paused &&
    item.sendState !== "failed" &&
    item.sendState !== "held" &&
    item.sendState !== "waiting-reconnect"
  );
}

const nonEmptyString = (value: unknown) => (typeof value === "string" && value ? value : undefined);

const hasLocalImageContent = (message: unknown): boolean => {
  const content = asNullableRecord(message)?.content;
  return Array.isArray(content) && content.some((part) => asNullableRecord(part)?.type === "image");
};

export function buildPendingSteeringInput(
  steer: UnreadSteer,
  optimistic?: unknown,
  targetRunId?: string | null,
): PendingSteeringInput | null {
  const base = asNullableRecord(steer.message);
  if (!base) {
    return null;
  }
  const optimisticRecord = asNullableRecord(optimistic);
  const baseMeta = asNullableRecord(base["__openclaw"]) ?? {};
  const optimisticMeta = asNullableRecord(optimisticRecord?.["__openclaw"]);
  const idempotencyKey =
    nonEmptyString(baseMeta.idempotencyKey) ??
    nonEmptyString(optimisticMeta?.idempotencyKey) ??
    (steer.runId ? `${steer.runId}:user` : undefined);
  const resolvedTargetRunId =
    nonEmptyString(baseMeta.steerTargetRunId) ??
    nonEmptyString(optimisticMeta?.steerTargetRunId) ??
    targetRunId ??
    undefined;
  const useOptimisticContent =
    optimisticRecord && !hasLocalImageContent(base) && hasLocalImageContent(optimisticRecord);
  return {
    id: steer.id,
    ...(steer.runId ? { runId: steer.runId } : {}),
    ...(steer.sendNow ? { sendNow: true as const } : {}),
    ...(steer.unconfirmed ? { unconfirmed: true as const } : {}),
    message: {
      ...base,
      ...(useOptimisticContent ? { content: optimisticRecord.content } : {}),
      __openclaw: {
        ...optimisticMeta,
        ...baseMeta,
        kind: "pending-send",
        state: "steering",
        id: steer.runId ?? steer.id,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        ...(resolvedTargetRunId ? { steerTargetRunId: resolvedTargetRunId } : {}),
        ...(steer.runId ? { steeringRunId: steer.runId } : {}),
        sendNow: steer.sendNow ? true : undefined,
      },
    },
  };
}

export function buildLocalSteeringInput(
  item: ChatQueueItem,
  targetRunId?: string | null,
): PendingSteeringInput | null {
  const message = queuedSendThreadMessage(item, "steering");
  if (!message) {
    return null;
  }
  const runId = item.sendRunId ?? item.pendingRunId;
  const resolvedMessage = targetRunId
    ? {
        ...message,
        __openclaw: {
          ...message["__openclaw"],
          steerTargetRunId: targetRunId,
        },
      }
    : message;
  return {
    id: item.id,
    ...(runId ? { runId } : {}),
    unconfirmed: true,
    message: resolvedMessage,
  };
}

type ActiveRun = { runId?: string | null };
type Split = { opener: string | null | undefined; read: unknown[]; unread: Map<string, unknown> };

const splits = new WeakMap<readonly unknown[], Split>();

export function splitUnreadSteers(messages: unknown[], run: ActiveRun): Split {
  let split = splits.get(messages);
  if (!split || split.opener !== run.runId) {
    const unread = new Map<string, unknown>();
    const read = messages.filter((message) => {
      const state = readPendingSendStatus(message)?.state;
      const waits =
        state === "sending" || (!state && Boolean(run.runId) && isPendingSendMessage(message));
      const runId = waits && readSessionMessageIdentity(message)?.sendId;
      if (!runId || runId === run.runId) {
        return true;
      }
      unread.set(runId, message);
      return false;
    });
    split = { opener: run.runId, read: unread.size ? read : messages, unread };
    splits.set(messages, split);
  }
  return split;
}

export function localQueueRows(
  queue: readonly ChatQueueItem[],
  unread: ReadonlyMap<string, unknown>,
): ChatQueueItem[] {
  const rows = queue.filter((item) => !item.sendRunId || !unread.has(item.sendRunId));
  return [
    ...rows.filter((item) => item.waitingForInjection),
    ...rows.filter((item) => !item.waitingForInjection),
  ];
}

const isFollowUpMessage = (message: unknown) =>
  asNullableRecord(asNullableRecord(message)?.["__openclaw"])?.followUp === true;

export function collectUnreadSteers(
  unread: ReadonlyMap<string, unknown>,
  inputs: readonly PendingInput[],
  activeRunId: string | null | undefined,
): UnreadSteer[] {
  const waiting = inputs.filter(
    (input) =>
      input.state === "queued" &&
      input.runId &&
      (input.steerNow || !input.queued) &&
      isRealUserInput(input.message),
  );
  const opener = activeRunId ?? waiting.find((input) => !input.steerNow)?.runId;
  const steers: UnreadSteer[] = waiting
    .filter((input) => input.runId !== opener || unread.has(input.runId ?? ""))
    .map((input) =>
      isFollowUpMessage(unread.get(input.runId ?? ""))
        ? Object.assign({}, input, { queued: true as const })
        : input,
    );
  const accepted = new Set(inputs.map((input) => input.runId));
  let latestAcceptedAt = Math.max(0, ...inputs.map((input) => input.acceptedAt));
  for (const [runId, message] of unread) {
    if (!accepted.has(runId)) {
      const record = asNullableRecord(message);
      if (typeof record?.timestamp === "number") {
        latestAcceptedAt = Math.max(latestAcceptedAt, record.timestamp);
      }
      steers.push({
        id: runId,
        runId,
        acceptedAt: latestAcceptedAt,
        state: "queued",
        unconfirmed: true,
        message,
        ...(isFollowUpMessage(message) ? { queued: true as const } : {}),
      });
    }
  }
  const sendable = steers
    .filter((input) => input.steerNow?.status === "available")
    .toSorted((left, right) => left.acceptedAt - right.acceptedAt)
    .at(-1);
  return steers.map((input) =>
    Object.assign(
      {},
      input,
      input.steerOutcome && !input.queued
        ? { queued: true as const, unconfirmed: true as const }
        : input.steerOutcome || (input.queued && !input.steerNow)
          ? undefined
          : { steering: true as const },
      input === sendable ? { sendNow: true as const } : undefined,
    ),
  );
}
