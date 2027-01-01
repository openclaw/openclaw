import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { ChatPendingInputsPage } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { ChatQueueDisplayItem, ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { isRealUserInput } from "../../lib/chat/message-normalizer.ts";
import { hasServerTextSlashCommandMarker } from "./chat-steering.ts";
import { isPendingSendMessage } from "./chat-thread-item-identity.ts";
import { readPendingSendStatus } from "./chat-thread-items.ts";

type PendingInput = ChatPendingInputsPage["items"][number];
export type UnreadSteer = PendingInput &
  Pick<ChatQueueDisplayItem, "waitingFor" | "steering" | "sendNow" | "unconfirmed">;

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
      !hasServerTextSlashCommandMarker(input.message) &&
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
