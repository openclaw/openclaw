import { isProxy } from "node:util/types";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { buildSessionContext as buildCoreSessionContext } from "../../../packages/agent-core/src/harness/session/session.js";
import {
  isIndexedSessionEntry,
  partitionSessionFileEntries,
} from "../../config/sessions/session-entry-codec.js";
import {
  isOwnedTranscriptPayload,
  retainOwnedTranscriptPayload,
} from "../../config/sessions/transcript-json.js";
import {
  cloneTranscriptView,
  freezeTranscriptEvents,
} from "../../config/sessions/transcript-snapshot.js";
import { selectSessionTranscriptLeafControlledPath } from "../../config/sessions/transcript-tree.js";
import { MIN_READABLE_SESSION_VERSION } from "../../config/sessions/version.js";
import { freezeJsonSnapshot } from "../../shared/immutable-data.js";
import { projectModelContextMessages } from "../../shared/model-context-message.js";
import { isOpenClawSubagentCompletionMirrorAssistantMessage } from "../../shared/transcript-only-openclaw-assistant.js";
import type { SessionTreeEntry as CoreSessionTreeEntry } from "../runtime/index.js";
import { generateSessionEntryId } from "./session-manager-id.js";
import type {
  CompactionEntry,
  FileEntry,
  SessionContext,
  SessionEntry,
  PreservedOpaqueFileEntry,
  SessionTreeNode,
} from "./session-manager-types.js";
import type { SessionManagerBoundedView } from "./session-manager-view-types.js";
import { shareSessionSystemPrompt } from "./system-prompt-pool.js";

export {
  classifySessionFileEntry,
  isIndexedSessionEntry,
  parseOpaqueLeafEntry,
  parseParentLinkedOpaqueEntry,
} from "../../config/sessions/session-entry-codec.js";

export type PendingWritableTranscriptEntries = Map<object, SessionEntry | undefined>;

export function prepareSessionManagerEntries(entries: readonly unknown[]) {
  const partitioned = partitionSessionFileEntries(entries);
  const ownerSealed = isOwnedTranscriptPayload(entries);
  const pendingWritableTranscriptEntries: PendingWritableTranscriptEntries = new Map();
  const entriesFrozen = Object.isFrozen(entries);
  const ownEnvelope = <T>(
    entry: T,
    shared = entriesFrozen || Object.isFrozen(entry),
    source?: SessionEntry,
  ): T => {
    if (!entry || typeof entry !== "object" || !shared) {
      return entry;
    }
    const container: object = Array.isArray(entry) ? entry.slice() : {};
    const envelope = Object.assign(container, ownerSealed ? entry : freezeJsonSnapshot(entry));
    pendingWritableTranscriptEntries.set(envelope, source);
    return envelope;
  };
  let fileIndex = 0;
  for (const [index, entry] of partitioned.fileEntriesByOriginalIndex.entries()) {
    if (entry) {
      const prepared = shareSessionSystemPrompt(entry);
      const envelope = ownEnvelope(
        prepared,
        entriesFrozen || Object.isFrozen(entry),
        prepared.type !== "session" && isOwnedTranscriptPayload(prepared) ? prepared : undefined,
      );
      partitioned.fileEntries[fileIndex++] = envelope;
      partitioned.fileEntriesByOriginalIndex[index] = envelope;
    }
  }
  if (
    (partitioned.fileEntries.find((entry) => entry.type === "session")?.version ?? 1) <
    MIN_READABLE_SESSION_VERSION
  ) {
    ownSessionTranscriptEntries(partitioned.fileEntries, pendingWritableTranscriptEntries);
  }
  for (const entry of partitioned.opaqueEntries) {
    entry.record = ownEnvelope(entry.record);
  }
  return { ...partitioned, pendingWritableTranscriptEntries };
}

export function ownSessionTranscriptEntries(
  entries: readonly unknown[],
  pending: PendingWritableTranscriptEntries,
): boolean {
  let detached = false;
  for (const entry of entries) {
    if (entry && typeof entry === "object" && pending.has(entry)) {
      Object.assign(entry, cloneTranscriptView(entry, { shareImmutablePayloads: false }));
      pending.delete(entry);
      detached = true;
    }
  }
  return detached;
}

export function bindCacheTtlProjectionPrefixes(
  bounded: Pick<
    SessionManagerBoundedView,
    "cacheTtlProjectionPrefixes" | "activeLeafEntryId" | "parents" | "opaqueParents"
  >,
  view: {
    getBranch(): readonly { id: string }[];
    getEntry(id: string): { id: string } | undefined;
  },
): SessionManagerBoundedView["cacheTtlProjectionPrefixes"] {
  const prefixes = bounded.cacheTtlProjectionPrefixes;
  if (!prefixes?.length) {
    return prefixes;
  }
  let visible: Set<string> | undefined;
  return prefixes.flatMap((prefix) => {
    if (prefix.anchorIds.some((id) => view.getEntry(id) !== undefined)) {
      return [prefix];
    }
    visible ??= new Set(view.getBranch().map((entry) => entry.id));
    const seen = new Set<string>();
    let id = bounded.activeLeafEntryId;
    let anchorId: string | undefined;
    while (id && !seen.has(id)) {
      if (visible.has(id)) {
        anchorId = id;
      }
      if (prefix.anchorIds.includes(id)) {
        return [{ ...prefix, anchorIds: anchorId ? [anchorId] : [] }];
      }
      seen.add(id);
      const parentId = bounded.parents.get(id);
      id = parentId === undefined ? (bounded.opaqueParents.get(id) ?? null) : parentId;
    }
    return [];
  });
}

export function prepareSessionManagerBoundedIndexes(
  bounded: SessionManagerBoundedView,
  entriesByOriginalIndex: readonly (FileEntry | undefined)[],
  readBranch: () => readonly SessionEntry[],
  byId: ReadonlyMap<string, SessionEntry>,
) {
  const boundedFirstKeptById = new Map<string, { entryId: string; truncated: boolean }>();
  for (const [boundaryId, range] of bounded.firstKeptRanges) {
    let firstKeptEntryId = boundaryId;
    for (let index = range.startIndex; index < range.endIndex; index++) {
      const entry = entriesByOriginalIndex[index];
      if (isIndexedSessionEntry(entry)) {
        firstKeptEntryId = entry.id;
        break;
      }
    }
    boundedFirstKeptById.set(boundaryId, {
      entryId: firstKeptEntryId,
      truncated: range.truncated === true,
    });
  }
  const cacheTtlProjectionPrefixes = bindCacheTtlProjectionPrefixes(bounded, {
    getBranch: readBranch,
    getEntry: (id) => byId.get(id),
  });
  return { boundedFirstKeptById, cacheTtlProjectionPrefixes };
}

export function interleaveSessionFileEntries(
  fileEntries: FileEntry[],
  opaqueEntries: PreservedOpaqueFileEntry[],
): unknown[] {
  const entries: unknown[] = [];
  let opaqueIndex = 0;
  for (let index = 0; index <= fileEntries.length; index++) {
    while (opaqueEntries[opaqueIndex]?.index === index) {
      entries.push(opaqueEntries[opaqueIndex++]?.record);
    }
    if (fileEntries[index]) {
      entries.push(fileEntries[index]);
    }
  }
  while (opaqueIndex < opaqueEntries.length) {
    entries.push(opaqueEntries[opaqueIndex++]?.record);
  }
  return entries;
}

export function clampOpaqueSessionEntryIndexes(
  entries: PreservedOpaqueFileEntry[],
  length: number,
): void {
  let previous = 0;
  for (const entry of entries) {
    entry.index = Math.max(previous, Math.min(entry.index, length));
    previous = entry.index;
  }
}

export function collectSessionEntryChildren(
  entries: Iterable<SessionEntry>,
  parentId: string,
  normalize: (entry: SessionEntry) => SessionEntry,
): SessionEntry[] {
  const children: SessionEntry[] = [];
  for (const entry of entries) {
    const normalized = normalize(entry);
    if (normalized.parentId === parentId) {
      children.push(normalized);
    }
  }
  return children;
}

export function isOutOfTurnHistoryEntry(entry: SessionEntry): boolean {
  return (
    isTalkRealtimeVoiceEntry(entry) ||
    (entry.type === "message" && isOpenClawSubagentCompletionMirrorAssistantMessage(entry.message))
  );
}

function isTalkRealtimeVoiceEntry(entry: SessionEntry): boolean {
  if (
    entry.type !== "message" ||
    (entry.message.role !== "user" && entry.message.role !== "assistant")
  ) {
    return false;
  }
  const provenance: unknown = Reflect.get(entry.message, "provenance");
  return (
    isRecord(provenance) &&
    provenance.kind === "realtime_voice" &&
    provenance.sourceChannel === "talk"
  );
}

export function isSessionContextMetadataEntry(entry: SessionEntry): boolean {
  return (
    entry.type === "thinking_level_change" ||
    entry.type === "model_change" ||
    entry.type === "custom" ||
    entry.type === "label" ||
    entry.type === "session_info"
  );
}

export type SessionFileEntryMigrationState = {
  createEntryId: (originalIndex: number) => string;
  previousId: string | null;
  resolveOriginalEntryId?: (originalIndex: number) => string | undefined;
  sourceVersion: number;
};

export function migrateSessionFileEntryToCurrentVersion(
  entry: FileEntry,
  originalIndex: number,
  state: SessionFileEntryMigrationState,
): void {
  if (state.sourceVersion < 2) {
    if (entry.type === "session") {
      entry.version = 2;
    } else {
      entry.id = state.createEntryId(originalIndex);
      entry.parentId = state.previousId;
      state.previousId = entry.id;

      if (entry.type === "compaction") {
        const compaction = entry as CompactionEntry & { firstKeptEntryIndex?: number };
        if (typeof compaction.firstKeptEntryIndex === "number") {
          const firstKeptEntryId = state.resolveOriginalEntryId?.(compaction.firstKeptEntryIndex);
          if (firstKeptEntryId) {
            compaction.firstKeptEntryId = firstKeptEntryId;
          }
          delete compaction.firstKeptEntryIndex;
        }
      }
    }
  }

  if (state.sourceVersion < 3) {
    if (entry.type === "session") {
      entry.version = 3;
    } else if (entry.type === "message" && entry.message) {
      const message = entry.message as { role: string; customType?: string };
      if (message.role === "hookMessage") {
        message.role = "custom";
        message.customType ||= "hook";
      }
    }
  }
}

export function migrateToCurrentVersion(
  entries: FileEntry[],
  entriesByOriginalIndex?: readonly (FileEntry | undefined)[],
): boolean {
  const header = entries.find((entry) => entry.type === "session");
  const version = header?.version ?? 1;
  if (version >= MIN_READABLE_SESSION_VERSION) {
    return false;
  }
  const state: SessionFileEntryMigrationState = {
    createEntryId: generateSessionEntryId,
    previousId: null,
    resolveOriginalEntryId: (originalIndex) => {
      const targetEntry = entriesByOriginalIndex
        ? entriesByOriginalIndex[originalIndex]
        : entries[originalIndex];
      return targetEntry && targetEntry.type !== "session" ? targetEntry.id : undefined;
    },
    sourceVersion: version,
  };
  for (const [index, entry] of entries.entries()) {
    migrateSessionFileEntryToCurrentVersion(entry, index, state);
  }
  return true;
}

export function migrateSessionEntries(entries: FileEntry[]): void {
  migrateToCurrentVersion(entries);
}

export function getLatestCompactionEntry(entries: SessionEntry[]): CompactionEntry | null {
  const boundary = entries.findLast(
    (entry) => entry.type === "reset" || entry.type === "compaction",
  );
  return boundary?.type === "compaction" ? boundary : null;
}

function projectSessionModelContextEntry(entry: SessionEntry, owned: boolean): SessionEntry {
  if (entry.type !== "message") {
    return entry;
  }
  const message = projectModelContextMessages(
    [entry.message],
    owned ? Object.freeze : undefined,
  )[0]!;
  if (message === entry.message) {
    return entry;
  }
  const projected = { ...entry, message };
  if (owned) {
    retainOwnedTranscriptPayload(Object.freeze(message));
    retainOwnedTranscriptPayload(Object.freeze(projected));
  }
  return projected;
}

export function projectSessionModelContextEntries(
  branch: readonly SessionEntry[],
  pending?: ReadonlyMap<object, SessionEntry | undefined>,
): SessionEntry[] {
  const events: SessionEntry[] = [];
  let writableIndexes: number[] | undefined;
  for (const entry of branch) {
    const source = pending?.get(entry);
    const retained =
      source?.type === "message" && entry.type === "message" && source.message !== entry.message
        ? entry
        : (source ?? entry);
    const owned = isOwnedTranscriptPayload(retained);
    if (!owned) {
      (writableIndexes ??= []).push(events.length);
    }
    events.push(projectSessionModelContextEntry(retained, owned));
  }
  if (writableIndexes) {
    const detached = cloneTranscriptView(
      writableIndexes.map((index) => events[index]!),
      { freeze: true },
    );
    for (const [offset, index] of writableIndexes.entries()) {
      events[index] = detached[offset]!;
    }
  }
  Object.freeze(events);
  return events;
}

export function reuseResidentSessionEntryStrings(
  entries: readonly FileEntry[],
  residentEntries: ReadonlyMap<string, SessionEntry>,
  pending?: PendingWritableTranscriptEntries,
): void {
  const samePayload = <T>(left: T, right: unknown): right is T => {
    if (Object.is(left, right)) {
      return true;
    }
    if (!left || !right || typeof left !== "object" || typeof right !== "object") {
      return false;
    }
    const keys = Object.keys(left);
    const otherKeys = Object.keys(right);
    return (
      Array.isArray(left) === Array.isArray(right) &&
      keys.length === otherKeys.length &&
      keys.every(
        (key, index) =>
          key === otherKeys[index] && samePayload(Reflect.get(left, key), Reflect.get(right, key)),
      )
    );
  };
  const reuse = (target: object, source: unknown): void => {
    if (target === source || source === null || typeof source !== "object" || isProxy(source)) {
      return;
    }
    for (const key of Object.keys(target)) {
      const value: unknown = Reflect.get(target, key);
      if (typeof value !== "string" && (value === null || typeof value !== "object")) {
        continue;
      }
      const resident: unknown = Object.getOwnPropertyDescriptor(source, key)?.value;
      if (typeof value === "string" && value === resident) {
        Reflect.set(target, key, resident);
      } else if (value !== null && typeof value === "object") {
        reuse(value, resident);
      }
    }
  };
  for (const entry of entries) {
    const resident = entry.type === "message" && residentEntries.get(entry.id);
    if (!resident || isProxy(resident) || entry.type !== "message") {
      continue;
    }
    const residentMessage: unknown = Object.getOwnPropertyDescriptor(resident, "message")?.value;
    if (entry.message === residentMessage) {
      continue;
    }
    if (Object.isFrozen(entry.message) && pending?.has(entry)) {
      // The message is replaced below, so its decoded source is unused and would stay in memory.
      pending.set(entry, undefined);
    }
    if (
      isOwnedTranscriptPayload(entry.message) &&
      residentMessage !== null &&
      typeof residentMessage === "object" &&
      isOwnedTranscriptPayload(residentMessage) &&
      samePayload(entry.message, residentMessage)
    ) {
      entry.message = residentMessage;
      continue;
    }
    if (Object.isFrozen(entry.message)) {
      entry.message = cloneTranscriptView(entry.message, { shareImmutablePayloads: false });
    }
    reuse(entry, resident);
  }
}

export function buildInitialContext(
  branch: SessionEntry[],
  residentEntries?: ReadonlyMap<string, SessionEntry>,
  restore: (entries: SessionEntry[]) => SessionContext = buildCoreSessionContext,
  pending?: ReadonlyMap<object, SessionEntry | undefined>,
): SessionContext {
  if (residentEntries) {
    reuseResidentSessionEntryStrings(branch, residentEntries);
    return restore(
      freezeTranscriptEvents(
        branch.map((entry) =>
          projectSessionModelContextEntry(entry, isOwnedTranscriptPayload(entry)),
        ),
      ),
    );
  }
  return restore(projectSessionModelContextEntries(branch, pending));
}

export function buildSessionContext(
  entries: SessionEntry[],
  leafId?: string | null,
  byIdInput?: Map<string, SessionEntry>,
): SessionContext {
  let contextEntries = entries;
  let contextById = byIdInput;
  if (leafId === undefined) {
    const selectedEntries = selectSessionTranscriptLeafControlledPath(entries);
    if (selectedEntries !== undefined) {
      contextEntries = selectedEntries;
      contextById = undefined;
    }
  }

  const byId = contextById ?? new Map(contextEntries.map((entry) => [entry.id, entry]));

  if (leafId === null) {
    return { messages: [], thinkingLevel: "off", model: null };
  }
  let leaf = leafId ? byId.get(leafId) : undefined;
  leaf ??= contextEntries.at(-1);
  if (!leaf) {
    return { messages: [], thinkingLevel: "off", model: null };
  }

  const path: SessionEntry[] = [];
  const seen = new Set<string>();
  let current: SessionEntry | undefined = leaf;
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    path.push(current);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  path.reverse();
  return buildCoreSessionContext(path as CoreSessionTreeEntry[]) as SessionContext;
}

export function buildSessionTree(
  entries: readonly SessionEntry[],
  labelsById: ReadonlyMap<string, string>,
  labelTimestampsById: ReadonlyMap<string, SessionEntry["timestamp"]>,
  resolveParentId: (parentId: string | null) => string | null,
): SessionTreeNode[] {
  const nodeMap = new Map<string, SessionTreeNode>();
  const roots: SessionTreeNode[] = [];
  for (const entry of entries) {
    nodeMap.set(entry.id, {
      entry,
      children: [],
      label: labelsById.get(entry.id),
      labelTimestamp: labelTimestampsById.get(entry.id),
    });
  }
  for (const entry of entries) {
    const node = nodeMap.get(entry.id)!;
    const parentId = resolveParentId(entry.parentId);
    const parent = parentId !== null && parentId !== entry.id ? nodeMap.get(parentId) : undefined;
    if (parent) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }
  for (const node of nodeMap.values()) {
    node.children.sort(
      (left, right) =>
        new Date(left.entry.timestamp).getTime() - new Date(right.entry.timestamp).getTime(),
    );
  }
  return roots;
}

export function normalizeLoadedFileEntry(entry: FileEntry): FileEntry {
  if (!isRecord(entry) || entry.type !== "message" || !isRecord(entry.message)) {
    return entry;
  }
  const message: Record<string, unknown> = entry.message;
  if (
    (message.role === "assistant" || message.role === "toolResult") &&
    typeof message.content === "string"
  ) {
    message.content = [{ type: "text", text: message.content }];
  } else if (message.role === "toolResult" && isRecord(message.content)) {
    message.content = [message.content];
  }
  return entry;
}
