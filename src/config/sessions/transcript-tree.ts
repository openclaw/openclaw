// Transcript tree helpers keep append-only leaf controls consistent across readers.
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { readNonBlankString as readNonEmptyString } from "@openclaw/normalization-core/string-coerce";
import {
  createTranscriptResetFence,
  type TranscriptResetAncestor,
} from "./transcript-reset-fence.js";

type TranscriptRecord = Record<string, unknown>;

type SessionTranscriptTreeEntry = {
  id: string;
  parentId: string | null;
  leafId: string | null | undefined;
  appendParentId: string | null;
  appendMode?: "side";
};

export type SessionTranscriptTreeNode<T> = SessionTranscriptTreeEntry & {
  entry: T;
  index: number;
  /**
   * For a leaf control: the canonical active leaf this control displaced.
   *
   * The scan resolves navigation in file order, so only it knows which branch was
   * current when a control arrived. A control's raw `parentId` is the physical
   * append cursor, which side appends and plugin rows move off the active branch.
   */
  displacedLeafId?: string | null;
};

export type SessionTranscriptTree<T> = {
  nodes: SessionTranscriptTreeNode<T>[];
  byId: Map<string, SessionTranscriptTreeNode<T>>;
  leafId: string | null;
  appendParentId: string | null;
  hasLeafControl: boolean;
  hasLeafUpdate: boolean;
  hasExplicitLeafUpdate: boolean;
  hasInvalidLeafControl: boolean;
  reopenedResetIds: ReadonlySet<string>;
};

function isCanonicalSessionEntryType(value: unknown): boolean {
  switch (value) {
    case "message":
    case "thinking_level_change":
    case "model_change":
    case "compaction":
    case "reset":
    case "branch_summary":
    case "custom":
    case "custom_message":
    case "label":
    case "session_info":
      return true;
    default:
      return false;
  }
}

export function isCanonicalSessionTranscriptEntry(
  record: unknown,
): record is TranscriptRecord & { type: string } {
  return isRecord(record) && isCanonicalSessionEntryType(record.type);
}

export function isSessionTranscriptSideAppendEntry(record: unknown): boolean {
  return isCanonicalSessionTranscriptEntry(record) && record.appendMode === "side";
}

export function isSessionTranscriptLeafControl(
  record: unknown,
): record is TranscriptRecord & { type: "leaf" } {
  return (
    isRecord(record) &&
    record.type === "leaf" &&
    parseSessionTranscriptTreeEntry(record) !== undefined
  );
}

/**
 * Parse one parent-linked transcript row.
 *
 * Leaf rows are navigation controls: they select targetId as the active leaf,
 * and descendants that reference the marker continue through that same target.
 */
export function parseSessionTranscriptTreeEntry(
  record: unknown,
): SessionTranscriptTreeEntry | undefined {
  if (!isRecord(record) || record.type === "session" || !Object.hasOwn(record, "parentId")) {
    return undefined;
  }
  const id = readNonEmptyString(record.id);
  const parentId =
    record.parentId === null ? null : (readNonEmptyString(record.parentId) ?? undefined);
  if (!id || parentId === undefined) {
    return undefined;
  }
  if (record.type === "leaf") {
    const targetId =
      record.targetId === null ? null : (readNonEmptyString(record.targetId) ?? undefined);
    const appendParentId =
      record.appendParentId === undefined
        ? targetId
        : record.appendParentId === null
          ? null
          : (readNonEmptyString(record.appendParentId) ?? undefined);
    const appendMode =
      record.appendMode === undefined ? undefined : record.appendMode === "side" ? "side" : null;
    return targetId === undefined || appendParentId === undefined || appendMode === null
      ? undefined
      : {
          id,
          parentId: targetId,
          leafId: targetId,
          appendParentId,
          ...(appendMode ? { appendMode } : {}),
        };
  }
  return {
    id,
    parentId,
    leafId:
      isCanonicalSessionTranscriptEntry(record) && record.appendMode !== "side" ? id : undefined,
    appendParentId: id,
    ...(record.appendMode === "side" ? { appendMode: record.appendMode } : {}),
  };
}

function parseParentlessCanonicalEntry(
  record: unknown,
  parentId: string | null,
): SessionTranscriptTreeEntry | undefined {
  if (!isCanonicalSessionTranscriptEntry(record) || Object.hasOwn(record, "parentId")) {
    return undefined;
  }
  const id = readNonEmptyString(record.id);
  return id
    ? {
        id,
        parentId,
        leafId: record.appendMode === "side" ? undefined : id,
        appendParentId: id,
        ...(record.appendMode === "side" ? { appendMode: record.appendMode } : {}),
      }
    : undefined;
}

export function getTranscriptResetAncestor(
  node: SessionTranscriptTreeNode<unknown> | undefined,
): TranscriptResetAncestor | undefined {
  return (
    node && {
      parentId: node.parentId,
      isReset: isRecord(node.entry) && node.entry.type === "reset",
    }
  );
}

export function getTranscriptControlParent<T>(
  node: SessionTranscriptTreeNode<T> | undefined,
): string | null | undefined {
  return node && isSessionTranscriptLeafControl(node.entry) ? node.parentId : undefined;
}

function resolveCanonicalParentId(
  parentId: string | null,
  controlParent: (id: string) => string | null | undefined,
): string | null {
  let seen: Set<string> | undefined;
  let currentId = parentId;
  while (currentId !== null) {
    if (seen?.has(currentId)) {
      return currentId;
    }
    const parent = controlParent(currentId);
    if (parent === undefined) {
      return currentId;
    }
    (seen ??= new Set()).add(currentId);
    // Leaf controls are omitted from selected paths, so descendants must point
    // through the marker to its normalized visible parent.
    currentId = parent;
  }
  return null;
}

/**
 * Resolve transcript navigation state in file order.
 *
 * Current-version transcripts can contain parentless canonical rows written by
 * older appenders. Treat those rows as a linear continuation of the current
 * append cursor so a later leaf control can still address their full history.
 */
type TranscriptNavigationSet = { has(id: string): boolean; add(id: string): void; clear(): void };

/** Storage belongs to the caller: runtime uses memory, migration uses its disposable spool. */
export type SessionTranscriptNavigationStorage<T> = {
  byId: {
    controlParent(this: void, id: string): string | null | undefined;
    resetAncestor(this: void, id: string): TranscriptResetAncestor | undefined;
    has(id: string): boolean;
    set(id: string, node: SessionTranscriptTreeNode<T>): void;
  };
  addNode(node: SessionTranscriptTreeNode<T>): void;
  resetDescendantIds: TranscriptNavigationSet;
  invalidLeafControlIds: TranscriptNavigationSet;
};

export function scanSessionTranscriptTree<T>(entries: Iterable<T>): SessionTranscriptTree<T> {
  const nodes: SessionTranscriptTreeNode<T>[] = [];
  const byId = new Map<string, SessionTranscriptTreeNode<T>>();
  const storage: SessionTranscriptNavigationStorage<T> = {
    byId: {
      controlParent: (id) => getTranscriptControlParent(byId.get(id)),
      resetAncestor: (id) => getTranscriptResetAncestor(byId.get(id)),
      has: (id) => byId.has(id),
      set: (id, node) => {
        byId.set(id, node);
      },
    },
    addNode: (node) => nodes.push(node),
    resetDescendantIds: new Set(),
    invalidLeafControlIds: new Set(),
  };
  return { nodes, byId, ...scanSessionTranscriptNavigation(entries, storage) };
}

/** Resolves the active branch leaf from the same transcript tree used by branch listing. */
export function resolveSessionTranscriptActiveLeafEntryId(
  events: readonly unknown[],
): string | undefined {
  return scanSessionTranscriptTree(events).leafId ?? undefined;
}

export function scanSessionTranscriptNavigation<T>(
  entries: Iterable<T>,
  storage: SessionTranscriptNavigationStorage<T>,
): Omit<SessionTranscriptTree<T>, "nodes" | "byId"> {
  const { byId, resetDescendantIds, invalidLeafControlIds } = storage;
  let leafId: string | null = null;
  let appendParentId: string | null = null;
  let hasLeafControl = false;
  let hasLeafUpdate = false;
  let hasExplicitLeafUpdate = false;
  let hasInvalidLeafControl = false;
  const resetFence = createTranscriptResetFence(byId.resetAncestor, resetDescendantIds);

  let nextIndex = 0;
  for (const entry of entries) {
    const index = nextIndex++;
    let explicitTreeEntry = parseSessionTranscriptTreeEntry(entry);
    const isLeafControl =
      explicitTreeEntry !== undefined && isRecord(entry) && entry.type === "leaf";
    const isKnownLeafReference = (id: string | null): boolean =>
      id === null || (byId.has(id) && !invalidLeafControlIds.has(id));
    if (
      isLeafControl &&
      isRecord(entry) &&
      typeof entry.undoResetId === "string" &&
      explicitTreeEntry?.leafId !== undefined &&
      isKnownLeafReference(explicitTreeEntry.leafId) &&
      isKnownLeafReference(explicitTreeEntry.appendParentId)
    ) {
      resetFence.authorizeLeaf(explicitTreeEntry.leafId, entry.undoResetId);
    }
    if (
      leafId !== null &&
      explicitTreeEntry?.leafId !== undefined &&
      isLeafControl &&
      resetFence.crosses(explicitTreeEntry.leafId)
    ) {
      explicitTreeEntry = {
        ...explicitTreeEntry,
        parentId: leafId,
        leafId,
        appendParentId: leafId,
      };
    }
    const invalidLeafControl =
      explicitTreeEntry?.leafId !== undefined &&
      isLeafControl &&
      (!isKnownLeafReference(explicitTreeEntry.leafId) ||
        !isKnownLeafReference(explicitTreeEntry.appendParentId));
    if (invalidLeafControl && explicitTreeEntry) {
      hasInvalidLeafControl = true;
      invalidLeafControlIds.add(explicitTreeEntry.id);
      const rawParentId = (entry as TranscriptRecord).parentId as string | null;
      const node: SessionTranscriptTreeNode<T> = {
        ...explicitTreeEntry,
        parentId: rawParentId,
        leafId: undefined,
        appendParentId,
        entry,
        index,
      };
      // Invalid controls are transparent structural markers. Descendants can
      // repair through their raw parent, but navigation state does not change.
      storage.addNode(node);
      byId.set(node.id, node);
      continue;
    }
    let treeEntry: SessionTranscriptTreeEntry | undefined =
      explicitTreeEntry ?? parseParentlessCanonicalEntry(entry, leafId);
    if (treeEntry && isCanonicalSessionTranscriptEntry(entry)) {
      const canonicalParentIsStale =
        explicitTreeEntry &&
        treeEntry.parentId !== null &&
        !byId.has(treeEntry.parentId) &&
        leafId !== null;
      const crossesResetBoundary =
        treeEntry.appendMode !== "side" && resetFence.crosses(treeEntry.parentId);
      const logicalParentId = crossesResetBoundary
        ? leafId
        : treeEntry.appendMode !== "side" && canonicalParentIsStale
          ? leafId
          : explicitTreeEntry &&
              treeEntry.appendMode !== "side" &&
              treeEntry.parentId === appendParentId &&
              leafId !== appendParentId
            ? leafId
            : treeEntry.parentId;
      const normalizedParentId = resolveCanonicalParentId(logicalParentId, byId.controlParent);
      if (normalizedParentId !== treeEntry.parentId) {
        // The raw cursor can belong to plugin metadata, an inactive branch, or
        // an omitted leaf marker. Keep physical append state separate from the
        // visible ancestry consumed by context builders.
        treeEntry = { ...treeEntry, parentId: normalizedParentId };
      }
    }
    if (!treeEntry) {
      continue;
    }
    const node: SessionTranscriptTreeNode<T> = {
      ...treeEntry,
      entry,
      index,
      ...(isLeafControl ? { displacedLeafId: leafId } : {}),
    };
    storage.addNode(node);
    byId.set(node.id, node);
    if (isRecord(entry) && entry.type === "reset") {
      resetFence.reset(node.id);
    } else {
      resetFence.recordChild(node.id, node.parentId);
    }
    appendParentId = node.appendParentId;
    if (node.leafId !== undefined) {
      leafId = node.leafId;
      if (isLeafControl) {
        resetFence.selectLeaf(leafId);
      }
      hasLeafUpdate = true;
      if (explicitTreeEntry) {
        hasExplicitLeafUpdate = true;
      }
    }
    if (isLeafControl) {
      hasLeafControl = true;
    }
  }

  return {
    leafId,
    appendParentId,
    hasLeafControl,
    hasLeafUpdate,
    hasExplicitLeafUpdate,
    hasInvalidLeafControl,
    reopenedResetIds: resetFence.reopenedResetIds,
  };
}

export function selectSessionTranscriptActiveEntries<T, R>(params: {
  entries: readonly T[];
  recordOf: (entry: T) => R;
  tree?: SessionTranscriptTree<R>;
  failClosedOnInvalidLeafControl?: boolean;
}): T[] {
  const records = params.entries.map(params.recordOf);
  const tree = params.tree ?? scanSessionTranscriptTree(records);
  if (params.failClosedOnInvalidLeafControl === true && tree.hasInvalidLeafControl) {
    return [];
  }
  if (!tree.hasExplicitLeafUpdate) {
    return [...params.entries];
  }
  const activePath = selectSessionTranscriptTreePathNodes(tree, tree.leafId);
  return [
    ...selectSessionTranscriptActiveEntryIndexes({
      tree,
      entryCount: params.entries.length,
      recordAt: (index) => records[index],
      readPath: (leafId) =>
        leafId === tree.leafId ? activePath : selectSessionTranscriptTreePathNodes(tree, leafId),
    }),
  ].flatMap((index) => {
    const entry = params.entries[index];
    return entry === undefined ? [] : [entry];
  });
}

/** Selection policy is shared by memory readers and bounded, disk-backed archive readers. */
export function* selectSessionTranscriptActiveEntryIndexes<T>(params: {
  tree: Pick<SessionTranscriptTree<T>, "hasExplicitLeafUpdate" | "leafId">;
  entryCount: number;
  recordAt(index: number): unknown;
  readPath(leafId: string | null): Iterable<SessionTranscriptTreeNode<T>>;
}): Generator<number> {
  if (!params.tree.hasExplicitLeafUpdate) {
    for (let index = 0; index < params.entryCount; index += 1) {
      yield index;
    }
    return;
  }
  const activePath = params.readPath(params.tree.leafId);
  let firstActiveNode: SessionTranscriptTreeNode<T> | undefined;
  for (const node of activePath) {
    firstActiveNode = node;
    break;
  }
  for (let index = (firstActiveNode?.index ?? 0) - 1; index >= 0; index -= 1) {
    const record = params.recordAt(index);
    if (!isRecord(record) || (record.type !== "compaction" && record.type !== "reset")) {
      continue;
    }
    if (record.type === "reset") {
      const resetId = readNonEmptyString(record.id);
      const firstKeptEntryId = readNonEmptyString(record.firstKeptEntryId);
      if (resetId && firstKeptEntryId) {
        let kept = false;
        for (const node of params.readPath(resetId)) {
          kept ||= node.id === firstKeptEntryId;
          if (kept) {
            yield node.index;
          }
        }
        if (kept) {
          break;
        }
      }
    }
    yield index;
    break;
  }
  for (const node of params.readPath(params.tree.leafId)) {
    yield node.index;
  }
}

/**
 * Branch tips: every non-control node no other node continues, plus the current
 * leaf, which stays offerable even once a cut gave it descendants.
 *
 * `leafId` names which node counts as current. Callers that scanned a tree with
 * their own pending control appended pass the leaf from before it, so the tips
 * they see are the ones the owner would list now.
 */
export function selectSessionTranscriptTreeTipNodes<T>(
  tree: SessionTranscriptTree<T>,
  leafId: string | null = tree.leafId,
) {
  const referencedParents = new Set(
    tree.nodes.flatMap((node) =>
      isSessionTranscriptLeafControl(node.entry) || node.parentId === null ? [] : [node.parentId],
    ),
  );
  return tree.nodes.filter(
    (node) =>
      !isSessionTranscriptLeafControl(node.entry) &&
      (node.id === leafId || !referencedParents.has(node.id)),
  );
}

/** Select one normalized path, retaining a reachable suffix after missing ancestors. */
export function selectSessionTranscriptTreePathNodes<T>(
  tree: SessionTranscriptTree<T>,
  leafId: string | null,
): SessionTranscriptTreeNode<T>[] {
  const path: SessionTranscriptTreeNode<T>[] = [];
  const valid = visitSessionTranscriptTreePathNodes(tree.byId, leafId, new Set(), (node) => {
    path.push(node);
  });
  return valid ? path.toReversed() : [];
}

/** Visits leaf to root. Callers must discard every visited node when a cycle is found. */
export function visitSessionTranscriptTreePathNodes<T>(
  byId: Pick<ReadonlyMap<string, SessionTranscriptTreeNode<T>>, "get">,
  leafId: string | null,
  seen: Pick<TranscriptNavigationSet, "has" | "add">,
  visit: (node: SessionTranscriptTreeNode<T>) => void,
): boolean {
  let currentId = leafId;
  while (currentId) {
    if (seen.has(currentId)) {
      return false;
    }
    seen.add(currentId);
    const current = byId.get(currentId);
    if (!current) {
      break;
    }
    if (!isSessionTranscriptLeafControl(current.entry)) {
      visit(current);
    }
    currentId = current.parentId;
  }
  return true;
}

/** Merge normalized paths in original file order and expose their retained parent links. */
export function mergeSessionTranscriptTreePaths<T>(
  paths: Array<SessionTranscriptTreeNode<T>[]>,
): Array<SessionTranscriptTreeNode<T> & { selectedParentId: string | null }> {
  const selectedById = new Map<
    string,
    SessionTranscriptTreeNode<T> & { selectedParentId: string | null }
  >();
  for (const path of paths) {
    let selectedParentId: string | null = null;
    for (const node of path) {
      selectedById.set(node.id, { ...node, selectedParentId });
      selectedParentId = node.id;
    }
  }
  return [...selectedById.values()].toSorted((left, right) => left.index - right.index);
}

/**
 * Build a copy-safe branch from the visible path and the opaque append suffix.
 *
 * Hidden canonical append ancestors must not leak into forks or repairs. Keep
 * only opaque cursor records after the last canonical ancestor and reparent
 * that suffix onto the selected visible path.
 */
export function mergeSessionTranscriptVisiblePathWithOpaqueAppendPath<T>(params: {
  visiblePath: SessionTranscriptTreeNode<T>[];
  appendPath: SessionTranscriptTreeNode<T>[];
  appendParentId: string | null;
}): {
  nodes: Array<SessionTranscriptTreeNode<T> & { selectedParentId: string | null }>;
  appendParentId: string | null;
} {
  const nodes = mergeSessionTranscriptTreePaths([params.visiblePath]);
  const selectedIds = new Set(nodes.map((node) => node.id));
  let opaqueStart = params.appendPath.length;
  for (; opaqueStart > 0; opaqueStart -= 1) {
    const node = params.appendPath[opaqueStart - 1];
    if (!node || selectedIds.has(node.id) || isCanonicalSessionTranscriptEntry(node.entry)) {
      break;
    }
  }

  let selectedParentId = nodes.at(-1)?.id ?? null;
  for (let index = opaqueStart; index < params.appendPath.length; index += 1) {
    const node = params.appendPath[index]!;
    nodes.push({ ...node, selectedParentId });
    selectedIds.add(node.id);
    selectedParentId = node.id;
  }

  return {
    nodes,
    appendParentId:
      params.appendParentId === null
        ? null
        : selectedIds.has(params.appendParentId)
          ? params.appendParentId
          : (nodes.at(-1)?.id ?? null),
  };
}

/**
 * Select the effective branch only when the transcript contains leaf controls.
 *
 * Legacy flat readers can keep their existing behavior when this returns
 * undefined. Once navigation controls exist, returning the selected path keeps
 * side branches out of prompts and hooks even after later active-branch appends.
 */
export function selectSessionTranscriptLeafControlledPath<T>(
  entries: readonly T[],
): T[] | undefined {
  const tree = scanSessionTranscriptTree(entries);
  if (!tree.hasLeafControl) {
    return undefined;
  }
  return selectSessionTranscriptActiveEntries({ entries, recordOf: (entry) => entry, tree }).map(
    (entry) => {
      const node = isRecord(entry) ? tree.byId.get(readNonEmptyString(entry.id) ?? "") : undefined;
      if (!node || !isRecord(entry) || entry.parentId === node.parentId) {
        return entry;
      }
      // Consumers rebuild context from the selected entries, so preserve the
      // logical ancestry normalized while scanning disjoint append cursors.
      return Object.assign({}, entry, { parentId: node.parentId }) as T;
    },
  );
}
