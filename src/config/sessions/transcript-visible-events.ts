import {
  scanSessionTranscriptTree,
  selectSessionTranscriptTreePathNodes,
} from "./transcript-tree.js";

type VisibleTranscriptEventEntry<T> = {
  event: T;
  parentId: string | null;
  seq: number;
};

export function selectVisibleTranscriptEventEntries<T>(
  events: readonly T[],
): VisibleTranscriptEventEntry<T>[] {
  const tree = scanSessionTranscriptTree(events);
  const visiblePath = selectSessionTranscriptTreePathNodes(tree, tree.leafId);
  if (visiblePath.length > 0) {
    return visiblePath.map((node) => ({
      event: node.entry,
      parentId: node.parentId,
      seq: node.index + 1,
    }));
  }
  return tree.hasLeafControl
    ? []
    : events.map((event, index) => ({ event, parentId: null, seq: index + 1 }));
}

export function selectVisibleTranscriptEvents<T>(events: readonly T[]): T[] {
  return selectVisibleTranscriptEventEntries(events).map((entry) => entry.event);
}
