import { setImmediate as nextTurn } from "node:timers/promises";
import type {
  createSessionTranscriptFactsBackfill,
  SessionTranscriptFactsBackfill,
} from "../config/sessions/session-transcript-facts-backfill.js";
import {
  runSessionStartupMigration,
  type SessionStartupMigrationLogger,
} from "../config/sessions/startup-migration-runtime.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { GatewayScheduler } from "../infra/gateway-scheduler.js";
import { getSqliteDatabaseAdmissionSourceForPath } from "../infra/sqlite-database-admission.js";
import { assertExistingDatabaseIdentity } from "../infra/sqlite-worker-identity.js";
import { getCommandLaneSnapshot } from "../process/command-queue.js";
import { CommandLane } from "../process/lanes.js";
import { captureAgentDatabaseAdmission } from "../state/agent-database-admission.js";
import type { OpenClawAgentDatabaseOptions } from "../state/openclaw-agent-db-contract.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { captureOpenClawStateReadContext } from "../state/openclaw-state-worker-context.js";
import { scheduleGatewayIdleTask } from "./server-idle-task.js";
import { measureStartup, type GatewayStartupTrace } from "./server-startup-trace.js";

export type PreparedStartupSessionDatabase = {
  database: OpenClawAgentDatabaseOptions & { path: string };
  assertCurrent: () => void;
  backfillSource: Pick<
    Parameters<typeof createSessionTranscriptFactsBackfill>[0],
    "assertCurrent" | "readCustody"
  >;
};

export type GatewaySessionFactsBackfillScheduler = (
  databases: readonly PreparedStartupSessionDatabase[],
) => void;

/** Normal and deferred admission share one pass per physical database per Gateway. */
export function createGatewaySessionFactsBackfillScheduler(params: {
  scheduler: GatewayScheduler;
  signal: AbortSignal;
  waitForReady?: () => Promise<void>;
  log: SessionStartupMigrationLogger;
}): GatewaySessionFactsBackfillScheduler {
  const scheduled = new Set<string>();
  return (databases) => {
    for (const { database, backfillSource } of databases) {
      if (scheduled.has(database.path)) {
        continue;
      }
      // Same-ID jobs replace queued ticks, but cannot replace an already running pass.
      scheduled.add(database.path);
      let complete = false;
      let delayMs = 250;
      let backfill: SessionTranscriptFactsBackfill | undefined;
      let deferrals = 0;
      scheduleGatewayIdleTask({
        id: `maintenance:transcript-facts:${database.path}`,
        scheduler: params.scheduler,
        delayMs: 250,
        repeatDelayMs: () => delayMs,
        retryDelayMs: 1_000,
        waitForReady: params.waitForReady,
        isClosing: () => complete || params.signal.aborted,
        // Resumed turns stay active in this lane for hours; only recovery work still
        // waiting for a slot defers the pass. Record a long wait instead of parking silently.
        isBusy: () => {
          const queued = getCommandLaneSnapshot(CommandLane.RestartRecovery).queuedCount;
          if (queued === 0) {
            deferrals = 0;
            return false;
          }
          if (++deferrals === 60) {
            params.log.info(
              `session: transcript facts backfill waiting for ${queued} queued restart-recovery turn(s)`,
            );
          }
          return true;
        },
        log: params.log,
        errorMessage: "Transcript facts backfill failed",
        run: async (signal) => {
          signal.throwIfAborted();
          params.signal.throwIfAborted();
          backfillSource.assertCurrent();
          if (!backfill) {
            const { createSessionTranscriptFactsBackfill } =
              await import("../config/sessions/session-transcript-facts-backfill.js");
            backfill = createSessionTranscriptFactsBackfill({
              database,
              ...backfillSource,
              signal: AbortSignal.any([signal, params.signal]),
              log: params.log,
            });
          }
          // Foreground arrivals can wait for the publication, including preparation/reply.
          // An indivisible cold read can exceed the native budget; pacing limits average duty.
          ({ complete, delayMs } = await backfill.runBatch());
          if (complete) {
            backfill = undefined;
          }
        },
      });
    }
  };
}

/** Normalize legacy outcomes before readiness; retain admitted stores for later transcript repair. */
export async function prepareGatewayStartupSessions(params: {
  cfg: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  agentIds?: ReadonlySet<string>;
  assertCurrent?: () => void;
  log: SessionStartupMigrationLogger;
}): Promise<PreparedStartupSessionDatabase[]> {
  const databases: PreparedStartupSessionDatabase[] = [];
  await runSessionStartupMigration({
    ...params,
    handoffDatabase: async (database) => {
      params.assertCurrent?.();
      const source = getSqliteDatabaseAdmissionSourceForPath(
        resolveOpenClawAgentSqlitePath(database),
      );
      if (!source) {
        throw new Error("Startup session database admission was not retained");
      }
      const identity = { ...source.identity, canonicalPath: source.canonicalPath };
      const state = captureOpenClawStateReadContext(resolveOpenClawStateSqlitePath(database.env));
      const assertAdmitted = captureAgentDatabaseAdmission(database.agentId, { env: database.env });
      const assertCurrent = () => {
        state.admission.assertCurrent();
        assertAdmitted();
      };
      databases.push({
        database: { ...database, path: identity.canonicalPath },
        assertCurrent: () => {
          assertCurrent();
          assertExistingDatabaseIdentity(identity.canonicalPath, identity.key, identity.birthtime);
        },
        backfillSource: {
          assertCurrent,
          readCustody: [
            {
              sourcePath: identity.canonicalPath,
              candidates: [
                { path: identity.canonicalPath, physicalPath: identity.canonicalPath, identity },
              ],
            },
          ],
        },
      });
    },
  });
  return databases;
}

/** Repair admitted startup targets without rediscovering stores or repeating admission. */
export async function runGatewaySessionStartupMaintenance(params: {
  databases: readonly PreparedStartupSessionDatabase[];
  assertCurrent?: () => void;
  signal?: AbortSignal;
  log: SessionStartupMigrationLogger;
  startupTrace?: GatewayStartupTrace;
  /**
   * Opt-in durable goal waits. When enabled, every admitted store is scanned for
   * persisted waits so a restart re-arms their timers and wakes a missed
   * deadline; with the switch off (default) the pass is skipped entirely.
   */
  goalWait?: { enabled: boolean };
}): Promise<void> {
  let reconcile:
    | typeof import("../config/sessions/session-transcript-reconcile.js").reconcileSessionTranscriptIndexes
    | undefined;
  let reconciledSessions = 0;
  // One worker-backed repair at a time leaves admission and foreground writers capacity.
  for (const { database, assertCurrent: assertDatabaseCurrent } of params.databases) {
    await nextTurn();
    const assertCurrent = () => {
      params.signal?.throwIfAborted();
      params.assertCurrent?.();
      assertDatabaseCurrent();
    };
    assertCurrent();
    const result = await measureStartup(
      params.startupTrace,
      "startup.maintenance.session-transcripts",
      async () => {
        reconcile ??= (await import("../config/sessions/session-transcript-reconcile.js"))
          .reconcileSessionTranscriptIndexes;
        assertCurrent();
        return reconcile({ ...database, assertCurrent, signal: params.signal });
      },
    );
    assertCurrent();
    reconciledSessions += result.reconciledSessions;
  }
  if (reconciledSessions > 0) {
    params.log.info(`session: rebuilt ${reconciledSessions} transcript projection(s)`);
  }
  if (params.goalWait?.enabled) {
    // The process timer for a persisted goal wait does not survive a restart; this
    // pass is the production reconciler that re-arms it (or wakes a missed deadline).
    const { reconcileGoalWaitsForStore } = await import("../auto-reply/reply/goal-wait-startup.js");
    let pending = 0;
    let woke = 0;
    for (const { database, assertCurrent: assertDatabaseCurrent } of params.databases) {
      await nextTurn();
      const assertCurrent = () => {
        params.signal?.throwIfAborted();
        params.assertCurrent?.();
        assertDatabaseCurrent();
      };
      assertCurrent();
      const result = await measureStartup(
        params.startupTrace,
        "startup.maintenance.goal-waits",
        () =>
          reconcileGoalWaitsForStore({
            storePath: database.path,
            agentId: database.agentId,
            enabled: true,
          }),
      );
      assertCurrent();
      pending += result.pending;
      woke += result.woke;
    }
    if (pending > 0 || woke > 0) {
      params.log.info(
        `goal: reconciled ${pending + woke} persisted wait(s) at startup (${woke} woken)`,
      );
    }
  }
}
