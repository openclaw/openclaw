import type { AgentMessage } from "@openclaw/agent-core";
import {
  BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
  isPendingBackgroundResultMessage,
} from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { registerNodeSqliteDisposeCallback } from "../../infra/kysely-sync-cache-state.js";
import { createSqliteQueryCache } from "../../infra/kysely-sync.js";
import { LruCache } from "../../infra/lru-cache.js";
import {
  isPostgresSqlConnection,
  sqlPublicationAnchor,
  type EngineConnection,
} from "../../infra/sql-connection.js";
import { assertSqliteDatabaseAdmissionWaitActive } from "../../infra/sqlite-database-admission-wait.js";
import {
  canShareSqliteDatabaseAdmissions,
  getSqliteDatabaseAdmission,
  publishSqliteDatabaseAdmission,
  readSqliteDatabaseScopedWriteToken,
  readSqliteDatabaseWriteRevision,
  sqliteSessionIdWriteScope,
  type SqliteDatabaseAdmissionKey,
} from "../../infra/sqlite-database-admission.js";
import { hasUncommittedSqliteWrites } from "../../infra/sqlite-schema-facts.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-error.js";
import { normalizeSessionContextEntryBoundaries } from "./session-entry-navigation.js";
import { createModelContextPairing } from "./session-model-context-pairing.js";
import {
  collectSessionModelContextRequests,
  collectSessionPendingBackgroundResultRequests,
  isModelContextSource,
} from "./session-model-context-read.js";
import type { ContextEntry, ModelContextRequest } from "./session-model-context-window.js";
import { sameSessionTranscriptContextVersion } from "./session-transcript-context-version.js";
import type { SessionTranscriptContextVersion } from "./session-transcript-context-version.types.js";
import {
  scanSessionTranscriptTree,
  selectSessionTranscriptTreePathNodes,
} from "./transcript-tree.js";

export const MODEL_CONTEXT_PAGE_SIZE = 512;

export function modelContextPageWriteScope(
  sessionId: string,
  seq: number,
): { sessionId: string; partition: string } {
  return {
    ...sqliteSessionIdWriteScope(sessionId),
    partition: `model-context-page:${Math.floor(seq / MODEL_CONTEXT_PAGE_SIZE)}`,
  };
}

export type ModelContextNavigationRow = {
  entry: ContextEntry;
  bytes: number;
  withoutCheckpointBytes: number;
  exceptional?: true;
};
type NavigationPage = {
  token: string | undefined;
  membership?: Uint8Array;
  bytes: number;
};
type NavigationSnapshot = {
  sessionId: string;
  version: SessionTranscriptContextVersion;
  through: number;
  maxEvents: number;
  anchorId?: string;
  leafId: string | null;
  appendParentId: string | null;
  compacted: boolean;
  pages: Map<number, NavigationPage>;
  rows: Map<number, ModelContextNavigationRow>;
  requests: ModelContextRequest[];
  pending: ModelContextRequest[];
  entries: ContextEntry[];
  model?: ContextEntry;
  thinking?: ContextEntry;
  prefixCount: number;
  prefixBytes: number;
  prefixHasUser: boolean;
  pairing: ReturnType<typeof createModelContextPairing>;
};

const MAX_NAVIGATION_SNAPSHOT_CACHE = 16;

const navigationCache = createSqliteQueryCache((database) => {
  const cache = new LruCache<NavigationSnapshot>(MAX_NAVIGATION_SNAPSHOT_CACHE);
  registerNodeSqliteDisposeCallback(sqlPublicationAnchor(database), () => {
    cache.clear();
  });
  return cache;
});

function messages(requests: readonly ModelContextRequest[]): AgentMessage[] {
  const result: AgentMessage[] = [];
  for (const { entry } of requests) {
    if (entry.type === "message") {
      result.push(entry.message);
    }
  }
  return result;
}

function rowBytes(row: ModelContextNavigationRow, omitCheckpoint: boolean): number {
  return omitCheckpoint ? row.withoutCheckpointBytes : row.bytes;
}

function rebuildEntries(snapshot: NavigationSnapshot, ordered: readonly ContextEntry[]): void {
  const entries = new Map<number, ContextEntry>();
  for (const { entry } of [...snapshot.requests, ...snapshot.pending]) {
    entries.set(entry.seq, entry);
  }
  for (const { placement } of snapshot.requests) {
    if (placement) {
      entries.set(placement.seq, placement);
    }
  }
  if (snapshot.model) {
    entries.set(snapshot.model.seq, snapshot.model);
  }
  if (snapshot.thinking) {
    entries.set(snapshot.thinking.seq, snapshot.thinking);
  }
  snapshot.entries = [];
  for (const entry of ordered) {
    const retained = entries.get(entry.seq);
    if (retained) {
      snapshot.entries.push(retained);
    }
  }
}

function trimRequests(
  snapshot: NavigationSnapshot,
  ordered: readonly ContextEntry[],
  initialRows?: ReadonlyMap<number, ModelContextNavigationRow>,
): void {
  const source = initialRows ?? snapshot.rows;
  const boundary = snapshot.requests.find(
    ({ entry }) => entry.type === "compaction" || entry.type === "reset",
  );
  const candidates = snapshot.requests.filter((request) => request !== boundary);
  const removed = candidates.splice(0, Math.max(0, candidates.length - snapshot.maxEvents));
  for (const request of removed) {
    const { entry, omitCheckpoint } = request;
    const page = snapshot.pages.get(Math.floor(entry.seq / MODEL_CONTEXT_PAGE_SIZE))!;
    const bytes = rowBytes(source.get(entry.seq)!, omitCheckpoint);
    (page.membership ??= new Uint8Array(MODEL_CONTEXT_PAGE_SIZE))[
      entry.seq % MODEL_CONTEXT_PAGE_SIZE
    ] = omitCheckpoint ? 2 : 1;
    page.bytes += bytes;
    snapshot.prefixCount += 1;
    snapshot.prefixHasUser ||= entry.type === "message" && entry.message.role === "user";
    snapshot.prefixBytes += bytes;
    if (!initialRows) {
      snapshot.rows.delete(entry.seq);
    }
  }
  snapshot.requests = boundary ? [boundary, ...candidates] : candidates;
  if (initialRows) {
    for (const { entry } of [...snapshot.requests, ...snapshot.pending]) {
      snapshot.rows.set(entry.seq, initialRows.get(entry.seq)!);
    }
  }
  snapshot.pairing.retain(messages(snapshot.requests));
  rebuildEntries(snapshot, ordered);
}

function appendRows(snapshot: NavigationSnapshot, rows: ModelContextNavigationRow[]): boolean {
  if (rows.length === 0) {
    return true;
  }
  let leafId = snapshot.leafId;
  let appendParentId = snapshot.appendParentId;
  const entries: ContextEntry[] = [];
  for (const row of rows) {
    const entry = row.entry;
    if (
      ![
        "message",
        "thinking_level_change",
        "model_change",
        "custom",
        "custom_message",
        "label",
        "session_info",
      ].includes(entry.type) ||
      (entry.type === "custom" && entry.customType === BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE) ||
      (entry.type === "custom" &&
        entry.customType === "openclaw.system-prompt" &&
        typeof entry.data === "object" &&
        entry.data !== null &&
        "restart" in entry.data &&
        entry.data.restart === true) ||
      ("appendMode" in entry && entry.appendMode === "side") ||
      (Object.hasOwn(entry, "parentId") &&
        entry.parentId !== leafId &&
        entry.parentId !== appendParentId)
    ) {
      return false;
    }
    const normalized = entry.parentId === leafId ? entry : { ...entry, parentId: leafId };
    entries.push(normalized);
    leafId = entry.id;
    appendParentId = entry.id;
  }
  if (!snapshot.pairing.append(messages(collectSessionModelContextRequests(entries)))) {
    return false;
  }
  for (const [index, entry] of entries.entries()) {
    if (isModelContextSource(entry)) {
      snapshot.model = entry;
    }
    if (entry.type === "thinking_level_change") {
      snapshot.thinking = entry;
    }
    const requests = collectSessionModelContextRequests([entry]);
    snapshot.requests.push(...requests);
    const pending = entry.type === "message" && isPendingBackgroundResultMessage(entry.message);
    if (pending) {
      snapshot.pending.push({ entry, omitCheckpoint: false });
    }
    if (requests.length || pending) {
      snapshot.rows.set(entry.seq, { ...rows[index]!, entry });
    }
  }
  snapshot.leafId = leafId;
  snapshot.appendParentId = appendParentId;
  trimRequests(snapshot, [...snapshot.entries, ...entries]);
  return true;
}

const MAX_METADATA_ONLY_GENERATIONS = 128;
const metadataOnlyGenerations: SqliteDatabaseAdmissionKey<Map<string, string>> = {
  name: "transcript.metadata-only-generations",
  schemaDependent: true,
  mapCapacity: MAX_METADATA_ONLY_GENERATIONS,
  read(value) {
    // SAFETY: Only publishMetadataOnlyGenerationChange writes this map of generation strings.
    return value instanceof Map ? (value as Map<string, string>) : undefined;
  },
};
const generationLink = (sessionId: string, generation: string) => `${sessionId}\0${generation}`;

export function publishMetadataOnlyGenerationChange(
  database: EngineConnection,
  sessionId: string,
  generations: { previous: string; next: string },
): void {
  if (isPostgresSqlConnection(database)) {
    return;
  }
  publishSqliteDatabaseAdmission(
    database,
    metadataOnlyGenerations,
    new Map([[generationLink(sessionId, generations.previous), generations.next]]),
  );
}

export function refreshMetadataOnlyGenerations(database: EngineConnection): void {
  if (isPostgresSqlConnection(database) || sqlPublicationAnchor(database).isTransaction) {
    return;
  }
  try {
    getSqliteDatabaseAdmission(database, metadataOnlyGenerations);
  } catch (error) {
    if (!(error instanceof SqliteWorkerError && error.code === "unavailable")) {
      throw error;
    }
    assertSqliteDatabaseAdmissionWaitActive();
  }
}

function reachesGenerationThroughMetadataOnlyRewrites(
  database: EngineConnection,
  sessionId: string,
  from: string,
  to: string,
): boolean {
  const links = isPostgresSqlConnection(database)
    ? undefined
    : getSqliteDatabaseAdmission(database, metadataOnlyGenerations);
  if (!links) {
    return false;
  }
  let current: string | undefined = from;
  for (let steps = 0; current !== undefined && steps < MAX_METADATA_ONLY_GENERATIONS; steps += 1) {
    current = links.get(generationLink(sessionId, current));
    if (current === to) {
      return true;
    }
  }
  return false;
}

export function readModelContextNavigationRevision(
  database: EngineConnection,
  sessionId: string,
): number | string | undefined {
  const revision = readSqliteDatabaseWriteRevision(database, { requireSettled: true });
  // A standalone worker can predate this database. An inherited revision still
  // counts, even without a relay, and an unsettled writer must block reuse.
  if (
    revision === undefined &&
    !isPostgresSqlConnection(database) &&
    !canShareSqliteDatabaseAdmissions() &&
    readSqliteDatabaseWriteRevision(database) === undefined
  ) {
    return "version-only";
  }
  if (revision === undefined || isPostgresSqlConnection(database)) {
    return revision;
  }
  // Page rewrites also publish the session scope. A different chat can commit
  // during a long read without changing this snapshot's rows or page receipts.
  const token = readSqliteDatabaseScopedWriteToken(database, [
    sqliteSessionIdWriteScope(sessionId),
  ]);
  return revision === readSqliteDatabaseWriteRevision(database, { requireSettled: true })
    ? (token ?? revision)
    : undefined;
}

export function readModelContextNavigationPages(params: {
  database: EngineConnection;
  navigationWriteRevision: ReturnType<typeof readModelContextNavigationRevision>;
  sessionId: string;
  version: SessionTranscriptContextVersion;
  through: number;
  anchorId?: string;
  maxEvents?: number;
  readCompacted?: () =>
    | {
        rows: Map<number, ModelContextNavigationRow>;
        entries: ContextEntry[];
        observedSeqs: number[];
      }
    | undefined;
  readRows: (after: number, through: number) => Iterable<ModelContextNavigationRow>;
}) {
  const {
    database,
    navigationWriteRevision,
    sessionId,
    version,
    through,
    anchorId,
    maxEvents,
    readRows,
  } = params;
  const cache = navigationCache(database);
  const existing = cache.peek(sessionId);
  // Page receipts are live while SQL rows are pinned. Cache them together only
  // if no relevant write spanned the read snapshot and receipt collection.
  const receiptsMatchSnapshot = () =>
    navigationWriteRevision !== undefined &&
    navigationWriteRevision === readModelContextNavigationRevision(database, sessionId);
  const cacheable =
    version.generation !== null &&
    maxEvents !== undefined &&
    !hasUncommittedSqliteWrites(database) &&
    receiptsMatchSnapshot() &&
    (anchorId === undefined || existing === undefined || existing.anchorId !== undefined);
  let snapshot = cacheable ? existing : undefined;
  const unchanged =
    snapshot !== undefined &&
    version.rawSeq !== null &&
    version.updatedAt !== null &&
    sameSessionTranscriptContextVersion(snapshot.version, version);
  if (
    snapshot?.sessionId !== sessionId ||
    (snapshot.version.generation !== version.generation &&
      (snapshot.version.generation === null ||
        version.generation === null ||
        !reachesGenerationThroughMetadataOnlyRewrites(
          database,
          sessionId,
          snapshot.version.generation,
          version.generation,
        ))) ||
    (maxEvents !== undefined && snapshot.maxEvents < maxEvents) ||
    snapshot.anchorId !== anchorId ||
    (navigationWriteRevision === "version-only" && (snapshot.through !== through || !unchanged)) ||
    through < snapshot.through ||
    (anchorId !== undefined && anchorId !== snapshot.leafId)
  ) {
    snapshot = undefined;
  }
  const readPageToken = (pageIndex: number) =>
    readSqliteDatabaseScopedWriteToken(database, [
      modelContextPageWriteScope(sessionId, pageIndex * MODEL_CONTEXT_PAGE_SIZE),
    ]);
  const rememberPage = (pages: Map<number, NavigationPage>, seq: number) => {
    const pageIndex = Math.floor(seq / MODEL_CONTEXT_PAGE_SIZE);
    if (!pages.has(pageIndex)) {
      pages.set(pageIndex, { token: readPageToken(pageIndex), bytes: 0 });
    }
  };
  const refresh: Array<{ after: number; through: number }> = [];
  const addRange = (after: number, end: number) => {
    const previous = refresh.at(-1);
    if (previous?.through === after) {
      previous.through = end;
    } else {
      refresh.push({ after, through: end });
    }
  };
  if (snapshot) {
    // Refresh mutates the pages in place. Republish only after validating the receipts.
    cache.delete(sessionId);
    let dirtyPages = 0;
    for (const [pageIndex, page] of snapshot.pages) {
      const token = readPageToken(pageIndex);
      if (page.token !== token || (token === undefined && !unchanged)) {
        dirtyPages++;
        if (snapshot.compacted && dirtyPages === snapshot.pages.size) {
          snapshot = undefined;
          break;
        }
        page.token = token;
        addRange(
          pageIndex * MODEL_CONTEXT_PAGE_SIZE - 1,
          Math.min((pageIndex + 1) * MODEL_CONTEXT_PAGE_SIZE - 1, snapshot.through),
        );
      }
    }
  }
  if (snapshot) {
    if (through > snapshot.through) {
      addRange(snapshot.through, through);
    }
    const appended: ModelContextNavigationRow[] = [];
    for (const range of refresh) {
      const prefixBytes = new Map<number, number>();
      for (const row of readRows(range.after, range.through)) {
        if (row.entry.seq > snapshot.through) {
          appended.push(row);
          rememberPage(snapshot.pages, row.entry.seq);
        } else {
          const retained = snapshot.rows.get(row.entry.seq);
          if (retained) {
            snapshot.rows.set(row.entry.seq, { ...row, entry: retained.entry });
          }
        }
        const pageIndex = Math.floor(row.entry.seq / MODEL_CONTEXT_PAGE_SIZE);
        const flags =
          snapshot.pages.get(pageIndex)!.membership?.[row.entry.seq % MODEL_CONTEXT_PAGE_SIZE] ?? 0;
        if (flags) {
          const bytes = rowBytes(row, (flags & 2) !== 0);
          prefixBytes.set(pageIndex, (prefixBytes.get(pageIndex) ?? 0) + bytes);
        }
      }
      for (const [pageIndex, bytes] of prefixBytes) {
        const page = snapshot.pages.get(pageIndex)!;
        snapshot.prefixBytes += bytes - page.bytes;
        page.bytes = bytes;
      }
    }
    if (appendRows(snapshot, appended) && receiptsMatchSnapshot()) {
      snapshot.version = { ...version };
      snapshot.through = through;
      cache.set(sessionId, snapshot);
      return {
        rows: snapshot.rows,
        entries: snapshot.entries,
        anchorFound: true,
        prepared: {
          requests: snapshot.requests,
          prefix: {
            count: snapshot.prefixCount,
            bytes: snapshot.prefixBytes,
            hasUser: snapshot.prefixHasUser,
            pairing: snapshot.pairing.read(),
          },
        },
      };
    }
  }
  const compacted = params.readCompacted?.();
  const rows = compacted?.rows ?? new Map<number, ModelContextNavigationRow>();
  let entries: ContextEntry[];
  let leafId: string | null;
  let appendParentId: string | null;
  let anchorFound: boolean;
  if (compacted) {
    entries = compacted.entries;
    leafId = entries.at(-1)?.id ?? null;
    appendParentId = leafId;
    anchorFound = true;
  } else {
    for (const row of readRows(-1, through)) {
      rows.set(row.entry.seq, row);
    }
    const tree = scanSessionTranscriptTree(Array.from(rows.values(), (row) => row.entry));
    const branch = selectSessionTranscriptTreePathNodes(tree, anchorId ?? tree.leafId).map(
      ({ entry, parentId }) => {
        entry.parentId = parentId;
        return entry;
      },
    );
    entries = normalizeSessionContextEntryBoundaries(branch, tree.nodes);
    leafId = tree.leafId;
    appendParentId = tree.appendParentId;
    anchorFound = anchorId === undefined || tree.byId.has(anchorId);
  }
  if (cacheable && anchorFound) {
    const pages = new Map<number, NavigationPage>();
    for (const seq of compacted?.observedSeqs ?? rows.keys()) {
      rememberPage(pages, seq);
    }
    if (compacted && [...pages.values()].some((page) => page.token === undefined)) {
      return { rows, entries, anchorFound, prepared: undefined };
    }
    const requests = collectSessionModelContextRequests(entries);
    const pending = collectSessionPendingBackgroundResultRequests(entries);
    snapshot = {
      sessionId,
      version: { ...version },
      through,
      maxEvents,
      anchorId,
      leafId: anchorId ?? leafId,
      appendParentId,
      compacted: compacted !== undefined,
      pages,
      rows: new Map(),
      requests,
      pending,
      entries: [],
      prefixCount: 0,
      prefixBytes: 0,
      prefixHasUser: false,
      model: entries.findLast(isModelContextSource),
      thinking: entries.findLast((entry) => entry.type === "thinking_level_change"),
      pairing: createModelContextPairing(messages(requests), messages(requests.slice(-maxEvents))),
    };
    trimRequests(snapshot, entries, rows);
    if (receiptsMatchSnapshot()) {
      cache.set(sessionId, snapshot);
    }
  }
  return { rows, entries, anchorFound, prepared: undefined };
}
