import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import type { OpenClawAgentDatabaseReadOnlyResult } from "../../state/openclaw-agent-db-readonly-open.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";
import { readTranscriptContextVersionInTransaction } from "./session-accessor.sqlite-transcript-state.js";
import { readHotSessionTranscriptSnapshot } from "./session-cold-storage-state.js";
import { SessionTranscriptColdError } from "./session-transcript-cold-error.js";
import type { SessionTranscriptContextVersion } from "./session-transcript-context-version.types.js";
import {
  TRANSCRIPT_PAYLOAD_SLICE_BYTES,
  POSTGRES_TRANSCRIPT_SLICE_ROWS,
  iterateTranscriptPayloadRows,
} from "./session-transcript-read-bytes.js";
import { readTranscriptPayload } from "./transcript-payload.js";

type ExportDatabase = Pick<OpenClawAgentDatabase, "db" | "path">;

type DeferredTranscriptRows = {
  deferred?: { afterSeq?: number; throughSeq: number; version: SessionTranscriptContextVersion };
};

type TranscriptPayloadSlice = { payloads: Array<string | undefined>; resumeAfterSeq?: number };

type TranscriptExportSliceParams<Snapshot> = {
  sessionId: string;
  transaction: <T>(read: (database: ExportDatabase) => T) => OpenClawAgentDatabaseReadOnlyResult<T>;
  readHead: (database: ExportDatabase, slicing?: { deferAboveBytes: number }) => Snapshot | "cold";
  batchHead?: Snapshot;
  projectEvent?: (event: TranscriptEvent) => TranscriptEvent;
  /** Finish the fixed row range after appends and metadata edits. Raw event readers must not set it. */
  allowAppends?: boolean;
};

export class SessionTranscriptExportChangedError extends Error {
  constructor(readonly sessionId: string) {
    super(`Session transcript ${sessionId} changed during a sliced export`);
    this.name = "SessionTranscriptExportChangedError";
  }
}

export function openTranscriptExportInSlices<
  Snapshot extends DeferredTranscriptRows & { events: TranscriptEvent[] },
>(params: TranscriptExportSliceParams<Snapshot>) {
  const { sessionId, transaction, batchHead, projectEvent } = params;
  const isUnchanged = params.allowAppends
    ? isSameTranscriptHistory
    : isSameTranscriptContextVersion;
  const first = transaction((database) => {
    const snapshot =
      batchHead?.deferred &&
      isSameTranscriptContextVersion(
        readTranscriptContextVersionInTransaction(database, sessionId),
        batchHead.deferred.version,
      )
        ? batchHead
        : hotExportSnapshot(sessionId, params.readHead(database, { deferAboveBytes: 0 }));
    const { deferred } = snapshot;
    return {
      snapshot,
      slice:
        deferred && readTranscriptPayloadSlice(database, sessionId, deferred, deferred.afterSeq),
    };
  });
  if (!first.found) {
    return undefined;
  }
  const { deferred, events: headEvents, ...snapshot } = first.value.snapshot;
  let firstSlice = first.value.slice;
  function* events(): Generator<TranscriptEvent, void, undefined> {
    yield* headEvents;
    let slice = firstSlice;
    firstSlice = undefined;
    while (slice) {
      const { payloads } = slice;
      for (let index = 0; index < payloads.length; index++) {
        const event: TranscriptEvent = JSON.parse(payloads[index]!);
        payloads[index] = undefined;
        yield projectEvent ? projectEvent(event) : event;
      }
      const afterSeq = slice.resumeAfterSeq;
      if (afterSeq === undefined || !deferred) {
        return;
      }
      const next = transaction((database) =>
        isUnchanged(
          readTranscriptContextVersionInTransaction(database, sessionId),
          deferred.version,
        )
          ? readTranscriptPayloadSlice(database, sessionId, deferred, afterSeq)
          : undefined,
      );
      if (!next.found || !next.value) {
        throw new SessionTranscriptExportChangedError(sessionId);
      }
      slice = next.value;
    }
  }
  return { snapshot, events: events() };
}

export function readTranscriptExportInSlices<
  Snapshot extends DeferredTranscriptRows & { events: TranscriptEvent[] },
>(params: TranscriptExportSliceParams<Snapshot> & { projection?: "reset-boundary" }) {
  const { sessionId, transaction } = params;
  const readWhole = () => {
    const whole = transaction((database) =>
      hotExportSnapshot(sessionId, params.readHead(database)),
    );
    if (!whole.found) {
      return undefined;
    }
    const { deferred: _deferred, ...snapshot } = whole.value;
    return snapshot;
  };
  if (params.projection === "reset-boundary") {
    return readWhole();
  }
  const opened = openTranscriptExportInSlices(params);
  if (!opened) {
    return undefined;
  }
  try {
    return { ...opened.snapshot, events: [...opened.events] };
  } catch (error) {
    if (!(error instanceof SessionTranscriptExportChangedError)) {
      throw error;
    }
    return readWhole();
  }
}

function hotExportSnapshot<Snapshot>(sessionId: string, snapshot: Snapshot | "cold"): Snapshot {
  if (snapshot === "cold") {
    throw new SessionTranscriptColdError(sessionId);
  }
  return snapshot;
}

function readTranscriptPayloadSlice(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  { throughSeq }: { throughSeq: number },
  afterSeq: number | undefined,
): TranscriptPayloadSlice {
  return readHotSessionTranscriptSnapshot(database, sessionId, "events", () => {
    const slice: TranscriptPayloadSlice = { payloads: [] };
    let bytes = 0;
    const postgres = isPostgresSqlConnection(database.db);
    const rows = iterateTranscriptPayloadRows(
      database.db,
      sessionId,
      (page) => page.select(["event_json", "event_zstd", "event_utf8_bytes"]),
      { afterSeq, throughSeq },
    );
    for (const row of rows) {
      slice.payloads.push(readTranscriptPayload(row));
      bytes += row.payload_bytes;
      if (
        bytes >= TRANSCRIPT_PAYLOAD_SLICE_BYTES ||
        (postgres &&
          slice.payloads.length === POSTGRES_TRANSCRIPT_SLICE_ROWS &&
          row.seq < throughSeq)
      ) {
        slice.resumeAfterSeq = row.seq;
        break;
      }
    }
    return slice;
  });
}

function isSameTranscriptHistory(
  left: SessionTranscriptContextVersion,
  right: SessionTranscriptContextVersion,
): boolean {
  return left.generation === null
    ? isSameTranscriptContextVersion(left, right)
    : left.generation === right.generation;
}

function isSameTranscriptContextVersion(
  left: SessionTranscriptContextVersion,
  right: SessionTranscriptContextVersion,
): boolean {
  return (
    left.generation === right.generation &&
    left.rawSeq === right.rawSeq &&
    left.updatedAt === right.updatedAt
  );
}
