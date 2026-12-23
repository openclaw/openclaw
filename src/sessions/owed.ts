import { randomUUID } from "node:crypto";
import {
  readSessionEntriesFromStoreInWorker,
  readSessionEntryReadOnlyInWorker,
} from "../config/sessions/session-entry-read-runtime.js";
import { SessionPendingInputCustodyError } from "../config/sessions/session-pending-input-custody-error.js";
import type { SessionPendingInputEndCause } from "../config/sessions/session-pending-input-end-cause.types.js";
import { readSessionQueuedInputPage } from "../config/sessions/session-pending-input-history.js";
import { retireLegacyOwedOutput } from "../config/sessions/session-pending-input-legacy-output.js";
import { preparePendingInputStore } from "../config/sessions/session-pending-input-store.js";
import { readOwedKind, type OwedKind } from "../config/sessions/session-pending-input-value.js";
import type { QueuedOperatorRecoverySource } from "../gateway/operator-run-recovery-source.codec.js";
import { getAgentEventLifecycleGeneration } from "../infra/agent-events.js";
import type { ChatRef } from "./chat-ref.js";

type OwedOriginFacts = Readonly<{
  operatorSource?: QueuedOperatorRecoverySource;
  sourceRunId?: string;
}>;

export type Owed = {
  id: string;
  to: ChatRef;
  kind: OwedKind;
  text: string;
  originFacts?: OwedOriginFacts;
  /** Never stored: when this Gateway stops retrying a refused delivery. */
  retryLimit?: { until?: number };
};

async function openOwed(item: Pick<Owed, "id" | "to">) {
  // Finished work must reach storage even when bulk reads fill the queue.
  const { entries } = await readSessionEntriesFromStoreInWorker({
    ...item.to,
    sessionKeys: [item.to.sessionKey],
    projection: "full",
    pointRead: true,
  });
  const entry = entries[0]?.entry;
  if (!entry) {
    return undefined;
  }
  const store = await preparePendingInputStore(
    { ...item.to, sessionId: entry.sessionId },
    () => {},
    undefined,
    true,
  );
  try {
    const identity = {
      sessionKey: store.sessionKey,
      sessionId: entry.sessionId,
      idempotencyKey: item.id,
    };
    const snapshot = await store.read({ ...identity, kind: "stage", trackCompletion: false });
    if (snapshot.kind !== "stage" || !snapshot.current) {
      throw new Error("Owed result lost its chat");
    }
    const row = snapshot.existing;
    const pending = row?.state === "queued" && row.consumed_event_id == null ? row : undefined;
    return { store, identity, snapshot, pending, startedAt: entry.sessionStartedAt ?? 0 };
  } catch (error) {
    await store.release();
    throw error;
  }
}

const owedMessage = (item: Owed) => ({
  role: "user",
  content: item.text,
  timestamp: Date.now(),
  idempotencyKey: item.id,
  provenance: { kind: "internal_system", sourceTool: item.kind },
  kind: item.kind,
  ...(item.originFacts ? { originFacts: item.originFacts } : {}),
});

export async function owe(item: Owed): Promise<void> {
  const opened = await openOwed(item);
  if (!opened) {
    throw new Error("Owed result has no chat to wait in");
  }
  const { store, identity, snapshot } = opened;
  try {
    if (snapshot.existing || snapshot.committed) {
      return;
    }
    const message = owedMessage(item);
    await store.mutate(
      {
        ...identity,
        kind: "stage",
        expected: snapshot,
        trackCompletion: false,
        runId: item.id,
        requestHash: `owed:${item.id}`,
        lifecycleGeneration: getAgentEventLifecycleGeneration(),
        inputId: randomUUID(),
        messageJson: JSON.stringify(message),
      },
      () => {},
    );
  } finally {
    await store.release();
  }
}

export async function fold(first: Owed, others: readonly Owed[]): Promise<void> {
  const opened = await openOwed(first);
  if (!opened?.pending) {
    await opened?.store.release();
    throw new SessionPendingInputCustodyError("Shared exec result is no longer queued");
  }
  const { store, identity, snapshot, pending } = opened;
  try {
    await store.mutate(
      {
        ...identity,
        kind: "stage",
        expected: snapshot,
        trackCompletion: false,
        runId: pending.run_id,
        requestHash: pending.request_hash,
        lifecycleGeneration: pending.lifecycle_generation,
        inputId: pending.input_id,
        messageJson: JSON.stringify(owedMessage(first)),
        absorbedIdempotencyKeys: others.map((other) => other.id),
      },
      () => {},
    );
  } finally {
    await store.release();
  }
}

export async function isOwedRecorded(item: Pick<Owed, "id" | "to">): Promise<boolean> {
  const opened = await openOwed(item);
  await opened?.store.release();
  return Boolean(opened?.snapshot.existing || opened?.snapshot.committed);
}

export async function readPendingOwed(item: Owed): Promise<Owed | undefined> {
  const opened = await openOwed(item);
  await opened?.store.release();
  const message = opened?.pending && JSON.parse(opened.pending.message_json);
  // A reset keeps the session ID, but starts a new conversation that must not get older output.
  if (message?.timestamp < (opened?.startedAt ?? 0)) {
    await withhold(item, "user-stop");
    return undefined;
  }
  return typeof message?.content === "string" ? { ...item, text: message.content } : undefined;
}

export async function retireOwedOutput(
  item: Owed,
  sessionId: string,
  assertCurrent: () => void,
): Promise<void> {
  await retireLegacyOwedOutput(
    { ...item.to, sessionId },
    { idempotencyKey: item.id },
    assertCurrent,
  );
}

export async function withhold(
  item: Owed,
  cause: SessionPendingInputEndCause,
  disposition: "cancelled" | "interrupted" = "cancelled",
): Promise<void> {
  const opened = await openOwed(item);
  if (!opened) {
    return;
  }
  const { store, identity, pending } = opened;
  try {
    if (!pending) {
      return;
    }
    await store.mutate(
      {
        ...identity,
        kind: "finish",
        runId: pending.run_id,
        requestHash: pending.request_hash,
        lifecycleGeneration: pending.lifecycle_generation,
        inputId: pending.input_id,
        disposition,
        endCause: cause,
      },
      () => {},
    );
  } finally {
    await store.release();
  }
}

export async function shouldWake(chat: ChatRef): Promise<boolean> {
  const entry = await readSessionEntryReadOnlyInWorker({ ...chat });
  if (!entry) {
    return false;
  }
  const scope = { ...chat, sessionId: entry.sessionId };
  let before: number | undefined;
  do {
    const page = await readSessionQueuedInputPage(scope, { before });
    if (page.rows.some((row) => readOwedKind(row.message_json) !== undefined)) {
      return true;
    }
    before = page.nextBefore;
  } while (before !== undefined);
  return false;
}
