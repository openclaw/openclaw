import { randomUUID } from "node:crypto";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import type { ExecExitDelivery } from "../auto-reply/reply/session-event-contract.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { SessionPendingInputCustodyError } from "../config/sessions/session-pending-input-custody-error.js";
import type { SessionPendingInputEndCause } from "../config/sessions/session-pending-input-end-cause.types.js";
import { readSessionQueuedInputPage } from "../config/sessions/session-pending-input-history.js";
import { retireLegacyOwedOutput } from "../config/sessions/session-pending-input-legacy-output.js";
import { preparePendingInputStore } from "../config/sessions/session-pending-input-store.js";
import {
  isFinalInputCompletion,
  isMissingOwedExecRequester,
  isRetryableSessionPendingInputEndCause,
  readOwedKind,
  restagePendingInputMessageJson,
  type OwedKind,
} from "../config/sessions/session-pending-input-value.js";
import { getAgentEventLifecycleGeneration } from "../infra/agent-events.js";
import { parseDiagnosticTraceparent } from "../infra/diagnostic-trace-context.js";
import { hasSqliteWorkerOutcomeUnknown } from "../infra/sqlite-worker-contract.js";
import type { ChatRef } from "./chat-ref.js";
import { emitSessionLifecycleEvent } from "./session-lifecycle-events.js";

type OwedOriginFacts = Readonly<{
  operatorSource?: unknown;
  sourcePolicy?: unknown;
  sourceRunId?: string;
  sharedRuns?: boolean;
  mcpTask?: true;
  mcpTaskImages?: string;
  execDelivery?: ExecExitDelivery;
}>;

export type Owed = {
  id: string;
  to: ChatRef;
  kind: OwedKind;
  text: string;
  restartTraceparent?: string;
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

function execWakeOrigin(restartTraceparent: string | undefined) {
  return restartTraceparent ? JSON.stringify({ kind: "exec-wake", restartTraceparent }) : undefined;
}

function readExecWakeTraceparent(json: string | null) {
  const origin = json && safeParseJsonRecord(json);
  if (!origin || origin.kind !== "exec-wake" || typeof origin.restartTraceparent !== "string") {
    return undefined;
  }
  return parseDiagnosticTraceparent(origin.restartTraceparent)
    ? origin.restartTraceparent
    : undefined;
}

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
        originSourceJson: isMissingOwedExecRequester(item.originFacts?.operatorSource)
          ? undefined
          : execWakeOrigin(item.restartTraceparent),
      },
      () => {},
    );
  } finally {
    await store.release();
  }
}

export async function fold(first: Owed, others: readonly Owed[]): Promise<void> {
  const messageJson = JSON.stringify(owedMessage(first));
  const opened = await openOwed(first);
  if (!opened?.pending) {
    await opened?.store.release();
    throw new SessionPendingInputCustodyError("Shared exec result is no longer queued");
  }
  const { store, identity, snapshot, pending } = opened;
  try {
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
          messageJson,
          originSourceJson: execWakeOrigin(first.restartTraceparent),
          absorbedIdempotencyKeys: others.map((other) => other.id),
        },
        () => {},
      );
    } finally {
      await store.release();
    }
  } catch (error) {
    if (!hasSqliteWorkerOutcomeUnknown(error)) {
      throw error;
    }
    const { rows } = await readSessionQueuedInputPage(
      { ...first.to, sessionId: identity.sessionId },
      { id: pending.input_id },
    );
    const saved = rows[0];
    if (
      !saved ||
      saved.idempotency_key !== identity.idempotencyKey ||
      saved.run_id !== pending.run_id ||
      saved.request_hash !== pending.request_hash ||
      saved.lifecycle_generation !== pending.lifecycle_generation ||
      saved.message_json === pending.message_json ||
      saved.message_json !== restagePendingInputMessageJson(pending.message_json, messageJson)
    ) {
      throw error;
    }
  }
}

export async function readPendingOwed(item: Owed): Promise<Owed | undefined> {
  const opened = await openOwed(item);
  await opened?.store.release();
  const row = opened?.pending;
  if (!row) {
    return undefined;
  }
  const content = JSON.parse(row.message_json).content;
  return typeof content === "string"
    ? {
        ...item,
        text: content,
        restartTraceparent: readExecWakeTraceparent(row.origin_source_json),
      }
    : undefined;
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

export async function mayOweAgain(item: OwedTarget): Promise<boolean> {
  const opened = await openOwed(item);
  await opened?.store.release();
  return (
    opened !== undefined &&
    isRetryableSessionPendingInputEndCause(opened.snapshot.existing?.end_cause ?? null)
  );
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
