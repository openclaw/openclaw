import { setImmediate as yieldToGateway } from "node:timers/promises";

export type TranscriptIndexProgress = {
  hasMore: boolean;
  traversalComplete: boolean;
  foundPendingInBatch?: true;
  traversal?: { schemaVersion: number; completedTraversals: number };
};

export async function drainTranscriptIndexStatus<Status extends TranscriptIndexProgress>(
  maintain: () => Promise<Status>,
  previousTraversal?: TranscriptIndexProgress["traversal"],
): Promise<Status> {
  let traversal = previousTraversal;
  for (let batch = 0; ; batch++) {
    const result = await maintain();
    const completedElsewhere =
      result.traversal &&
      traversal &&
      result.traversal.schemaVersion === traversal.schemaVersion &&
      result.traversal.completedTraversals > traversal.completedTraversals;
    traversal = result.traversal;
    if (completedElsewhere) {
      return { ...result, traversalComplete: true };
    }
    if (result.foundPendingInBatch || !result.hasMore || result.traversalComplete || batch === 31) {
      return result;
    }
    await yieldToGateway();
  }
}
