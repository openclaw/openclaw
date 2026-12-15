import { setImmediate as nextTurn, setTimeout as pause } from "node:timers/promises";
import { sessionStoreLane } from "../config/sessions/session-transcript-worker-resources.js";
import { retainSessionHistoryWorkerDatabase } from "../config/sessions/session-transcript-worker-runtime.js";
import { readSqliteInspectionBudgetAsync } from "../infra/sqlite-readonly-worker.js";
import { createSqliteWorkerOperationAdmission } from "../infra/sqlite-worker-operation-admission.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import type { OpenClawAgentDatabaseOptions } from "../state/openclaw-agent-db-contract.js";
import { registerOpenClawAgentDatabaseAsyncResource } from "../state/openclaw-agent-db-resources.js";
import type {
  AgentDatabaseExecutionFileIdentity,
  AgentDatabaseExecutionScope,
  OpenClawAgentDatabaseExecution,
} from "../state/openclaw-agent-execution-contract.js";
import { captureOpenClawAgentDatabaseExecutionAsync } from "../state/openclaw-agent-execution.js";
import { runOpenClawAgentWorkerWrite } from "../state/openclaw-agent-write-admission.js";
import { registerOpenClawStateDatabaseAsyncResource } from "../state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { captureOpenClawStateReadContext } from "../state/openclaw-state-worker-context.js";
import { maintainTrajectoryLogs } from "./runtime-log-store.js";
import type {
  TrajectoryRuntimeRetentionInput,
  TrajectoryRuntimeRetentionPlan,
  TrajectoryRuntimeRetentionPolicy,
} from "./runtime-retention.contract.js";
import {
  trajectoryRuntimeRetentionDue,
  trajectoryRuntimeRetentionState,
} from "./runtime-retention.sqlite.js";
import { invalidateTrajectoryRuntimeWindowFacts } from "./runtime-window-facts.js";

const log = createSubsystemLogger("trajectory");
const CONFLICT_RETRY_MS = 60_000;
const DELETE_BATCH_PAUSE_MS = 100;
const MAX_DELETE_BATCHES_PER_SWEEP = 128;
const MAX_ARCHIVE_BATCHES_PER_SWEEP = 128;

export function recordTrajectoryArchiveAcknowledgement(
  identity: AgentDatabaseExecutionFileIdentity,
  acknowledgedThrough: number,
) {
  const state = trajectoryRuntimeRetentionState(identity);
  state.archiveAcknowledgedThrough = Math.max(
    state.archiveAcknowledgedThrough ?? 0,
    acknowledgedThrough,
  );
}

export function scheduleSqliteTrajectoryRuntimeRetention(params: {
  identity: AgentDatabaseExecutionFileIdentity;
  options: OpenClawAgentDatabaseOptions;
  sessionId: string;
  logs?: boolean;
  readRetentionPolicy: () => TrajectoryRuntimeRetentionPolicy;
  assertCurrent?(this: void): void;
}): Promise<void> | undefined {
  const { identity, options, readRetentionPolicy, assertCurrent: assertSourceCurrent } = params;
  const state = trajectoryRuntimeRetentionState(identity);
  if (state.pending) {
    return state.pending;
  }
  let policy: TrajectoryRuntimeRetentionPolicy;
  try {
    policy = readRetentionPolicy();
  } catch (error) {
    log.warn(`Trajectory retention deferred: ${String(error)}`);
    return undefined;
  }
  const matchesPolicy = (other: TrajectoryRuntimeRetentionPolicy | undefined) =>
    other?.trajectoryArchiveGuard === policy.trajectoryArchiveGuard &&
    other?.maxGlobalRuntimeBytes === policy.maxGlobalRuntimeBytes;
  const now = Date.now();
  const acknowledgementPending =
    policy.trajectoryArchiveGuard &&
    (state.archiveAcknowledgedThrough ?? 0) > (state.sweptAcknowledgedThrough ?? 0);
  const scanDue =
    trajectoryRuntimeRetentionDue(state, now) ||
    !matchesPolicy(state.sweptPolicy) ||
    (acknowledgementPending && state.retryAt === undefined);
  if (!scanDue && !(policy.trajectoryArchiveGuard && now >= (state.archiveRetryAt ?? Infinity))) {
    return undefined;
  }
  const { physicalIdentity } = identity;
  const retry = state.retryAt !== undefined;
  state.archiveRetryAt = policy.trajectoryArchiveGuard ? now + CONFLICT_RETRY_MS : undefined;
  if (scanDue) {
    state.sweptAt = now;
    state.retryAt = acknowledgementPending ? now + CONFLICT_RETRY_MS : undefined;
    state.sweptPolicy = { ...policy };
  }
  const controller = new AbortController();
  const lease = new Int32Array(new SharedArrayBuffer(4));
  Atomics.store(lease, 0, 1);
  controller.signal.addEventListener("abort", () => Atomics.store(lease, 0, 0), { once: true });
  let unregister: (() => void) | undefined;
  let unregisterRoot: (() => void) | undefined;
  const close = async () => {
    controller.abort();
    await state.pending;
  };
  let execution: OpenClawAgentDatabaseExecution | undefined;
  let reader: ReturnType<typeof retainSessionHistoryWorkerDatabase> | undefined;
  const cleanup = async () => {
    Atomics.store(lease, 0, 0);
    const outcomes = await Promise.allSettled([
      Promise.resolve().then(() => reader?.release()),
      Promise.resolve().then(() => execution?.release()),
    ]);
    const failures = outcomes.flatMap((outcome) =>
      outcome.status === "rejected" ? [outcome.reason] : [],
    );
    if (failures.length) {
      throw new AggregateError(failures, "Trajectory retention cleanup failed");
    }
    unregisterRoot?.();
    unregister?.();
    state.pending = undefined;
  };
  const observeFailure = (error: unknown) => {
    log.warn(`Trajectory retention cleanup failed: ${String(error)}`);
  };
  try {
    unregister = registerOpenClawAgentDatabaseAsyncResource({
      agentId: options.agentId,
      path: identity.nativeLocation,
      revoke: () => controller.abort(),
      close,
    });
    const root = captureOpenClawStateReadContext(resolveOpenClawStateSqlitePath(options.env));
    unregisterRoot = registerOpenClawStateDatabaseAsyncResource({
      admission: root.admission,
      close,
    });
    if (scanDue && !params.logs) {
      reader = retainSessionHistoryWorkerDatabase(options, sessionStoreLane);
    }
  } catch (error) {
    log.warn(`Trajectory retention deferred until the next sweep: ${String(error)}`);
    state.pending = cleanup();
    void state.pending.catch(observeFailure);
    return state.pending;
  }
  const retainedReader = reader;
  state.pending = runInDetachedAsyncContext(async () => {
    let deleted = 0;
    let deletedBytes = 0;
    let outcome = "revoked";
    let archiveLagMs: number | null = null;
    let archiveBackfillComplete: boolean | undefined;
    let headroom: number | undefined;
    const input: TrajectoryRuntimeRetentionInput = { sessionId: params.sessionId, ...policy };
    try {
      const retained = await captureOpenClawAgentDatabaseExecutionAsync(options, {
        expectedIdentity: identity,
      });
      execution = retained;
      const assertCurrent = () => {
        controller.signal.throwIfAborted();
        retained.assertCurrent();
        assertSourceCurrent?.();
      };
      await nextTurn(undefined, { signal: controller.signal });
      const assertPolicyCurrent = () => {
        if (!matchesPolicy(readRetentionPolicy())) {
          state.retryAt = Date.now();
          throw new Error(
            "Trajectory retention policy changed during sweep; retrying on the next append",
          );
        }
      };
      const execute = async <T>(operation: (worker: AgentDatabaseExecutionScope) => Promise<T>) => {
        assertCurrent();
        assertPolicyCurrent();
        const result = await runOpenClawAgentWorkerWrite(
          options,
          () =>
            retained.runExisting(
              {
                assertCurrent,
                createAdmission: (binding) => () => ({
                  nativeLocations: binding.nativeLocations,
                  admission: createSqliteWorkerOperationAdmission(
                    (request, grant) => {
                      binding.authorize(request);
                      assertCurrent();
                      assertPolicyCurrent();
                      if (!grant()) {
                        throw new Error("Trajectory retention authority expired");
                      }
                    },
                    { ...binding.attachment, trajectoryRetentionLease: lease.buffer },
                  ),
                }),
              },
              operation,
            ),
          undefined,
          controller.signal,
        );
        if (result === undefined) {
          throw new Error("Trajectory retention database disappeared before deletion");
        }
        return result;
      };
      if (params.logs) {
        const result = await maintainTrajectoryLogs(
          options,
          execute,
          () => {
            assertCurrent();
            assertPolicyCurrent();
          },
          now,
          policy,
          {
            sessionId: params.sessionId,
            invalidate: () => invalidateTrajectoryRuntimeWindowFacts(identity),
          },
        );
        deleted = result.deleted;
        deletedBytes = result.deletedBytes;
        archiveLagMs = result.status.oldestUnacknowledgedAgeMs;
        archiveBackfillComplete = result.status.backfillComplete;
        headroom = policy.trajectoryArchiveGuard ? result.headroom : undefined;
        state.sweptAcknowledgedThrough = result.status.acknowledgedThrough;
        state.retryAt = result.status.more ? Date.now() + CONFLICT_RETRY_MS : undefined;
        state.archiveRetryAt = undefined;
        outcome = result.status.more ? "backfill only" : "complete";
        return;
      }
      if (policy.trajectoryArchiveGuard) {
        for (let index = 0; index < MAX_ARCHIVE_BATCHES_PER_SWEEP; index++) {
          const progress = await execute((worker) =>
            worker.execute({ type: "trajectory.archive.advance", input: { now } }),
          );
          archiveLagMs = progress.oldestUnacknowledgedAgeMs;
          archiveBackfillComplete = progress.backfillComplete;
          if (!progress.more) {
            state.archiveRetryAt = undefined;
            break;
          }
          await pause(DELETE_BATCH_PAUSE_MS, undefined, { signal: controller.signal });
        }
      }
      if (!retainedReader) {
        outcome = "backfill only";
        return;
      }
      const sweepId = await execute((worker) =>
        worker.execute({ type: "trajectory.retention.begin", input: undefined }),
      );
      const { timeoutMs } = await readSqliteInspectionBudgetAsync(
        "read-only snapshot",
        retained.path,
      );
      assertCurrent();
      let snapshot: TrajectoryRuntimeRetentionPlan | undefined =
        await retainedReader.owner.readTrajectoryRetention(
          {
            input,
            now,
            expectedIdentity: { key: `file:${physicalIdentity}`, birthtime: identity.birthtime },
            env: options.env ?? process.env,
          },
          {
            signal: controller.signal,
            timeoutMs,
          },
        );
      const scannedAcknowledgedThrough = snapshot.archiveAcknowledgedThrough ?? 0;
      outcome = "batch limit reached";
      for (let batch = 0; batch < MAX_DELETE_BATCHES_PER_SWEEP; batch++) {
        if (batch > 0) {
          await pause(DELETE_BATCH_PAUSE_MS, undefined, { signal: controller.signal });
        }
        assertCurrent();
        const result = await execute((worker) => {
          invalidateTrajectoryRuntimeWindowFacts(identity);
          return worker.execute({
            type: "trajectory.retention.delete",
            input: { sweepId, snapshot },
          });
        });
        snapshot = undefined;
        deleted += result.deleted;
        deletedBytes += result.deletedBytes;
        headroom = result.archiveHeadroom;
        if (result.complete || result.refresh) {
          outcome = result.complete ? "complete" : "snapshot changed";
          if (result.refresh && !retry) {
            state.retryAt = Date.now() + CONFLICT_RETRY_MS;
          }
          break;
        }
      }
      if (outcome !== "snapshot changed") {
        state.sweptAcknowledgedThrough = scannedAcknowledgedThrough;
        state.retryAt = undefined;
      }
    } catch (error) {
      outcome = controller.signal.aborted ? "revoked" : `deferred: ${String(error)}`;
    } finally {
      if (state.archiveRetryAt !== undefined) {
        state.archiveRetryAt = Date.now() + CONFLICT_RETRY_MS;
      }
      const summary = `Trajectory retention for agent ${options.agentId}: ${outcome}; deleted ${deleted} runs (${deletedBytes} logical bytes)`;
      const archive = input.trajectoryArchiveGuard
        ? `; archive lag ms=${archiveLagMs ?? "none"}, backfill complete=${archiveBackfillComplete ?? "unknown"}, logical headroom bytes=${headroom ?? "unknown"}`
        : "";
      if (outcome.startsWith("deferred:") || (headroom !== undefined && headroom < 0)) {
        log.warn(summary + archive);
      } else {
        log.info(summary + archive);
      }
      await cleanup();
    }
  });
  void state.pending.catch(observeFailure);
  return state.pending;
}
