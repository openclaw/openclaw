import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { VERSION } from "../version.js";
import { settleWithCleanup } from "./error-graph-internal.js";
import type { SchemaVersions } from "./update-candidate-check-early-release.js";

export type RecoveryPlan = {
  supervisor: "systemd" | "launchd";
  unit: string;
  domain?: string;
  log?: string;
  follow: string;
  checkout: string;
  branch: string;
  target: string;
  release: string;
  prefix: string;
  stateDir: string;
  serviceFile: string;
  definitionFiles: string[];
  legacyLink: string | null;
  enabled: string;
  schema: SchemaVersions;
  fromVersion: string;
  driver: { pid: number; start: string };
  plannedAt: number;
};

export type RecoveryOutcome = {
  plan: RecoveryPlan;
  runId?: string;
  status: "succeeded" | "failed";
  reason: string;
  detail: string;
  nextAction?: string;
  downtimeMs?: number;
};

const LOCK_DEADLINE_MS = 3 * 60 * 60_000;

export async function recordOutcome(outcome: RecoveryOutcome) {
  const { finishUpdateRunAsync, recordUpdateRunStepAsync } =
    await import("./update-run-write.async.js");
  const { runId, lock } =
    outcome.runId === undefined
      ? await openHeldRun(outcome.plan)
      : { runId: outcome.runId, lock: undefined };
  await settleWithCleanup(
    settleWithCleanup(
      recordUpdateRunStepAsync(runId, {
        step: "early-release-recovery",
        status: outcome.status === "succeeded" ? "completed" : "failed",
        endedAtMs: Date.now(),
        detail: outcome.detail,
      }),
      async () => {
        await finishUpdateRunAsync(runId, {
          status: outcome.status,
          reason: outcome.reason,
          ...(outcome.nextAction ? { nextAction: outcome.nextAction } : {}),
          ...(outcome.status === "succeeded"
            ? { after: { version: VERSION, sha: outcome.plan.target } }
            : {}),
          ...(outcome.downtimeMs === undefined ? {} : { downtimeMs: outcome.downtimeMs }),
        });
      },
      "Recovery detail and outcome recording both failed",
    ),
    async () => {
      if (lock?.acquired) {
        await lock.release();
      }
    },
    "Recovery recording and lock release both failed",
  );
}

async function openRun(plan: RecoveryPlan): Promise<string> {
  const [{ createUpdateRunAsync }, { getUpdateRunStatusAsync }] = await Promise.all([
    import("./update-run-write.async.js"),
    import("./update-run-reader.js"),
  ]);
  const { lastRun } = await getUpdateRunStatusAsync();
  const target = { kind: "git" as const, version: VERSION, sha: plan.target };
  const run = await createUpdateRunAsync({
    trigger: lastRun && lastRun.createdAtMs <= plan.plannedAt ? lastRun.trigger : "cli",
    target,
    before: { version: plan.fromVersion },
  });
  return run.runId;
}

async function openHeldRun(plan: RecoveryPlan) {
  const [{ finishUpdateRunAsync }, store] = await Promise.all([
    import("./update-run-write.async.js"),
    import("../update/store.js"),
  ]);
  const runId = await openRun(plan);
  let lock: Awaited<ReturnType<typeof store.acquireUpdateLock>> | undefined;
  try {
    lock = await store.acquireUpdateLock({
      runId,
      deadlineMs: resolveTimeoutMs("infra.lock-deadline", LOCK_DEADLINE_MS),
    });
    if (lock.acquired && lock.reclaimedRunId) {
      await finishUpdateRunAsync(lock.reclaimedRunId, { status: "failed", reason: "interrupted" });
    }
    return { runId, lock };
  } catch (error) {
    try {
      await settleWithCleanup(
        finishUpdateRunAsync(runId, { status: "failed", reason: "early-release-recovery-error" }),
        async () => {
          if (lock?.acquired) {
            await lock.release();
          }
        },
        "Recovery outcome and lock release both failed",
      );
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        `Recovery startup failed (${String(error)})`,
        {
          cause: cleanupError,
        },
      );
    }
    throw error;
  }
}

export async function holdUpdateLock(plan: RecoveryPlan) {
  const { runId, lock } = await openHeldRun(plan);
  if (!lock.acquired) {
    const { finishUpdateRunAsync } = await import("./update-run-write.async.js");
    await finishUpdateRunAsync(runId, { status: "skipped", reason: "update-running" });
    return null;
  }
  return { runId, release: lock.release };
}
