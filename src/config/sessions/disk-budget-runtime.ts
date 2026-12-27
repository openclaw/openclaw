import path from "node:path";
import { resolveRuntimeProcessEntrypointUrl } from "../../infra/runtime-process-url.js";
import { WorkerTaskPool } from "../../infra/worker-task-pool.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { registerOpenClawAgentDatabaseReadCandidateResource } from "../../state/openclaw-agent-db-resources.js";
import type { SessionPhysicalDiskUsage } from "./disk-budget-files.js";
import { captureSessionStoreReadCandidates } from "./session-store-target-inventory.js";

const measurements = resolveGlobalSingleton<{
  pool: WorkerTaskPool<string, SessionPhysicalDiskUsage>;
  pending: Set<Promise<SessionPhysicalDiskUsage>>;
  draining?: Promise<void>;
}>(
  Symbol.for("openclaw.sessionDiskBudgetWorkers"),
  () => ({
    pool: new WorkerTaskPool<string, SessionPhysicalDiskUsage>({
      workerUrl: resolveRuntimeProcessEntrypointUrl("sessionDiskBudget"),
      workerClass: "reader",
    }),
    pending: new Set<Promise<SessionPhysicalDiskUsage>>(),
  }),
  () => drainSessionDiskBudgetWorkers(),
);

export function drainSessionDiskBudgetWorkers(): Promise<void> {
  return (measurements.draining ??= Promise.resolve()
    .then(async () => {
      while (measurements.pending.size > 0) {
        await Promise.allSettled(measurements.pending);
      }
      await measurements.pool.rotate();
    })
    .finally(() => {
      measurements.draining = undefined;
    }));
}

export async function measureSessionPhysicalDiskUsage(
  storePath: string,
): Promise<SessionPhysicalDiskUsage> {
  const releases: Array<() => void> = [];
  let pending: Promise<SessionPhysicalDiskUsage> | undefined;
  const close = async () => {
    try {
      await pending;
    } catch {
      await measurements.pool.retryFailedRetirements();
    }
    releases.splice(0).forEach((release) => release());
  };
  try {
    for (const candidate of captureSessionStoreReadCandidates(storePath)) {
      for (const pathname of new Set([candidate.path, candidate.physicalPath])) {
        releases.push(
          registerOpenClawAgentDatabaseReadCandidateResource({
            path: pathname,
            scope: candidate.scope,
            revoke: () => {},
            close,
          }),
        );
      }
    }
    pending = measurements.pool.run(path.resolve(storePath), {});
    measurements.pending.add(pending);
    return await pending;
  } finally {
    if (pending) {
      measurements.pending.delete(pending);
    }
    await close();
  }
}
