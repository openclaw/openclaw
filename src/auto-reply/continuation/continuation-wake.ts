import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import {
  resolveAgentIdFromSessionKey,
  resolveSessionStorePathCore,
} from "../../config/sessions.js";
// Continuation (karmaterminal): wakes a session for its pending continuation returns through
// upstream's session-event handoff. Upstream retired heartbeat turns (#180192, #180563); this is
// the continuation wake that replaced `requestHeartbeatNow`, never a resurrected heartbeat runner.
//
// A return is a MANAGED system event: its durable session-delivery row (the event's ack id) owns
// delivery and the in-memory event is only the fast path. A wake names the rows it was raised for.
// Requests for one session and delivery class coalesce into ONE ordinary event turn that carries
// every named occurrence with its own identity (turns coalesce, payloads never merge). The rows
// are acknowledged only once that turn is adopted. A refused or never-adopted turn leaves its
// occurrences queued as passive events and their rows pending, so the next ordinary turn, the
// delivery scheduler or a restart replay still owns them.
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { withCurrentSessionRecipientAuthority } from "../../config/sessions/session-recipient-authority-current.js";
import { emitContinuationQueueDrainSpan } from "../../infra/continuation-tracer.js";
import { ackSessionDelivery } from "../../infra/session-delivery-queue-storage.js";
import {
  claimSystemEventDeliveryAdoption,
  releaseSystemEventDeliveryAdoption,
} from "../../infra/system-event-delivery-claims.js";
import { resolveSystemEventQueueKey } from "../../infra/system-event-ownership.js";
import {
  isSystemEventTurnOwned,
  peekDeliverableSystemEventEntries,
  type SystemEvent,
} from "../../infra/system-events.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isSubagentSessionKey } from "../../sessions/session-key-utils.js";
import {
  acquireAgentDeliveryLease,
  commitDeliveryAdoptionInAgentDatabase,
  projectDeliveryAdoptionToStateDatabase,
} from "../../state/continuation-lineage-adoption.js";
import { getActiveGatewayContinuationBootEpoch } from "../../state/continuation-settlement-boot.js";
import { agentEngineInput } from "../../state/openclaw-agent-db-engine.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { stateEngineInput } from "../../state/openclaw-state-db-engine-input.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import type { ContinuationTrigger } from "../get-reply-options.types.js";
import { enqueueSessionEventForHost } from "../reply/session-event-handoff.js";
import { getSessionEventRuntimeConfig } from "../reply/session-event-target.js";
import { settleStaleSystemEventAuthority } from "../reply/session-system-event-adoption.js";
import { captureContinuationQueueContext } from "./queue-context.js";

const log = createSubsystemLogger("continuation/wake");

/** Same window the retired heartbeat wake coalesced over. */
const CONTINUATION_WAKE_COALESCE_MS = 250;

/**
 * Pauses before a wake that no turn adopted is sent again. The delivery scheduler does not wake a
 * session for a return that is still queued in memory, so without these retries the return would
 * wait for an unrelated turn or a restart.
 */
const CONTINUATION_WAKE_RETRY_DELAYS_MS = [1_000, 5_000, 30_000] as const;

export type ContinuationWakeRequest = {
  sessionKey: string;
  /** Owning agent, when the key alone does not name it. */
  agentId?: string;
  /**
   * `delegate-return` and `silent-wake-enrichment` are mid-chain delegate returns; any other
   * reason (a durable notice) wakes an ordinary event turn without a continuation trigger.
   */
  reason: string;
  /** Run whose completion produced the return; the woken turn's lineage. */
  parentRunId?: string;
  /** Durable rows (ack ids) whose queued events this wake hands to the turn. */
  deliveryIds: readonly string[];
};

type PendingWake = {
  sessionKey: string;
  agentId: string;
  silent: boolean;
  deliveries: Map<string, { sourceRunId?: string; trigger?: ContinuationTrigger }>;
  /** Retries already spent on these rows. */
  retries: number;
  timer: ReturnType<typeof setTimeout>;
};

const pendingWakes = new Map<string, PendingWake>();
const inFlightWakes = new Set<Promise<void>>();

function resolveContinuationWakeTrigger(reason: string): ContinuationTrigger | undefined {
  return reason === "delegate-return" || reason === "silent-wake-enrichment"
    ? "delegate-return"
    : undefined;
}

/**
 * Queue a wake for the named returns. Silent-wake enrichment stays transport-silent: it never
 * shares a turn with a visible wake, and its turn records the result without channel delivery.
 */
export function requestContinuationWake(request: ContinuationWakeRequest): void {
  if (request.deliveryIds.length === 0) {
    return;
  }
  const agentId = resolveAgentIdFromSessionKey(request.sessionKey, request.agentId);
  const silent = request.reason === "silent-wake-enrichment";
  const key = `${resolveSystemEventQueueKey(request.sessionKey, agentId)}\u0000${silent}`;
  const trigger = resolveContinuationWakeTrigger(request.reason);
  const existing = pendingWakes.get(key);
  if (existing) {
    for (const id of request.deliveryIds) {
      const previous = existing.deliveries.get(id);
      if (previous && request.parentRunId) {
        existing.deliveries.delete(id);
      }
      existing.deliveries.set(id, {
        sourceRunId: request.parentRunId ?? previous?.sourceRunId,
        trigger: trigger ?? previous?.trigger,
      });
    }
    if (existing.retries > 0) {
      // A new return never waits out an older wake's retry pause, and starts its own retries.
      clearTimeout(existing.timer);
      existing.retries = 0;
      existing.timer = setTimeout(() => runPendingWake(key), CONTINUATION_WAKE_COALESCE_MS);
      existing.timer.unref?.();
    }
    return;
  }
  const wake: PendingWake = {
    sessionKey: request.sessionKey,
    agentId,
    silent,
    deliveries: new Map(
      request.deliveryIds.map((id) => [id, { sourceRunId: request.parentRunId, trigger }]),
    ),
    retries: 0,
    timer: setTimeout(() => runPendingWake(key), CONTINUATION_WAKE_COALESCE_MS),
  };
  wake.timer.unref?.();
  pendingWakes.set(key, wake);
}

function runPendingWake(key: string): void {
  const wake = pendingWakes.get(key);
  if (!wake) {
    return;
  }
  pendingWakes.delete(key);
  const run = handOffContinuationWake(wake)
    .catch((error: unknown) => {
      log.warn(
        `[continuation:wake-failed] session=${wake.sessionKey} rows=${[...wake.deliveries.keys()].join(",")} error=${error instanceof Error ? error.message : String(error)}`,
      );
      return "retry" as const;
    })
    .then((outcome) => {
      if (outcome === "retry") {
        scheduleWakeRetry(key, wake);
      }
    });
  inFlightWakes.add(run);
  void run.finally(() => inFlightWakes.delete(run));
}

/**
 * Send an unadopted wake again after a pause, a bounded number of times. The next handoff selects
 * its rows afresh, so a return that another turn took or settled meanwhile is not woken twice.
 */
function scheduleWakeRetry(key: string, wake: PendingWake): void {
  const newer = pendingWakes.get(key);
  if (newer) {
    // A newer wake for the session is already due; it carries these rows along.
    for (const [id, row] of wake.deliveries) {
      if (!newer.deliveries.has(id)) {
        newer.deliveries.set(id, row);
      }
    }
    return;
  }
  const delayMs = CONTINUATION_WAKE_RETRY_DELAYS_MS[wake.retries];
  if (delayMs === undefined) {
    log.warn(
      `[continuation:wake-retries-spent] session=${wake.sessionKey} rows=${[...wake.deliveries.keys()].join(",")} retries=${wake.retries}`,
    );
    return;
  }
  const timer = setTimeout(() => runPendingWake(key), delayMs);
  timer.unref?.();
  pendingWakes.set(key, { ...wake, retries: wake.retries + 1, timer });
}

async function handOffContinuationWake(wake: PendingWake): Promise<"settled" | "retry"> {
  const queueKey = resolveSystemEventQueueKey(wake.sessionKey, wake.agentId);
  const pending = peekDeliverableSystemEventEntries(queueKey).filter(
    (event) =>
      event.sessionDeliveryAckId !== undefined &&
      wake.deliveries.has(event.sessionDeliveryAckId) &&
      !isSystemEventTurnOwned(queueKey, event),
  );
  if (pending.length === 0) {
    // An ordinary turn already adopted them, or a replay will queue them again.
    return "settled";
  }
  const storePath = resolveSessionStorePathCore(getSessionEventRuntimeConfig().session?.store, {
    agentId: wake.agentId,
  });
  const authorityScope = { agentId: wake.agentId, sessionKey: wake.sessionKey, storePath };
  const entry = await readSessionEntryReadOnlyInWorker({
    ...authorityScope,
    projection: "list",
  });
  const bound = pending.filter((event) => event.recipientAuthority);
  const stale: SystemEvent[] = [];
  const heldMissingPrincipal: SystemEvent[] = [];
  const occurrences: SystemEvent[] = [];
  const claimed: SystemEvent[] = [];
  let adopted = false;
  const releaseUnadopted = () => {
    if (!adopted) {
      for (const event of claimed) {
        releaseSystemEventDeliveryAdoption(event, { settled: false });
      }
    }
  };
  let receipt: ReturnType<typeof enqueueSessionEventForHost> | undefined;
  let settlementFailure: { error: unknown } | undefined;
  try {
    // The handoff is the delivery boundary: it runs inside the authority decision, under the
    // writer admission that read the epoch, so no revocation lands between check and handoff.
    await withCurrentSessionRecipientAuthority(
      bound.map((event) => ({ scope: authorityScope, authority: event.recipientAuthority! })),
      (current) => {
        const currentByEvent = new Map(bound.map((event, index) => [event, current[index]]));
        for (const event of pending) {
          if (event.recipientAuthority && !currentByEvent.get(event)) {
            stale.push(event);
            continue;
          }
          // Legacy equal-epoch fast path stays OFF until real-entry f9fcd3a5 tests prove it:
          // when the session has an owner and a bound entry lacks historical recoveryPrincipalId,
          // hold it without adopting or acknowledging (never borrow current owner_actor_id).
          const sessionHasOwner = Boolean(entry?.owner?.actor.id);
          if (
            event.recipientAuthority &&
            !event.recipientAuthority.recoveryPrincipalId &&
            !event.recipientAuthority.noticeTarget &&
            !event.recipientAuthority.ownerlessOccurrence &&
            sessionHasOwner
          ) {
            log.warn(
              `[continuation:wake-held-missing-principal] session=${wake.sessionKey} deliveryId=${event.sessionDeliveryAckId ?? "none"}`,
            );
            heldMissingPrincipal.push(event);
            continue;
          }
          if (event.expectedSessionId && event.expectedSessionId !== entry?.sessionId) {
            // Produced for a head a reset replaced; the passive prompt owner settles it.
            continue;
          }
          occurrences.push(event);
        }
        if (occurrences.length === 0) {
          return;
        }
        const ordinary = occurrences.filter((event) => !event.recipientAuthority?.noticeTarget);
        const selected = new Map(
          ordinary.flatMap(({ sessionDeliveryAckId: id }) =>
            id ? [[id, wake.deliveries.get(id)] as const] : [],
          ),
        );
        let parentRunId: string | undefined;
        let continuationTrigger: ContinuationTrigger | undefined;
        for (const [id, row] of wake.deliveries) {
          if (selected.has(id)) {
            parentRunId = row.sourceRunId ?? parentRunId;
            continuationTrigger ??= row.trigger;
          }
        }
        const continuationOptions = ordinary.length
          ? {
              ...(parentRunId ? { sourceRunId: parentRunId } : {}),
              continuation: {
                ...(continuationTrigger ? { continuationTrigger } : {}),
                ...(parentRunId ? { parentRunId } : {}),
                continuationInputDeliveries: Array.from(selected, ([deliveryId, row]) =>
                  row?.sourceRunId ? { deliveryId, sourceRunId: row.sourceRunId } : { deliveryId },
                ),
              },
            }
          : {};
        if (ordinary.length !== occurrences.length) {
          receipt = enqueueSessionEventForHost("A continuation notice is waiting.", {
            agentId: wake.agentId,
            sessionKey: wake.sessionKey,
            source: "continuation",
            guardedNoticeSelection: occurrences,
            ...continuationOptions,
            ...(wake.silent ? { deliver: false, replyExpectation: "optional" as const } : {}),
            onAdopted: () => {
              adopted = true;
            },
          });
          return;
        }
        // While the handed-off turn owns these rows, a scheduler retry or replay must not queue
        // them again; an adopted row keeps a lease-long tombstone, a refused one becomes free.
        for (const event of occurrences) {
          claimSystemEventDeliveryAdoption(event);
          claimed.push(event);
        }
        try {
          receipt = enqueueSessionEventForHost(occurrences.map((event) => event.text).join("\n"), {
            agentId: wake.agentId,
            sessionKey: wake.sessionKey,
            source: "continuation",
            occurrences,
            preserveOccurrenceOnRejection: true,
            ...continuationOptions,
            ...(wake.silent ? { deliver: false } : {}),
            ...(wake.silent && !isSubagentSessionKey(wake.sessionKey)
              ? { replyExpectation: "optional" as const }
              : {}),
            onAdopted: async (admitted) => {
              adopted = true;
              // Handed-off occurrences skip the passive queue drain; their adoption is the drain.
              emitContinuationQueueDrainSpan({
                drainedCount: occurrences.length,
                drainedContinuationCount: occurrences.filter((event) =>
                  event.text.startsWith("[continuation:"),
                ).length,
                // Refused in this same authority decision; their rows retire after the handoff.
                ...(stale.length > 0
                  ? { refusedCount: stale.length, refusalReason: "recipient-authority-changed" }
                  : {}),
                traceparent: occurrences.find((event) => event.traceparent)?.traceparent,
                log: (message) => log.warn(message),
              });
              const adoptedIds = recordWakeAdoptionReceipts({
                agentId: wake.agentId,
                sessionKey: wake.sessionKey,
                sessionId: admitted?.sessionId ?? entry?.sessionId,
                lifecycleRevision: admitted?.lifecycleRevision ?? entry?.lifecycleRevision,
                receivingRunId: admitted?.runId,
                occurrences,
              });
              const ackable =
                adoptedIds === null
                  ? occurrences
                  : occurrences.filter(
                      (event) =>
                        !event.sessionDeliveryAckId || adoptedIds.has(event.sessionDeliveryAckId),
                    );
              await acknowledgeAdoptedReturns(ackable);
            },
          });
        } catch (error) {
          releaseUnadopted();
          throw error;
        }
      },
    );
  } finally {
    for (const event of [...stale, ...heldMissingPrincipal]) {
      try {
        // Retire stale or legacy-unprovable rows out of pending (keepFailedReceipt preserves payload durably
        // so subsequent drain ticks do not retry them).
        await settleStaleSystemEventAuthority({ event, sessionKey: queueKey, stage: "wake" });
      } catch (error) {
        // An unsettled row replays later; the current claims below must settle now.
        settlementFailure ??= { error };
      }
    }
  }
  if (receipt) {
    const outcome = await receipt.settled;
    releaseUnadopted();
    if (!adopted) {
      log.info(
        `[continuation:wake-not-adopted] session=${wake.sessionKey} status=${outcome.status} rows=${occurrences.map((event) => event.sessionDeliveryAckId).join(",")}${outcome.error ? ` error=${outcome.error}` : ""}`,
      );
    }
  }
  if (settlementFailure) {
    throw settlementFailure.error;
  }
  return receipt && !adopted ? "retry" : "settled";
}

/**
 * Record canonical single-agent-DB adoption receipts for wakes when an agent store exists.
 * Returns null when no SQLite store can hold a receipt (PostgreSQL, or tests); otherwise returns the
 * exact set of ackIds whose canonical adoption committed under the RECEIVING runId.
 * Any refused lease, missing receivingRunId, adopted:false, or write error excludes the row
 * so it is NEVER acknowledged.
 */
function recordWakeAdoptionReceipts(params: {
  agentId: string;
  sessionKey: string;
  sessionId?: string;
  lifecycleRevision?: string;
  receivingRunId?: string;
  occurrences: readonly SystemEvent[];
}): Set<string> | null {
  const dbPath = resolveOpenClawAgentSqlitePath({ agentId: params.agentId, env: process.env });
  if (agentEngineInput() || stateEngineInput() || !fs.existsSync(dbPath)) {
    return null;
  }
  const adoptedIds = new Set<string>();
  if (!params.sessionId || !params.receivingRunId) {
    log.warn(
      `[continuation:wake-adoption-missing-receiving-run] session=${params.sessionKey} sessionId=${params.sessionId ?? "none"} runId=${params.receivingRunId ?? "none"}`,
    );
    return adoptedIds;
  }
  try {
    const db = openOpenClawAgentDatabase({ agentId: params.agentId, env: process.env })
      // SAFETY: SQLite continuation custody operates only on SQLite database connections.
      .db as DatabaseSync;
    const stateDbPath = resolveOpenClawStateSqlitePath(process.env);
    const stateDb = fs.existsSync(stateDbPath)
      ? (openOpenClawStateDatabase({ env: process.env }).db as DatabaseSync) // SAFETY: SQLite continuation custody operates only on SQLite database connections.
      : undefined;
    const headRow = stateDb
      ? (stateDb
          .prepare(
            `SELECT owner_lineage_id, authority_epoch
             FROM session_owner_heads
             WHERE agent_id = ? AND session_key = ?`,
          )
          // SAFETY: SQLite prepared statement projection matches the declared column list.
          .get(params.agentId, params.sessionKey) as
          | { owner_lineage_id: string; authority_epoch: number }
          | undefined)
      : undefined;
    const nodeRow = db
      .prepare(`SELECT owner_lineage_id FROM session_nodes WHERE session_key = ?`)
      // SAFETY: SQLite prepared statement projection matches the declared column list.
      .get(params.sessionKey) as { owner_lineage_id?: string | null } | undefined;
    const ownerLineageId =
      headRow?.owner_lineage_id ?? nodeRow?.owner_lineage_id ?? params.sessionId;
    const authorityEpoch = headRow?.authority_epoch ?? 1;
    const bootEpoch = getActiveGatewayContinuationBootEpoch() ?? 1;
    const now = Date.now();
    const turnRunId = params.receivingRunId;

    for (const event of params.occurrences) {
      const ackId = event.sessionDeliveryAckId;
      if (!ackId) {
        continue;
      }
      const lease = acquireAgentDeliveryLease(db, {
        entryId: ackId,
        turnRunId,
        leaseTtlMs: 30_000,
        now,
      });
      if (!lease.acquired) {
        continue;
      }
      const committed = commitDeliveryAdoptionInAgentDatabase(db, {
        entryId: ackId,
        rootEntryId: ackId,
        sourceRecordId: null,
        originSummaryJson: JSON.stringify({ sessionKey: params.sessionKey }),
        turnRunId,
        fencingGeneration: lease.fencingGeneration,
        bootEpoch,
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        ownerLineageId,
        recoveryPrincipalId: event.recipientAuthority?.recoveryPrincipalId ?? null,
        authorityEpoch,
        adoptedSessionId: params.sessionId,
        adoptedLifecycleRevision: params.lifecycleRevision ?? "v0",
        expectedRecipientEpoch: event.recipientAuthority?.epoch ?? null,
        payloadJson: JSON.stringify({ text: event.text }),
        now,
      });
      if (committed.adopted || committed.reason === "already_adopted") {
        if (!committed.adopted && committed.reason === "already_adopted") {
          // Carried not_sent row: bind receiving run as the execution turn of that SAME adoption row
          // (no second adoption row, no new obligation).
          db.prepare(
            `UPDATE agent_delivery_adoptions
             SET execution_turn_run_id = ?, updated_at = ?
             WHERE entry_id = ? AND dispatch_state = 'not_sent'`,
          ).run(turnRunId, now, ackId);
        }
        if (stateDb) {
          projectDeliveryAdoptionToStateDatabase(db, stateDb, ackId, now);
        }
        adoptedIds.add(ackId);
      }
    }
  } catch (error) {
    log.warn(
      `[continuation:wake-adoption-receipt-failed] session=${params.sessionKey} error=${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return adoptedIds;
}

/** The adopted turn owns the returns now; a failed ack leaves its row to replay after the lease. */
async function acknowledgeAdoptedReturns(occurrences: readonly SystemEvent[]): Promise<void> {
  for (const event of occurrences) {
    const ackId = event.sessionDeliveryAckId;
    if (!ackId) {
      continue;
    }
    try {
      await ackSessionDelivery(
        ackId,
        captureContinuationQueueContext(event.sessionDeliveryAckStateDir),
      );
      releaseSystemEventDeliveryAdoption(event, { settled: true });
    } catch (error) {
      log.warn(
        `[continuation:wake-ack-failed] row=${ackId} error=${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

/** Runs every coalesced wake now and waits for their handoffs to settle. @internal Test-only. */
export async function settleContinuationWakesForTest(): Promise<void> {
  for (const [key, wake] of pendingWakes) {
    clearTimeout(wake.timer);
    runPendingWake(key);
  }
  await Promise.allSettled(inFlightWakes);
}

/** Drops queued wakes without running them. @internal Test-only. */
export function resetContinuationWakesForTest(): void {
  for (const wake of pendingWakes.values()) {
    clearTimeout(wake.timer);
  }
  pendingWakes.clear();
}
