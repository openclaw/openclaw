import { randomUUID } from "node:crypto";
import type { DecisionReceiptV1 } from "../../packages/gateway-protocol/src/index.js";
import { resolveStateDir } from "../config/paths.js";
import type { GatewayScheduler } from "../infra/gateway-scheduler.js";
import {
  hasSqliteWorkerOutcomeUnknown,
  type SqliteWorkerCommand,
} from "../infra/sqlite-worker-contract.js";
import { OPENCLAW_SQLITE_BUSY_TIMEOUT_MS } from "../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import type { DomainScope } from "../state/openclaw-state-worker-store.types.js";
import type {
  AgentRunFinishedAuditEventInput,
  AgentRunStartedAuditEventInput,
  AuditEventInput,
} from "./audit-event-types.js";
import {
  formatAuditWriterError,
  formatAuditWriterRequestError,
} from "./audit-event-writer.errors.js";
import type { AuditWriterRequest, AuditWriterResult } from "./audit-event-writer.types.js";
import type { AuditWriterOperations } from "./audit-event-writer.worker.js";
import {
  recordAuditHealthAttempt,
  recordAuditHealthRows,
  registerAuditHealthSource,
  requestAuditHealthSample,
} from "./audit-health.js";
import { parseExecutionDecisionWork } from "./execution-decision-work.js";
import type { ExecutionDecisionWork } from "./execution-decision-work.types.js";
import type { ExecutionIdentityAdmissionWork } from "./execution-identity-admission.js";

const MAX_PENDING_AUDIT_EVENTS = 4_096;
const MAX_AUDIT_BATCH_SIZE = 32;
const AUDIT_BATCH_DELAY_MS = 5;
const MAX_CONSECUTIVE_UNKNOWN_OUTCOMES = 3;
const AUDIT_MAINTENANCE_INTERVAL_MS = 60 * 60_000;
const AUDIT_RETRY_DELAY_MS = 25;
const AUDIT_RETRY_MAX_DELAY_MS = 1_000;
const AUDIT_RETRY_REPORT_MS = 1_000;
const AUDIT_WRITER_SHUTDOWN_TIMEOUT_MS = OPENCLAW_SQLITE_BUSY_TIMEOUT_MS + 5_000;

function requestRows(request: AuditWriterRequest): number {
  return request.type === "record-run" ? 2 : 1;
}

type AuditMaintenanceAttempt = "settled" | "more" | "retry";
export type AuditWriterWarningKind = "persistence" | "queue-full";

export type AuditEventWriter = {
  ready: Promise<void>;
  record: (input: AuditEventInput) => boolean;
  recordRun: (
    start: AgentRunStartedAuditEventInput,
    finish: AgentRunFinishedAuditEventInput,
  ) => boolean;
  recordExecutionIdentity: (work: ExecutionIdentityAdmissionWork) => boolean;
  recordExecutionDecision: (receipt: DecisionReceiptV1) => boolean;
  recordExecutionDecisionWork: (work: ExecutionDecisionWork) => boolean;
  stop: () => Promise<void>;
};

export function createAuditEventWriter(options: {
  scheduler: GatewayScheduler;
  stateDir?: string;
  maxPending?: number;
  onContention?: (message: string) => void;
  onError?: (error: string, kind: AuditWriterWarningKind) => void;
}): AuditEventWriter {
  const { scheduler } = options;
  const database = {
    env: { ...process.env, OPENCLAW_STATE_DIR: options.stateDir ?? resolveStateDir(process.env) },
  };
  const maxPending = Math.max(1, Math.floor(options.maxPending ?? MAX_PENDING_AUDIT_EVENTS));
  const queue: AuditWriterRequest[] = [];
  const acceptedAt = new WeakMap<AuditWriterRequest, number>();
  const uncertainRequests = new WeakSet<AuditWriterRequest>();
  let activeBatch: AuditWriterRequest[] = [];
  let pendingRows = 0;
  let stopped = false;
  let draining = false;
  let shutdownExpired = false;
  let maintenancePending = true;
  let scheduled: ReturnType<typeof setImmediate> | undefined;
  let batchTimer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryAttempt = 0;
  let retryStartedAt: number | undefined;
  let retryReported = false;
  let unknownBatch: { size: number; attempts: number } | undefined;
  let resolveReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  let stopPromise: Promise<void> | undefined;
  let resolveStop: (() => void) | undefined;
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  const detachHealth = registerAuditHealthSource((now) => {
    const pending = shutdownExpired ? activeBatch : queue;
    const oldest = pending[0];
    const inFlightRows = activeBatch.reduce((total, request) => total + requestRows(request), 0);
    return {
      writers: 1,
      pendingRequests: pending.length,
      pendingRows: shutdownExpired ? inFlightRows : pendingRows,
      inFlightRows,
      retryingWriters: retryTimer ? 1 : 0,
      oldestPendingMs: oldest ? Math.max(0, now - (acceptedAt.get(oldest) ?? now)) : 0,
    };
  });

  const fail = (error: unknown, kind: AuditWriterWarningKind = "persistence") => {
    options.onError?.(formatAuditWriterError(error), kind);
  };
  const reportContention = (message: string) => {
    options.onContention?.(formatAuditWriterError(message));
  };
  const execute = async (
    command: SqliteWorkerCommand<AuditWriterOperations>,
  ): Promise<AuditWriterResult[] | undefined> => {
    const context = captureOpenClawStateWorkerContext(database);
    const { runOpenClawStateWorkerOperation } =
      await import("../state/openclaw-state-worker-store.js");
    if (shutdownExpired) {
      return undefined;
    }
    const submit = (scope: DomainScope) => {
      if (shutdownExpired) {
        return Promise.resolve(undefined);
      }
      if (command.type === "audit.writer.process") {
        activeBatch = command.input;
        requestAuditHealthSample();
      }
      return scope.execute(command);
    };
    const result = await runOpenClawStateWorkerOperation(context, submit, { existingOnly: true });
    if (result !== undefined || shutdownExpired || command.type === "audit.writer.prune") {
      return result;
    }
    return runOpenClawStateWorkerOperation(context, submit);
  };
  const resetRetry = () => {
    retryAttempt = 0;
    retryStartedAt = undefined;
    retryReported = false;
  };
  const reportMaintenance = async (): Promise<AuditMaintenanceAttempt> => {
    let more = false;
    try {
      const results = await execute({ type: "audit.writer.prune", input: undefined });
      for (const result of results ?? []) {
        if (result.status === "retry") {
          retryAttempt += 1;
          return "retry";
        }
        if (result.error !== undefined) {
          recordAuditHealthAttempt("maintenanceErrors");
          fail(result.error);
        }
        more = (result.deleted ?? 0) > 0 || more;
      }
    } catch (error) {
      recordAuditHealthAttempt("maintenanceErrors");
      if (hasSqliteWorkerOutcomeUnknown(error)) {
        recordAuditHealthAttempt("unknownOutcomes");
      }
      fail(error);
    }
    return more ? "more" : "settled";
  };
  const processRequests = async (requests: AuditWriterRequest[]): Promise<AuditWriterResult[]> => {
    try {
      const results = await execute({ type: "audit.writer.process", input: requests });
      unknownBatch = undefined;
      return (
        results ?? requests.map(() => ({ status: "settled" as const, unconfirmed: true as const }))
      );
    } catch (error) {
      if (hasSqliteWorkerOutcomeUnknown(error)) {
        recordAuditHealthAttempt("unknownOutcomes");
        for (const request of requests) {
          uncertainRequests.add(request);
        }
        unknownBatch ??= { size: requests.length, attempts: 0 };
        unknownBatch.attempts += 1;
        fail(error);
        if (unknownBatch.attempts < MAX_CONSECUTIVE_UNKNOWN_OUTCOMES) {
          return [{ status: "retry" }];
        }
        unknownBatch = undefined;
        return requests.map(() => ({ status: "settled", unconfirmed: true }));
      }
      unknownBatch = undefined;
      return requests.map((request) => ({
        status: "settled",
        error: formatAuditWriterRequestError(request, error),
      }));
    }
  };
  const finishStop = () => {
    if (stopTimer) {
      clearTimeout(stopTimer);
      stopTimer = undefined;
    }
    const finish = resolveStop;
    resolveStop = undefined;
    detachHealth();
    finish?.();
  };
  const schedule = (delayMs = 0) => {
    if (draining || shutdownExpired) {
      return;
    }
    if (retryTimer) {
      if (stopped) {
        retryTimer.ref?.();
      }
      return;
    }
    if (scheduled) {
      if (stopped) {
        scheduled.ref?.();
      }
      return;
    }
    if (batchTimer) {
      if (delayMs > 0) {
        return;
      }
      clearTimeout(batchTimer);
      batchTimer = undefined;
    }
    if (delayMs > 0) {
      batchTimer = setTimeout(() => {
        batchTimer = undefined;
        void drainOne();
      }, delayMs);
      batchTimer.unref?.();
    } else {
      scheduled = setImmediate(() => {
        void drainOne();
      });
      if (!stopped) {
        scheduled.unref?.();
      }
    }
  };
  const scheduleRetry = (attemptStartedAt: number) => {
    recordAuditHealthAttempt("retrySchedules");
    const delayMs = Math.min(
      AUDIT_RETRY_MAX_DELAY_MS,
      AUDIT_RETRY_DELAY_MS * 2 ** Math.min(6, retryAttempt - 1),
    );
    // Count the worker round trips as well as the wait until the next attempt.
    retryStartedAt ??= attemptStartedAt;
    if (!retryReported && performance.now() - retryStartedAt + delayMs >= AUDIT_RETRY_REPORT_MS) {
      retryReported = true;
      reportContention("audit event persistence delayed by worker retries");
    }
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void drainOne();
    }, delayMs);
    if (!stopped) {
      retryTimer.unref?.();
    }
  };
  async function drainOne() {
    scheduled = undefined;
    if (draining || shutdownExpired) {
      return;
    }
    draining = true;
    let retry = false;
    let attemptStartedAt = performance.now();
    try {
      if (maintenancePending) {
        maintenancePending = false;
        const maintenance = await reportMaintenance();
        resolveReady();
        maintenancePending ||= maintenance !== "settled";
        if (maintenance === "retry") {
          retry = true;
          return;
        }
        resetRetry();
        attemptStartedAt = performance.now();
      }
      if (shutdownExpired) {
        return;
      }
      const requests = queue.slice(0, unknownBatch?.size ?? MAX_AUDIT_BATCH_SIZE);
      if (requests.length > 0) {
        const results = await processRequests(requests);
        if (shutdownExpired && activeBatch !== requests) {
          return;
        }
        retry = results.at(-1)?.status === "retry";
        const settled = results.length - (retry ? 1 : 0);
        for (let index = 0; index < settled; index += 1) {
          const request = requests[index];
          const result = results[index];
          if (request && result?.status === "settled") {
            const outcome =
              result.unconfirmed || (result.error !== undefined && uncertainRequests.has(request))
                ? "unconfirmed"
                : result.error !== undefined
                  ? "failed"
                  : "acknowledged";
            recordAuditHealthRows(outcome, requestRows(request));
          }
        }
        if (shutdownExpired && retry) {
          for (const request of requests.slice(settled)) {
            recordAuditHealthRows(
              uncertainRequests.has(request) ? "unconfirmed" : "shutdown",
              requestRows(request),
            );
          }
        }
        activeBatch = [];
        for (const request of queue.splice(0, settled)) {
          pendingRows -= request.type === "record-run" ? 2 : 1;
        }
        if (settled > 0) {
          resetRetry();
        }
        if (retry) {
          retryAttempt += 1;
        }
        for (const result of results) {
          if (result.status === "settled" && result.error !== undefined) {
            fail(result.error);
          }
        }
      }
    } finally {
      draining = false;
      requestAuditHealthSample();
      if (shutdownExpired) {
        finishStop();
      } else if (retry) {
        scheduleRetry(attemptStartedAt);
      } else if (queue.length > 0 || maintenancePending) {
        const coalesce =
          !stopped &&
          !maintenancePending &&
          queue.length > 1 &&
          queue.length < MAX_AUDIT_BATCH_SIZE;
        schedule(coalesce ? AUDIT_BATCH_DELAY_MS : 0);
      } else if (stopped) {
        finishStop();
      }
    }
  }
  const maintenanceJob = scheduler.schedule({
    id: "audit:maintenance",
    atMs: scheduler.now() + AUDIT_MAINTENANCE_INTERVAL_MS,
    everyMs: AUDIT_MAINTENANCE_INTERVAL_MS,
    run: () => {
      maintenancePending = true;
      schedule();
    },
  });
  schedule();

  const enqueue = (message: AuditWriterRequest): boolean => {
    requestAuditHealthSample();
    const rows = requestRows(message);
    if (stopped || pendingRows + rows > maxPending) {
      recordAuditHealthRows(stopped ? "rejected_stopped" : "rejected_full", rows);
      if (!stopped) {
        fail(`audit event queue is full (${maxPending}); dropping metadata`, "queue-full");
      }
      return false;
    }
    try {
      const boundedMessage =
        message.type === "record-execution-decision-work"
          ? { ...message, work: parseExecutionDecisionWork(message.work) }
          : message;
      const request = structuredClone(boundedMessage);
      acceptedAt.set(request, performance.now());
      queue.push(request);
      pendingRows += rows;
      recordAuditHealthRows("accepted", rows);
      if (!batchTimer || queue.length >= MAX_AUDIT_BATCH_SIZE) {
        schedule();
      }
      return true;
    } catch (error) {
      recordAuditHealthRows("rejected_invalid", rows);
      if (message.type !== "record-event" && message.type !== "record-run") {
        fail(
          message.type === "record-execution-identity"
            ? "audit execution identity envelope could not be queued"
            : "audit execution decision receipt could not be queued",
        );
      } else {
        fail(error);
      }
      return false;
    }
  };

  return {
    ready,
    record: (input) => enqueue({ type: "record-event", eventId: randomUUID(), input }),
    recordRun: (start, finish) =>
      enqueue({ type: "record-run", start, finish, eventIds: [randomUUID(), randomUUID()] }),
    recordExecutionIdentity: (work) => enqueue({ type: "record-execution-identity", work }),
    recordExecutionDecision: (receipt) => enqueue({ type: "record-execution-decision", receipt }),
    recordExecutionDecisionWork: (work) =>
      enqueue({ type: "record-execution-decision-work", work }),
    stop: () => {
      if (stopPromise) {
        return stopPromise;
      }
      stopped = true;
      maintenanceJob.cancel();
      maintenancePending = true;
      stopPromise = new Promise<void>((resolve) => {
        resolveStop = resolve;
        stopTimer = setTimeout(() => {
          shutdownExpired = true;
          maintenancePending = false;
          for (const request of queue.slice(activeBatch.length)) {
            recordAuditHealthRows(
              uncertainRequests.has(request) ? "unconfirmed" : "shutdown",
              requestRows(request),
            );
          }
          queue.length = 0;
          pendingRows = 0;
          requestAuditHealthSample();
          if (scheduled) {
            clearImmediate(scheduled);
            scheduled = undefined;
          }
          if (batchTimer) {
            clearTimeout(batchTimer);
            batchTimer = undefined;
          }
          if (retryTimer) {
            clearTimeout(retryTimer);
            retryTimer = undefined;
          }
          fail("audit event writer shutdown timed out; pending metadata may be lost");
          if (!draining) {
            resolveReady();
            finishStop();
          }
        }, AUDIT_WRITER_SHUTDOWN_TIMEOUT_MS);
        stopTimer.unref?.();
        schedule();
      });
      return stopPromise;
    },
  };
}
