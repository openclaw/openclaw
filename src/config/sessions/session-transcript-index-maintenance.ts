import { setImmediate as yieldToGateway } from "node:timers/promises";

export type TranscriptIndexProgress = {
  hasMore: boolean;
  traversalComplete: boolean;
  /** A readiness check classified pending work in its current transaction. */
  foundPendingInBatch?: true;
  /** Clean fast receipts need no traversal history. */
  traversal?: { schemaVersion: number; completedTraversals: number };
};

/** Bound one pass even when foreign commits keep restarting admission. */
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
    // Schema changes and native-owner counter resets start a fresh observation window.
    traversal = result.traversal;
    if (completedElsewhere) {
      return { ...result, traversalComplete: true };
    }
    // At most 4,096 candidates per pass; the existing reconcile cadence resumes the cursor.
    if (result.foundPendingInBatch || !result.hasMore || result.traversalComplete || batch === 31) {
      return result;
    }
    await yieldToGateway();
  }
}
