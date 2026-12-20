import { setImmediate as yieldToGateway } from "node:timers/promises";

export type TranscriptIndexProgress = {
  hasMore: boolean;
  traversalComplete: boolean;
  foundPendingInBatch?: true;
  traversal?: { schemaVersion: number; completedTraversals: number };
};

export type TranscriptIndexBacklogRequest = { previous: TranscriptIndexProgress["traversal"] };

export function didTranscriptIndexTraversalAdvance(
  previous: TranscriptIndexProgress["traversal"],
  current: TranscriptIndexProgress["traversal"],
): boolean {
  return (
    previous !== undefined &&
    current !== undefined &&
    current.schemaVersion === previous.schemaVersion &&
    current.completedTraversals > previous.completedTraversals
  );
}

export async function drainTranscriptIndexStatus<Status extends TranscriptIndexProgress>(
  maintain: () => Promise<Status>,
  previousTraversal?: TranscriptIndexProgress["traversal"],
): Promise<Status> {
  let traversal = previousTraversal;
  for (let batch = 0; ; batch++) {
    const result = await maintain();
    const completedElsewhere = didTranscriptIndexTraversalAdvance(traversal, result.traversal);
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
