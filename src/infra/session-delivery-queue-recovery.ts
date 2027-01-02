import type { OpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.types.js";
import { withPostgresWriter } from "./database-engine/writer-operation.js";
import {
  createDeliveryRecoveryCoordinator,
  createEmptyDeliveryRecoverySummary,
  getErrnoCode,
  isDeliveryRecoveryRetryEligible,
  resolveDeliveryRecoveryDeadlineMs,
  type DeliveryRecoverySummary,
} from "./delivery-recovery.shared.js";
import { formatErrorMessage } from "./errors.js";
import {
  completeSessionDelivery,
  failSessionDelivery,
  loadPendingSessionDelivery,
  loadPendingSessionDeliveries,
  markSessionDeliverySettlement,
  moveSessionDeliveryToFailed,
} from "./session-delivery-queue-storage.js";
import {
  isProducedSessionDelivery,
  SessionDeliveryAcknowledgementFinalizeError,
  SessionDeliveryAttemptStartError,
  SessionDeliveryDeadLetteredError,
  SessionDeliveryDeferredError,
  SessionDeliveryRetryChargedError,
  SessionDeliverySafeRetryError,
  type QueuedSessionDelivery,
  type SessionDeliverySettledOutcome,
} from "./session-delivery-queue.records.js";

export type DeliverSessionDeliveryFn = (
  entry: QueuedSessionDelivery,
  context: { queueContext: OpenClawStateWorkerContext },
) => Promise<void>;
export type SettleSessionDeliveryFn = (
  entry: QueuedSessionDelivery,
  outcome: SessionDeliverySettledOutcome,
  queueContext: OpenClawStateWorkerContext,
) => Promise<void> | void;

export interface SessionDeliveryRecoveryLogger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

const MAX_SESSION_DELIVERY_RETRIES = 5;

const recoveryCoordinator = createDeliveryRecoveryCoordinator<QueuedSessionDelivery>();

async function finalizeSessionDeliverySettlement(params: {
  entry: QueuedSessionDelivery;
  log: SessionDeliveryRecoveryLogger;
  onSettled?: SettleSessionDeliveryFn;
  outcome: SessionDeliverySettledOutcome;
  queueContext: OpenClawStateWorkerContext;
}): Promise<boolean> {
  let phase = "settled callback";
  try {
    params.queueContext.admission.assertCurrent();
    await params.onSettled?.(params.entry, params.outcome, params.queueContext);
    phase = `${params.outcome} finalization`;
    const finalize =
      params.outcome === "recovered" ? completeSessionDelivery : moveSessionDeliveryToFailed;
    await finalize(params.entry.id, params.queueContext);
    return true;
  } catch (error) {
    if (error instanceof SessionDeliveryDeferredError) {
      params.log.info(
        `session delivery: ${phase} deferred for ${params.entry.id}: ${error.message}`,
      );
      return false;
    }
    params.log.error(`session delivery: ${phase} failed for ${params.entry.id}: ${String(error)}`);
    return false;
  }
}

function resolvePendingSettlementOutcome(
  entry: QueuedSessionDelivery,
): SessionDeliverySettledOutcome | undefined {
  return entry.settlementOutcome ?? (entry.acknowledgedAt !== undefined ? "recovered" : undefined);
}

function resolveSessionRetryEligibility(entry: QueuedSessionDelivery, now: number) {
  if (entry.kind === "agentTurn" && entry.owner?.kind === "subagent_completion") {
    if (now >= entry.owner.deadlineAt) {
      return { eligible: true } as const;
    }
    const remainingBackoffMs = Math.max(0, (entry.availableAt ?? 0) - now);
    return remainingBackoffMs > 0
      ? ({ eligible: false, remainingBackoffMs } as const)
      : ({ eligible: true } as const);
  }
  return isDeliveryRecoveryRetryEligible(entry, now);
}

type SessionDeliveryDrainContext = {
  now?: () => number;
  logLabel: string;
  log: SessionDeliveryRecoveryLogger;
  queueContext: OpenClawStateWorkerContext;
  deliver: DeliverSessionDeliveryFn;
  onSettled?: SettleSessionDeliveryFn;
};

async function processPendingSessionDelivery(opts: {
  entry: QueuedSessionDelivery;
  context: SessionDeliveryDrainContext;
  bypassBackoff?: boolean;
  beforeDelivery?: () => Promise<"continue" | "stop">;
  onFailed?: (entry: QueuedSessionDelivery, errMsg: string) => void;
}) {
  const { entry, context } = opts;
  const pendingSettlementOutcome = resolvePendingSettlementOutcome(entry);
  if (pendingSettlementOutcome) {
    const finalized = await finalizeSessionDeliverySettlement({
      ...context,
      entry,
      outcome: pendingSettlementOutcome,
    });
    return { status: pendingSettlementOutcome, finalized };
  }
  const maxRetries = entry.maxRetries ?? MAX_SESSION_DELIVERY_RETRIES;
  const canReconcileStartedAgentAttempt =
    entry.kind === "agentTurn" &&
    entry.deliveryStartedAt !== undefined &&
    entry.retryCount === maxRetries;
  if (!canReconcileStartedAgentAttempt && entry.retryCount >= maxRetries) {
    await markSessionDeliverySettlement(entry, "moved-to-failed", context.queueContext);
    const finalized = await finalizeSessionDeliverySettlement({
      ...context,
      entry,
      outcome: "moved-to-failed",
    });
    return { status: "max-retries", finalized };
  }

  if (!opts.bypassBackoff) {
    const retryEligibility = resolveSessionRetryEligibility(entry, (context.now ?? Date.now)());
    if (!retryEligibility.eligible) {
      return {
        status: "backoff",
        remainingMs: retryEligibility.remainingBackoffMs,
      };
    }
  }
  if ((await opts.beforeDelivery?.()) === "stop") {
    return { status: "stop" };
  }

  let result: SessionDeliverySettledOutcome;
  try {
    context.queueContext.admission.assertCurrent();
    await context.deliver(entry, { queueContext: context.queueContext });
    await markSessionDeliverySettlement(entry, "recovered", context.queueContext);
    result = "recovered";
  } catch (err) {
    if (err instanceof SessionDeliveryDeadLetteredError) {
      context.log.warn(
        `${context.logLabel}: dead-letter decision for entry ${entry.id}: ${formatErrorMessage(err)}`,
      );
      try {
        await markSessionDeliverySettlement(entry, "moved-to-failed", context.queueContext);
      } catch (markError) {
        if (markError instanceof SessionDeliveryAcknowledgementFinalizeError) {
          return { status: "deferred" };
        }
        throw markError;
      }
      result = "moved-to-failed";
    } else if (
      err instanceof SessionDeliveryDeferredError ||
      err instanceof SessionDeliveryAcknowledgementFinalizeError ||
      err instanceof SessionDeliveryAttemptStartError
    ) {
      return { status: "deferred" };
    } else {
      const errMsg = formatErrorMessage(err);
      opts.onFailed?.(entry, errMsg);
      if (err instanceof SessionDeliveryRetryChargedError) {
        return { status: "failed" };
      }
      try {
        await failSessionDelivery(entry.id, errMsg, context.queueContext, {
          releaseAttemptOwnership: err instanceof SessionDeliverySafeRetryError,
        });
      } catch (failErr) {
        if (getErrnoCode(failErr) === "ENOENT") {
          return { status: "already-gone" };
        }
        throw failErr;
      }
      return { status: "failed" };
    }
  }
  const finalized = await finalizeSessionDeliverySettlement({
    ...context,
    entry,
    outcome: result,
  });
  return { status: result, finalized };
}

export function loadSessionDeliveryForRecovery(id: string, context: OpenClawStateWorkerContext) {
  return withPostgresWriter(() => loadPendingSessionDelivery(id, context));
}

export function listSessionDeliveriesForRecovery(context: OpenClawStateWorkerContext) {
  return withPostgresWriter(() => loadPendingSessionDeliveries(context));
}

export async function drainPendingSessionDelivery(
  opts: SessionDeliveryDrainContext & { id: string; bypassBackoff?: boolean },
): Promise<QueuedSessionDelivery | null> {
  const claim = await recoveryCoordinator.withClaim(opts.id, async () => {
    const entry = await loadSessionDeliveryForRecovery(opts.id, opts.queueContext);
    if (!entry || !isProducedSessionDelivery(entry)) {
      return null;
    }
    const result = await processPendingSessionDelivery({
      entry,
      context: opts,
      bypassBackoff: opts.bypassBackoff,
      onFailed: (failedEntry, errMsg) => {
        opts.log.warn(`${opts.logLabel}: retry failed for entry ${failedEntry.id}: ${errMsg}`);
      },
    });
    if (result.status === "max-retries" && result.finalized) {
      opts.log.warn(
        `${opts.logLabel}: entry ${entry.id} exceeded max retries and was moved to failed`,
      );
    } else if (result.status === "moved-to-failed" && result.finalized) {
      opts.log.warn(`${opts.logLabel}: entry ${entry.id} was dead-lettered and moved to failed`);
    } else if (result.status === "backoff") {
      opts.log.info(
        `${opts.logLabel}: entry ${entry.id} not ready for retry yet — backoff ${result.remainingMs}ms remaining`,
      );
    }
    if (result.status === "already-gone" || ("finalized" in result && result.finalized)) {
      return null;
    }
    return result.status === "backoff"
      ? entry
      : loadSessionDeliveryForRecovery(opts.id, opts.queueContext);
  });
  if (claim.status === "claimed-by-other-owner") {
    opts.log.info(`${opts.logLabel}: entry ${opts.id} is already being recovered`);
    return loadSessionDeliveryForRecovery(opts.id, opts.queueContext);
  }
  return claim.value;
}

export async function recoverPendingSessionDeliveries(opts: {
  deliver: DeliverSessionDeliveryFn;
  log: SessionDeliveryRecoveryLogger;
  onSettled?: SettleSessionDeliveryFn;
  queueContext: OpenClawStateWorkerContext;
  maxRecoveryMs?: number;
  maxEnqueuedAt?: number;
}): Promise<DeliveryRecoverySummary> {
  const pending = (await listSessionDeliveriesForRecovery(opts.queueContext)).filter(
    (entry) =>
      isProducedSessionDelivery(entry) &&
      (opts.maxEnqueuedAt == null || entry.enqueuedAt <= opts.maxEnqueuedAt),
  );
  if (pending.length === 0) {
    return createEmptyDeliveryRecoverySummary();
  }

  const summary = createEmptyDeliveryRecoverySummary();
  const deadline = resolveDeliveryRecoveryDeadlineMs(opts.maxRecoveryMs);
  const onDeadlineExceeded = () => {
    opts.log.warn("Session delivery recovery time budget exceeded — remaining entries deferred");
  };
  const context: SessionDeliveryDrainContext = { ...opts, logLabel: "Session delivery" };
  const beforeDelivery = async () => {
    const paceResult = await recoveryCoordinator.waitForReplay(deadline);
    if (paceResult === "deadline-exceeded") {
      onDeadlineExceeded();
      return "stop" as const;
    }
    return "continue" as const;
  };
  const onFailed = (failedEntry: QueuedSessionDelivery, errMsg: string) => {
    summary.failed += 1;
    opts.log.warn(`Session delivery retry failed for entry ${failedEntry.id}: ${errMsg}`);
  };
  await recoveryCoordinator.scan({
    entries: pending,
    loadEntry: (id) => loadSessionDeliveryForRecovery(id, opts.queueContext),
    deadlineMs: deadline,
    onDeadlineExceeded,
    onEntry: async (currentEntry) => {
      if (opts.maxEnqueuedAt != null && currentEntry.enqueuedAt > opts.maxEnqueuedAt) {
        return "continue";
      }
      const result = await processPendingSessionDelivery({
        entry: currentEntry,
        context,
        beforeDelivery,
        onFailed,
      });
      if (result.status === "max-retries") {
        summary.skippedMaxRetries += 1;
        return "continue";
      }
      if (result.status === "backoff") {
        summary.deferredBackoff += 1;
        return "continue";
      }
      if (result.status === "stop") {
        return "stop";
      }
      if (result.status === "recovered" && result.finalized) {
        summary.recovered += 1;
        opts.log.info(`Recovered session delivery ${currentEntry.id}`);
      } else if (result.status === "moved-to-failed" && result.finalized) {
        summary.failed += 1;
        opts.log.warn(
          `Session delivery: entry ${currentEntry.id} was dead-lettered and moved to failed`,
        );
      }
      return "continue";
    },
  });

  return summary;
}
