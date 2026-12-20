import type { SessionTreeEntry } from "@openclaw/agent-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { iterateSessionContextMessages } from "../../../packages/agent-core/src/harness/session/session.js";
import type { UserTurnTranscriptAdmissionReceipt } from "../../sessions/user-turn-transcript.types.js";
import type { SessionActorMemoryHistoryScope } from "./session-actor-memory-history-projection.js";
import type { SessionActorMemoryWindow } from "./session-actor-memory-state.js";
import { readSessionContextSeed } from "./session-context-seed.js";
import {
  readSessionContextTextPresence,
  type SessionContextTextPresence,
  type SessionContextTextPresenceResult,
} from "./session-context-text-presence.js";
import { isIndexedSessionEntry } from "./session-entry-codec.js";
import { normalizeSessionContextEntryBoundaries } from "./session-entry-navigation.js";
import type {
  SessionContextSeedRequest,
  SessionModelContextLimits,
  SessionTranscriptModelContext,
  SessionTranscriptContextSnapshot,
} from "./session-history-read.types.js";
import { projectSessionModelContextEntry } from "./session-model-context-entry.js";
import { projectSessionModelContextNavigation } from "./session-model-context-navigation.js";
import {
  collectSessionModelContextRequests,
  projectSessionModelContext,
} from "./session-model-context-read.js";
import type { ContextEntry, ModelContextRequest } from "./session-model-context-window.js";
import { sameSessionTranscriptContextVersion } from "./session-transcript-context-version.js";
import { SessionTranscriptReadFenceError } from "./session-transcript-read-fence-error.js";
import type { TranscriptEntryAnchor } from "./transcript-entry-anchor.js";
import {
  scanSessionTranscriptTree,
  selectSessionTranscriptTreePathNodes,
} from "./transcript-tree.js";

export function assertSessionActorMemoryAnchor(
  window: SessionActorMemoryWindow,
  scope: SessionActorMemoryHistoryScope,
  anchor: TranscriptEntryAnchor,
): void {
  const current = window.hot.transcript.anchors.find(
    (candidate) => candidate.entryId === anchor.entryId,
  );
  if (
    anchor.agentId !== scope.agentId ||
    anchor.storePath !== scope.path ||
    anchor.sessionKey !== window.hot.target.sessionKey ||
    anchor.sessionId !== window.hot.entry?.sessionId ||
    !current ||
    current.generation !== anchor.generation ||
    current.rawSeq !== anchor.rawSeq ||
    current.effectiveParentId !== anchor.effectiveParentId ||
    current.activeMessagePosition !== anchor.activeMessagePosition
  ) {
    throw new SessionTranscriptReadFenceError("Completed-turn transcript anchor changed");
  }
}

export function selectSessionActorMemoryAdmittedWindow(
  window: SessionActorMemoryWindow,
  scope: SessionActorMemoryHistoryScope,
  admission?: UserTurnTranscriptAdmissionReceipt,
): SessionActorMemoryWindow {
  if (!admission) {
    return window;
  }
  assertSessionActorMemoryAnchor(window, scope, admission);
  const admittedRow = window.events.find((row) => row.rawSeq === admission.rawSeq);
  if (
    !isRecord(admittedRow?.event) ||
    !isRecord(admittedRow.event.message) ||
    admittedRow.event.message.role !== "user"
  ) {
    throw new SessionTranscriptReadFenceError(
      "Transcript admission does not identify a user input",
    );
  }
  return { ...window, events: window.events.filter((row) => row.rawSeq < admission.rawSeq) };
}

function readMemoryContextEntries(
  window: SessionActorMemoryWindow,
  through?: TranscriptEntryAnchor,
) {
  const rows = through
    ? window.events.filter((row) => row.rawSeq <= through.rawSeq)
    : window.events;
  const tree = scanSessionTranscriptTree(rows.map((row) => row.event));
  const originalEntries = new Map<number, SessionTreeEntry>();
  const entries: ContextEntry[] = normalizeSessionContextEntryBoundaries(
    selectSessionTranscriptTreePathNodes(tree, through?.entryId ?? tree.leafId).flatMap((node) => {
      if (!isIndexedSessionEntry(node.entry)) {
        return [];
      }
      const seq = rows[node.index]!.rawSeq;
      originalEntries.set(seq, node.entry);
      return [
        { ...projectSessionModelContextNavigation(node.entry), parentId: node.parentId, seq },
      ];
    }),
    tree.nodes,
  );
  return { rows, entries, originalEntries };
}

export function readSessionActorMemoryContextTextPresence(
  window: SessionActorMemoryWindow,
  options: SessionContextTextPresence,
): SessionContextTextPresenceResult {
  const version = window.hot.transcript.version;
  if (options.cursor && !sameSessionTranscriptContextVersion(options.cursor.version, version)) {
    return { contextTextPresent: false };
  }
  const rowAt = (seq: number) => {
    let low = 0;
    let high = window.events.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (window.events[middle]!.rawSeq < seq) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    const row = window.events[low];
    return row?.rawSeq === seq ? row : undefined;
  };
  const context = window.hot.transcript.modelContext;
  if (context.kind !== "resident") {
    return { contextTextPresent: false };
  }
  const selected =
    window.events.at(-1)?.rawSeq === window.hot.transcript.version.rawSeq
      ? context.entries
      : collectSessionModelContextRequests(readMemoryContextEntries(window).entries).map(
          ({ entry }) => ({ rawSeq: entry.seq, eventId: entry.id }),
        );
  const entries = {
    length: selected.length,
    at: (index: number): ContextEntry | undefined => {
      const selectedEntry = selected[selected.length - 1 - index];
      const row = selectedEntry && rowAt(selectedEntry.rawSeq);
      return row && isIndexedSessionEntry(row.event)
        ? { ...row.event, seq: row.rawSeq }
        : undefined;
    },
  };
  return {
    ...readSessionContextTextPresence(
      entries,
      (entry, maxBytes) => {
        const row = rowAt(entry.seq);
        if (!row || !isIndexedSessionEntry(row.event)) {
          return undefined;
        }
        const bytes = Buffer.byteLength(row.eventJson);
        return bytes <= maxBytes ? { event: row.event, bytes } : undefined;
      },
      options,
    ),
    version: { ...version },
  };
}

export function readSessionActorMemoryContext(
  window: SessionActorMemoryWindow,
  scope: SessionActorMemoryHistoryScope,
  through?: TranscriptEntryAnchor,
  limits?: SessionModelContextLimits,
): SessionTranscriptModelContext {
  if (
    limits &&
    (!Number.isSafeInteger(limits.maxBytes) ||
      limits.maxBytes <= 0 ||
      !Number.isSafeInteger(limits.maxEvents) ||
      limits.maxEvents <= 0)
  ) {
    throw new RangeError("Model-context byte and event limits must be positive safe integers");
  }
  if (through) {
    assertSessionActorMemoryAnchor(window, scope, through);
  }
  const { rows, entries, originalEntries } = readMemoryContextEntries(window, through);
  const project = (request: ModelContextRequest) =>
    projectSessionModelContextEntry(originalEntries.get(request.entry.seq)!, request);
  return projectSessionModelContext(
    {
      header: rows.find((row) => isRecord(row.event) && row.event.type === "session")?.event,
      entries,
      version: { ...window.hot.transcript.version },
      readModelEntrySizes: (requests) =>
        new Map(
          requests.map((request) => [
            request.entry,
            Buffer.byteLength(JSON.stringify(project(request))),
          ]),
        ),
      readModelEntries: (requests) =>
        new Map(requests.map((request) => [request.entry, structuredClone(project(request))])),
    },
    limits,
  );
}

export function readSessionActorMemoryContextMessages(
  window: SessionActorMemoryWindow,
  seed?: SessionContextSeedRequest,
): SessionTranscriptContextSnapshot {
  const tree = scanSessionTranscriptTree(window.events.map((row) => row.event));
  const entries = normalizeSessionContextEntryBoundaries(
    selectSessionTranscriptTreePathNodes(tree, tree.leafId).flatMap((node) =>
      isIndexedSessionEntry(node.entry) ? [{ ...node.entry, parentId: node.parentId }] : [],
    ),
    tree.nodes,
  );
  return {
    ...(seed
      ? readSessionContextSeed(entries, seed)
      : { messages: Array.from(iterateSessionContextMessages(entries)) }),
    header: window.events.find((row) => isRecord(row.event) && row.event.type === "session")?.event,
    version: window.hot.transcript.version,
  };
}
