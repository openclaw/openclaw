import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { executeOpenClawStateWorker } from "../../state/openclaw-state-worker-store.js";
import type { WorkshopChange } from "./changes.kernel.js";

export const WORKSHOP_CHANGES_MAX_LIMIT = 500;

export async function readWorkshopActivity(
  agentId: string,
  skillName: string,
): Promise<number | null> {
  return await executeOpenClawStateWorker(captureOpenClawStateWorkerContext(), {
    type: "skills.workshop.activity.read",
    input: { agentId, skillName },
  });
}

export async function recordWorkshopChange(change: WorkshopChange): Promise<void> {
  await executeOpenClawStateWorker(captureOpenClawStateWorkerContext(), {
    type: "skills.workshop.changes.record",
    input: change,
  });
}

export async function listWorkshopChanges(
  agentId: string,
  options: { limit?: number; beforeMs?: number; runId?: string } = {},
): Promise<WorkshopChange[]> {
  return await executeOpenClawStateWorker(captureOpenClawStateWorkerContext(), {
    type: "skills.workshop.changes.list",
    input: {
      agentId,
      beforeMs: options.beforeMs,
      runId: options.runId,
      limit: Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), WORKSHOP_CHANGES_MAX_LIMIT),
    },
  });
}
