import { randomUUID } from "node:crypto";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { ExecExitDelivery } from "../auto-reply/reply/session-event-contract.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { SessionPendingInputCustodyError } from "../config/sessions/session-pending-input-custody-error.js";
import type { SessionPendingInputEndCause } from "../config/sessions/session-pending-input-end-cause.types.js";
import { readSessionQueuedInputPage } from "../config/sessions/session-pending-input-history.js";
import { retireLegacyOwedOutput } from "../config/sessions/session-pending-input-legacy-output.js";
import { preparePendingInputStore } from "../config/sessions/session-pending-input-store.js";
import {
  isMissingOwedExecRequester,
  isRetryableSessionPendingInputEndCause,
  readOwedKind,
  restagePendingInputMessageJson,
  type OwedKind,
} from "../config/sessions/session-pending-input-value.js";
import { getAgentEventLifecycleGeneration } from "../infra/agent-events.js";
import { parseDiagnosticTraceparent } from "../infra/diagnostic-trace-context.js";
import { hasSqliteWorkerOutcomeUnknown } from "../infra/sqlite-worker-contract.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { normalizeMediaFacts, type MediaFact } from "../media/media-facts.js";
import { normalizeDeliveryContext } from "../utils/delivery-context.shared.js";
import type { DeliveryContext } from "../utils/delivery-context.types.js";
import type { ChatRef } from "./chat-ref.js";
import { emitSessionLifecycleEvent } from "./session-lifecycle-events.js";

const log = createSubsystemLogger("sessions/owed");

type OwedOriginFacts = Readonly<{
  operatorSource?: unknown;
  sourcePolicy?: unknown;
  sourceRunId?: string;
  sharedRuns?: boolean;
  mcpTask?: true;
  execDelivery?: ExecExitDelivery;
  subagent?: SubagentOrigin;
}>;

/** What a finished subagent's result needs after a restart, when its run row may be gone. */
export type SubagentOrigin = Readonly<{
  runId: string;
  childSessionKey: string;
  label: string;
  status?: string;
  /** Generated files the parent should look at. The chat already has them. */
  media?: readonly MediaFact[];
  deliveryContext?: DeliveryContext;
  private?: true;
  /** The answer may repeat text from the web, so its turn starts with the matching tool limits. */
  turnTainted?: true;
}>;

export function readSubagentOrigin(value: unknown): SubagentOrigin | undefined {
  const saved = asOptionalRecord(value);
  const runId = normalizeOptionalString(saved?.runId);
  const childSessionKey = normalizeOptionalString(saved?.childSessionKey);
  const label = normalizeOptionalString(saved?.label);
  return runId && childSessionKey && label
    ? {
        runId,
        childSessionKey,
        label,
        status: normalizeOptionalString(saved?.status),
        media: Array.isArray(saved?.media) ? normalizeMediaFacts(saved.media) : undefined,
        deliveryContext: normalizeDeliveryContext(saved?.deliveryContext ?? undefined),
        private: saved?.private === true ? true : undefined,
        turnTainted: saved?.turnTainted === true ? true : undefined,
      }
    : undefined;
}

export type Owed = {
  id: string;
  to: ChatRef;
  kind: OwedKind;
  text: string;
  restartTraceparent?: string;
  originFacts?: OwedOriginFacts;
};

/** A finished helper's result. */
export type OwedResult = Owed & { originFacts: { subagent: SubagentOrigin } };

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

/** False if the chat no longer exists, so nobody is left to read the result. */
export async function owe(item: Owed): Promise<boolean> {
  const opened = await openOwed(item);
  if (!opened) {
    log.warn("result dropped: its chat no longer exists", { id: item.id });
    return false;
  }
  const { store, identity, snapshot } = opened;
  try {
    if (snapshot.existing || snapshot.committed) {
      return true;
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
    return true;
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

export async function mayOweAgain(item: OwedTarget): Promise<boolean> {
  const opened = await openOwed(item);
  await opened?.store.release();
  return (
    opened !== undefined &&
    isRetryableSessionPendingInputEndCause(opened.snapshot.existing?.end_cause ?? null)
  );
}

export async function shouldWake(chat: ChatRef, takenByRunId?: string): Promise<boolean> {
  const entry = await readSessionEntryReadOnlyInWorker({ ...chat });
  if (!entry) {
    return false;
  }
  const scope = { ...chat, sessionId: entry.sessionId };
  let before: number | undefined;
  do {
    const page = await readSessionQueuedInputPage(scope, { before });
    if (
      page.rows.some(
        (row) =>
          readOwedKind(row.message_json) !== undefined &&
          (!takenByRunId || row.run_id === takenByRunId),
      )
    ) {
      return true;
    }
    before = page.nextBefore;
  } while (before !== undefined);
  return false;
}
