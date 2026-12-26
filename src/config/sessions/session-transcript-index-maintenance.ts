import { setImmediate as yieldToGateway } from "node:timers/promises";

export type TranscriptIndexProgress = {
  hasMore: boolean;
  traversalComplete: boolean;
  foundPendingInBatch?: true;
  traversal?: {
    schemaVersion: number;
    completedTraversals: number;
    /** Where an unfinished traversal continues. */
    position?: { after: string; siblingWriteRevision: number };
  };
};

export type TranscriptIndexScanPage = { sessionIds: string[]; through: string; end: boolean };

/** Read-only findings for one stretch of a traversal; the writer rechecks every listed session. */
export type TranscriptIndexScan = TranscriptIndexScanPage & {
  from: {
    schemaVersion: number;
    completedTraversals: number;
    after: string;
    siblingWriteRevision: number;
  };
};

export type TranscriptIndexBacklogRequest = { previous: TranscriptIndexProgress["traversal"] };
export type TranscriptIndexScanRequest = { scan?: TranscriptIndexScan };

/** SQLite's order for session IDs: by UTF-8 bytes. */
export function compareTranscriptSessionIds(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

/** Starts a scan at the writer's cursor, keeping what the writer has not yet used of the last one. */
export function resumeTranscriptIndexScan(
  previous: TranscriptIndexScan | undefined,
  traversal: TranscriptIndexProgress["traversal"],
): TranscriptIndexScan | undefined {
  if (!traversal?.position) {
    return undefined;
  }
  const { position, schemaVersion, completedTraversals } = traversal;
  const from = { schemaVersion, completedTraversals, ...position };
  if (
    previous?.from.schemaVersion === schemaVersion &&
    previous.from.completedTraversals === completedTraversals &&
    previous.from.siblingWriteRevision === position.siblingWriteRevision
  ) {
    const passed = compareTranscriptSessionIds(position.after, previous.through) >= 0;
    if (!passed || previous.end) {
      return {
        from,
        sessionIds: previous.sessionIds.filter(
          (sessionId) => compareTranscriptSessionIds(sessionId, position.after) > 0,
        ),
        through: passed ? position.after : previous.through,
        end: previous.end,
      };
    }
  }
  return { from, sessionIds: [], through: position.after, end: false };
}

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
