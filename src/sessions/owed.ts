import { randomUUID } from "node:crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { SessionPendingInputCustodyError } from "../config/sessions/session-pending-input-custody-error.js";
import type { SessionPendingInputEndCause } from "../config/sessions/session-pending-input-end-cause.types.js";
import { readSessionQueuedInputPage } from "../config/sessions/session-pending-input-history.js";
import { retireLegacyOwedOutput } from "../config/sessions/session-pending-input-legacy-output.js";
import { preparePendingInputStore } from "../config/sessions/session-pending-input-store.js";
import {
  isFinalInputCompletion,
  readOwedKind,
  type OwedKind,
} from "../config/sessions/session-pending-input-value.js";
import type { SessionPendingInputRow } from "../config/sessions/session-pending-input.types.js";
import type { QueuedOperatorRecoverySource } from "../gateway/operator-run-recovery-source.codec.js";
import { getAgentEventLifecycleGeneration } from "../infra/agent-events.js";
import type { ChatRef } from "./chat-ref.js";
import { emitSessionLifecycleEvent } from "./session-lifecycle-events.js";

type OwedOriginFacts = Readonly<{
  operatorSource?: QueuedOperatorRecoverySource;
  sourceRunId?: string;
  mcpTask?: true;
}>;

export type Owed = {
  id: string;
  to: ChatRef;
  kind: OwedKind;
  text: string;
  originFacts?: OwedOriginFacts;
};

type OwedTarget = Pick<Owed, "id" | "to">;

async function openOwed(item: OwedTarget, trackCompletion = false) {
  const entry = await readSessionEntryReadOnlyInWorker({ ...item.to });
  if (!entry) {
    return undefined;
  }
  const store = await preparePendingInputStore(
    { ...item.to, sessionId: entry.sessionId },
    () => {},
  );
  try {
    const identity = {
      sessionKey: store.sessionKey,
      sessionId: entry.sessionId,
      idempotencyKey: item.id,
    };
    const snapshot = await store.read({ ...identity, kind: "stage", trackCompletion });
    if (snapshot.kind !== "stage" || !snapshot.current) {
      throw new Error("Owed result lost its chat");
    }
    const row = snapshot.existing;
    const pending = row?.state === "queued" && row.consumed_event_id == null ? row : undefined;
    return { store, identity, snapshot, pending };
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

export async function readPendingOwed(
  item: Owed,
  staged?: (row: SessionPendingInputRow) => void,
): Promise<Owed | undefined> {
  const opened = await openOwed(item);
  await opened?.store.release();
  if (!opened?.pending) {
    return undefined;
  }
  staged?.(opened.pending);
  const message = asOptionalRecord(JSON.parse(opened.pending.message_json));
  if (message?.execWritePrepared === true || Array.isArray(message?.content)) {
    return item;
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

type OpenOwed = NonNullable<Awaited<ReturnType<typeof openOwed>>>;

async function closeQueued(
  { store, identity, pending }: OpenOwed,
  cause: SessionPendingInputEndCause,
  disposition: "cancelled" | "interrupted",
): Promise<void> {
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
  try {
    await closeQueued(opened, cause, disposition);
  } finally {
    await opened.store.release();
  }
  if (opened.pending) {
    const { agentId, sessionKey } = item.to;
    emitSessionLifecycleEvent({ agentId, sessionKey, reason: "agent.input.settled" });
  }
}

async function withUnusedInput(
  item: OwedTarget,
  run?: (opened: OpenOwed) => Promise<void>,
): Promise<boolean> {
  const opened = await openOwed(item, true);
  if (!opened) {
    return false;
  }
  const { existing, previous, committed } = opened.snapshot;
  try {
    if (
      committed ||
      existing?.consumed_event_id != null ||
      existing?.end_cause === "user-stop" ||
      (previous && isFinalInputCompletion(previous.outcome))
    ) {
      return false;
    }
    await run?.(opened);
    return true;
  } finally {
    await opened.store.release();
  }
}

export const isUnusedInput = (item: OwedTarget) => withUnusedInput(item);

export const retireUnusedInput = (item: OwedTarget) =>
  withUnusedInput(item, (opened) => closeQueued(opened, "restart-unrecoverable", "cancelled"));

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
