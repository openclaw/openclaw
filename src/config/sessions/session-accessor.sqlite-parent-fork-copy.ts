import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  createSqliteQueryCache,
  prepareSqliteQueryTakeFirstSync,
} from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope-helpers.js";
import type { ResolvedTranscriptScope } from "./session-accessor.sqlite-scope.js";
import { readTranscriptGenerationInTransaction } from "./session-accessor.sqlite-transcript-state.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import { assertSessionTranscriptHot } from "./session-cold-storage-state.js";
import type {
  ParentForkInheritedTranscript,
  PreparedCreationTranscript,
} from "./session-parent-fork-copy.types.js";
import {
  readTranscriptPayload,
  readTranscriptStorageEncoding,
  type PreparedTranscriptPayload,
} from "./transcript-payload.js";

export class ParentForkSourceChangedError extends Error {
  constructor(sessionId: string) {
    super(`Parent fork source transcript changed before the fork was written: ${sessionId}`);
    this.name = "ParentForkSourceChangedError";
  }
}

const getSourceRowReader = createSqliteQueryCache((db: EngineConnection) =>
  prepareSqliteQueryTakeFirstSync<
    { sessionId: string; seq: number },
    PreparedTranscriptPayload["payload"]
  >(db, (parameter) =>
    getSessionKysely(db)
      .selectFrom("transcript_events")
      .select([
        "event_json",
        "event_zstd",
        "event_utf8_bytes",
        "navigation_json",
        "navigation_type",
        "navigation_custom_type",
        "navigation_display",
        "message_role",
        "navigation_last_type",
        "navigation_last_custom_type",
        "navigation_valid",
      ])
      .where(
        "session_id",
        "=",
        parameter((params) => params.sessionId),
      )
      .where(
        "seq",
        "=",
        parameter((params) => params.seq),
      ),
  ),
);

function* expandInheritedTranscript(
  database: OpenClawAgentDatabase,
  inherited: ParentForkInheritedTranscript,
  storedPayloads: WeakMap<object, PreparedTranscriptPayload>,
): Iterable<TranscriptEvent> {
  const { sourceSessionId } = inherited;
  assertSessionTranscriptHot(database.db, sourceSessionId);
  if (
    (readTranscriptGenerationInTransaction(database, sourceSessionId) ?? null) !==
    inherited.generation
  ) {
    throw new ParentForkSourceChangedError(sourceSessionId);
  }
  const readRow = getSourceRowReader(database.db);
  const storageEncoding = readTranscriptStorageEncoding(database.db);
  for (const planned of inherited.rows) {
    if ("event" in planned) {
      yield planned.event;
      continue;
    }
    const row = readRow({ sessionId: sourceSessionId, seq: planned.seq });
    if (!row) {
      throw new ParentForkSourceChangedError(sourceSessionId);
    }
    const eventJson = readTranscriptPayload(row);
    const stored: unknown = JSON.parse(eventJson);
    if (!isRecord(stored) || (planned.id !== undefined && stored.id !== planned.id)) {
      throw new ParentForkSourceChangedError(sourceSessionId);
    }
    const parentChanged = "parentId" in planned && stored.parentId !== planned.parentId;
    const boundaryChanged =
      "firstKeptEntryId" in planned && stored.firstKeptEntryId !== planned.firstKeptEntryId;
    if (parentChanged || boundaryChanged) {
      yield {
        ...stored,
        ...(parentChanged ? { parentId: planned.parentId } : {}),
        ...(boundaryChanged ? { firstKeptEntryId: planned.firstKeptEntryId } : {}),
      };
      continue;
    }
    if (row.event_json !== null || row.event_zstd !== null) {
      storedPayloads.set(stored, { eventJson, storageEncoding, payload: row });
    }
    yield stored;
  }
}

export function appendPreparedTranscriptInTransaction(
  database: OpenClawAgentDatabase,
  scope: ResolvedTranscriptScope,
  prepared: PreparedCreationTranscript,
): number {
  const { events, inheritedTranscript } = prepared;
  if (!inheritedTranscript) {
    return appendTranscriptEventsInTransaction(database, scope, events);
  }
  const header = events[0];
  if (!isRecord(header) || header.type !== "session") {
    throw new Error("Inherited parent fork rows require the child transcript header first");
  }
  const storedPayloads = new WeakMap<object, PreparedTranscriptPayload>();
  return appendTranscriptEventsInTransaction(
    database,
    scope,
    (function* () {
      yield header;
      yield* expandInheritedTranscript(database, inheritedTranscript, storedPayloads);
      yield* events.slice(1);
    })(),
    { storedPayloads },
  );
}
