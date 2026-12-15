import { setImmediate as nextTurn } from "node:timers/promises";
import { createSessionWorkerExecutionSource } from "../config/sessions/session-worker-execution-source.js";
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
import type { TrajectoryRuntimeRetentionPolicy } from "./runtime-retention.contract.js";
import { invalidateTrajectoryRuntimeWindowFacts } from "./runtime-window-facts.js";

const log = createSubsystemLogger("trajectory");
const CONFLICT_RETRY_MS = 60_000;
const SWEEP_INTERVAL_MS = 60 * 60 * 1_000;
type RetentionState = {
  sweptAt?: number;
  retryAt?: number;
  archiveRetryAt?: number;
  sweptPolicy?: TrajectoryRuntimeRetentionPolicy;
  archiveAcknowledgedThrough?: number;
  sweptAcknowledgedThrough?: number;
  pending?: Promise<void>;
};
const states = new WeakMap<AgentDatabaseExecutionFileIdentity, RetentionState>();

function trajectoryRuntimeRetentionState(owner: AgentDatabaseExecutionFileIdentity) {
  let state = states.get(owner);
  if (!state) {
    state = {};
    states.set(owner, state);
  }
  return state;
}

function observeCleanupFailure(pending: Promise<void>) {
  runInDetachedAsyncContext(() => {
    void pending.catch((error: unknown) => {
      log.warn(`Trajectory retention cleanup failed: ${String(error)}`);
    });
  });
}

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
    other?.maxGlobalRuntimeBytes === policy.maxGlobalRuntimeBytes &&
    other?.maxAgeMs === policy.maxAgeMs;
  const now = Date.now();
  const acknowledgementPending =
    policy.trajectoryArchiveGuard &&
    (state.archiveAcknowledgedThrough ?? 0) > (state.sweptAcknowledgedThrough ?? 0);
  const scanDue =
    state.sweptAt === undefined ||
    now < state.sweptAt ||
    now >= (state.retryAt ?? state.sweptAt + SWEEP_INTERVAL_MS) ||
    !matchesPolicy(state.sweptPolicy) ||
    (acknowledgementPending && state.retryAt === undefined);
  if (!scanDue && !(policy.trajectoryArchiveGuard && now >= (state.archiveRetryAt ?? Infinity))) {
    return undefined;
  }
  // New acknowledgements free more runs, so that sweep may retry again.
  const retry = state.retryAt !== undefined && !acknowledgementPending;
  state.archiveRetryAt = policy.trajectoryArchiveGuard ? now + CONFLICT_RETRY_MS : undefined;
  if (scanDue) {
    state.sweptAt = now;
    state.retryAt = acknowledgementPending ? now + CONFLICT_RETRY_MS : undefined;
    state.sweptPolicy = { ...policy };
  }
  const controller = new AbortController();
  let unregister: (() => void) | undefined;
  let unregisterRoot: (() => void) | undefined;
  const close = async () => {
    controller.abort();
    await state.pending;
  };
  let execution: OpenClawAgentDatabaseExecution | undefined;
  const cleanup = async () => {
    await execution?.release();
    unregisterRoot?.();
    unregister?.();
    state.pending = undefined;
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
  } catch (error) {
    log.warn(`Trajectory retention deferred until the next sweep: ${String(error)}`);
    state.pending = cleanup();
    observeCleanupFailure(state.pending);
    return state.pending;
  }
  state.pending = runInDetachedAsyncContext(async () => {
    let deleted = 0;
    let deletedBytes = 0;
    let outcome = "revoked";
    let archiveLagMs: number | null = null;
    let archiveBackfillComplete: boolean | undefined;
    let headroom: number | undefined;
    try {
      const retained = await captureOpenClawAgentDatabaseExecutionAsync(options, {
        expectedIdentity: identity,
      });
      execution = retained;
      await nextTurn(undefined, { signal: controller.signal });
      const assertCurrent = () => {
        controller.signal.throwIfAborted();
        retained.assertCurrent();
        assertSourceCurrent?.();
        if (!matchesPolicy(readRetentionPolicy())) {
          state.retryAt = Date.now();
          throw new Error(
            "Trajectory retention policy changed during sweep; retrying on the next append",
          );
        }
      };
      const source = createSessionWorkerExecutionSource(
        assertCurrent,
        "Trajectory retention authority expired",
      );
      const execute = async <T>(operation: (worker: AgentDatabaseExecutionScope) => Promise<T>) => {
        assertCurrent();
        const result = await runOpenClawAgentWorkerWrite(
          options,
          () => retained.runExisting(source, operation),
          undefined,
          controller.signal,
        );
        if (result === undefined) {
          throw new Error("Trajectory retention database disappeared before deletion");
        }
        return result;
      };
      const result = await maintainTrajectoryLogs(
        options,
        execute,
        assertCurrent,
        now,
        policy,
        scanDue
          ? {
              sessionId: params.sessionId,
              invalidate: () => invalidateTrajectoryRuntimeWindowFacts(identity),
            }
          : undefined,
        retained,
      );
      deleted = result.deleted;
      deletedBytes = result.deletedBytes;
      archiveLagMs = result.status.oldestUnacknowledgedAgeMs;
      archiveBackfillComplete = result.status.backfillComplete;
      headroom = policy.trajectoryArchiveGuard ? result.headroom : undefined;
      if (scanDue) {
        state.sweptAcknowledgedThrough = result.status.acknowledgedThrough;
        // An archive export acknowledges for up to an hour; space its sweeps out.
        const acknowledgedDuringSweep =
          policy.trajectoryArchiveGuard &&
          (state.archiveAcknowledgedThrough ?? 0) > result.status.acknowledgedThrough;
        state.retryAt =
          acknowledgedDuringSweep || (result.refresh && !retry)
            ? Date.now() + CONFLICT_RETRY_MS
            : undefined;
      }
      if (!result.status.more) {
        state.archiveRetryAt = undefined;
      }
      outcome = !scanDue ? "backfill only" : result.refresh ? "more to remove" : "complete";
    } catch (error) {
      outcome = controller.signal.aborted ? "revoked" : `deferred: ${String(error)}`;
    } finally {
      if (state.archiveRetryAt !== undefined) {
        state.archiveRetryAt = Date.now() + CONFLICT_RETRY_MS;
      }
      const summary = `Trajectory retention for agent ${options.agentId}: ${outcome}; deleted ${deleted} runs (${deletedBytes} logical bytes)`;
      const archive = policy.trajectoryArchiveGuard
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
  observeCleanupFailure(state.pending);
  return state.pending;
}
