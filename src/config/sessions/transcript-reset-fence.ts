export type TranscriptResetAncestor = { parentId: string | null; isReset: boolean };

type Descendants = { has(id: string): boolean; add(id: string): void; clear(): void };

export function createTranscriptResetFence(
  readAncestor: (id: string) => TranscriptResetAncestor | undefined,
  descendants: Descendants,
) {
  let resetId: string | undefined;
  let needsAncestry = false;
  const reopenedResetIds = new Set<string>();

  const selectFence = (selected: string | undefined) => {
    if (selected !== resetId) {
      resetId = selected;
      descendants.clear();
      if (selected !== undefined) {
        descendants.add(selected);
      }
    }
  };

  const selectLeaf = (targetId: string | null) => {
    if (reopenedResetIds.size === 0) {
      return;
    }
    const seen = new Set<string>();
    for (let id = targetId; id !== null && !seen.has(id);) {
      seen.add(id);
      const ancestor = readAncestor(id);
      if (ancestor?.isReset) {
        selectFence(id);
        needsAncestry = true;
        return;
      }
      id = ancestor?.parentId ?? null;
    }
    selectFence(undefined);
    needsAncestry = false;
  };

  return {
    reopenedResetIds,
    reset(id?: string) {
      reopenedResetIds.clear();
      resetId = id;
      descendants.clear();
      if (id !== undefined) {
        descendants.add(id);
      }
      needsAncestry = false;
    },
    recordChild(id: string, parentId: string | null) {
      if (parentId !== null && descendants.has(parentId)) {
        descendants.add(id);
      }
    },
    crosses(targetId: string | null) {
      if (resetId === undefined) {
        return false;
      }
      if (targetId === null) {
        return true;
      }
      if (descendants.has(targetId)) {
        return false;
      }
      if (needsAncestry) {
        const seen = new Set<string>();
        for (let id: string | null = targetId; id !== null && !seen.has(id);) {
          if (descendants.has(id)) {
            for (const child of seen) {
              descendants.add(child);
            }
            return false;
          }
          seen.add(id);
          id = readAncestor(id)?.parentId ?? null;
        }
      }
      return true;
    },
    authorizeLeaf(targetId: string | null, undoResetId: unknown) {
      if (
        resetId !== undefined &&
        undoResetId === resetId &&
        targetId !== null &&
        (targetId === readAncestor(resetId)?.parentId || reopenedResetIds.has(resetId))
      ) {
        reopenedResetIds.add(resetId);
        selectLeaf(targetId);
      }
    },
    selectLeaf,
  };
}
