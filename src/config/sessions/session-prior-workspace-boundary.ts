import type { InternalSessionEntry } from "./types.js";

export type PriorWorkspaceRewriteRows = {
  previous: readonly { id: string | null; seq: number }[];
  next: readonly { id: string | null; seq: number; message: boolean }[];
  unchangedBeforeSeq: number;
};

type WorkspaceBoundary = NonNullable<InternalSessionEntry["priorWorkspace"]>["through"];

/** Never a real transcript generation, so readers of `priorWorkspace` refuse old file links. */
export const SWITCHED_WORKSPACE_GENERATION = "switched-projects";

/** True when earlier messages of this conversation were written in the general workspace. */
export function hasSessionWorkspaceOrigin(entry: InternalSessionEntry): boolean {
  return entry.pastCheckouts?.length
    ? entry.pastCheckouts.some((past) => !past.worktreeId)
    : Boolean(entry.priorWorkspace);
}

export function hasSessionWorkspaceBoundaries(entry: InternalSessionEntry): boolean {
  return Boolean(entry.priorWorkspace || entry.pastCheckouts?.length);
}

/** Applies one transcript change to every recorded workspace boundary of the session. */
function updateSessionWorkspaceBoundaries(
  entry: InternalSessionEntry,
  update: (through: WorkspaceBoundary) => WorkspaceBoundary,
): InternalSessionEntry {
  const prior = entry.priorWorkspace;
  const priorThrough =
    prior && prior.sessionId === entry.sessionId && prior.worktreeId === entry.worktree?.id
      ? update(prior.through)
      : prior?.through;
  let pastChanged = false;
  const pastCheckouts = entry.pastCheckouts?.map((past) => {
    if (past.sessionId !== entry.sessionId) {
      return past;
    }
    const through = update(past.through);
    if (through === past.through) {
      return past;
    }
    pastChanged = true;
    return { ...past, through };
  });
  const priorChanged = prior && priorThrough && priorThrough !== prior.through;
  if (!priorChanged && !pastChanged) {
    return entry;
  }
  return {
    ...entry,
    ...(priorChanged ? { priorWorkspace: { ...prior, through: priorThrough } } : {}),
    ...(pastChanged ? { pastCheckouts } : {}),
  };
}

export function rewriteSessionPriorWorkspaceBoundary(
  entry: InternalSessionEntry,
  previousGeneration: string | null,
  generation: string | null,
  rows?: PriorWorkspaceRewriteRows,
): InternalSessionEntry {
  return updateSessionWorkspaceBoundaries(entry, (through) => {
    if (through.generation !== previousGeneration) {
      return through;
    }
    let maxSeq = through.maxSeq;
    if (rows && maxSeq !== null) {
      const previousMaxSeq = maxSeq;
      const originalIds = new Set(
        rows.previous.flatMap((row) =>
          row.id !== null && row.seq <= previousMaxSeq ? [row.id] : [],
        ),
      );
      maxSeq = Math.min(maxSeq, rows.unchangedBeforeSeq - 1);
      let reachedCurrentWorkspace = false;
      for (const row of rows.next) {
        if (!row.message) {
          continue;
        }
        if (row.id !== null && originalIds.has(row.id)) {
          if (reachedCurrentWorkspace) {
            return through;
          }
          maxSeq = row.seq;
        } else {
          reachedCurrentWorkspace = true;
        }
      }
      if (maxSeq < 0) {
        maxSeq = null;
      }
    }
    return { generation, maxSeq };
  });
}

export function appendSessionPriorWorkspaceCopies(
  entry: InternalSessionEntry,
  generation: string | null,
  copies: readonly { sourceSeq: number; seq: number }[],
): InternalSessionEntry {
  return updateSessionWorkspaceBoundaries(entry, (through) => {
    const original = through.maxSeq;
    if (original === null || through.generation !== generation) {
      return through;
    }
    let maxSeq = original;
    for (const copy of copies) {
      if (copy.sourceSeq <= original) {
        maxSeq = Math.max(maxSeq, copy.seq);
      }
    }
    return maxSeq === original ? through : { generation, maxSeq };
  });
}
