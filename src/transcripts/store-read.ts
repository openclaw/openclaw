import { createHash } from "node:crypto";
import {
  asSafeIntegerInRange,
  parseDateStringTimestampMs,
} from "@openclaw/normalization-core/number-coercion";
import { expressionBuilder, type Expression, type SqlBool } from "kysely";
import {
  TRANSCRIPTS_EXPORT_MAX_BYTES,
  TRANSCRIPTS_LEGACY_MAX_UTTERANCES,
  TRANSCRIPTS_PAGE_DEFAULT,
  TRANSCRIPTS_PAGE_MAX,
  TRANSCRIPTS_LIST_MAX,
  TRANSCRIPTS_RESULT_MAX_BYTES,
  type TranscriptUtterance,
  type TranscriptsListParams,
  type TranscriptsGetParams,
} from "../../packages/gateway-protocol/src/schema/transcripts.js";
import {
  jsonExtractText,
  jsonArrayFrom,
  jsonRemoveKey,
} from "../infra/database-engine/json-values.js";
import { engineStringPosition } from "../infra/database-engine/scalar.js";
import { executeSqliteQueryTakeFirstSync, iterateSqliteQuerySync } from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import type { TranscriptSessionDescriptor } from "./provider-types.js";
import { projectTranscriptSession } from "./read.js";
import { createTranscriptSpeakerLabels } from "./speaker-labels.js";
import {
  meetingTranscriptDb,
  meetingTranscriptSessionQuery,
  meetingTranscriptUtteranceQuery,
  sessionFromRow,
} from "./store-sqlite.js";
import type { TranscriptReadEntry, TranscriptReadNotes } from "./store-types.js";
import type { TranscriptsSummary } from "./summary.js";

export class TranscriptLibraryError extends Error {
  constructor(
    readonly type:
      | "transcript_invalid_cursor"
      | "transcript_invalid_filter"
      | "transcript_session_not_found"
      | "transcript_result_too_large"
      | "transcript_export_too_large",
    message: string,
    readonly maxBytes?: number,
  ) {
    super(message);
  }
}

export function cursorScope(values: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

export function encodeCursor(scope: string, position: [string, string] | [number]): string {
  return Buffer.from(JSON.stringify([1, scope, ...position])).toString("base64url");
}

export function decodeCursor(cursor: string | undefined, scope: string): unknown[] | undefined {
  if (cursor === undefined) {
    return undefined;
  }
  try {
    if (cursor.length > TRANSCRIPTS_RESULT_MAX_BYTES || !/^[A-Za-z0-9_-]+$/u.test(cursor)) {
      throw new Error();
    }
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (Array.isArray(value) && value[0] === 1 && value[1] === scope) {
      return value.slice(2);
    }
  } catch {
    /* Invalid or cross-query cursors are never used as selectors. */
  }
  throw new TranscriptLibraryError(
    "transcript_invalid_cursor",
    "Invalid transcript cursor; restart pagination with the current filters.",
  );
}

function transcriptPageLimit(limit = TRANSCRIPTS_PAGE_DEFAULT, max = TRANSCRIPTS_PAGE_MAX): number {
  if (!Number.isInteger(limit) || limit < 1 || limit > max) {
    throw new TranscriptLibraryError(
      "transcript_invalid_filter",
      `Transcript page limit must be between 1 and ${max}.`,
    );
  }
  return limit;
}

export function assertTranscriptByteLimit(
  text: string,
  maxBytes = TRANSCRIPTS_RESULT_MAX_BYTES,
): void {
  assertTranscriptByteCount(Buffer.byteLength(text, "utf8"), maxBytes);
}

export function assertTranscriptByteCount(
  bytes: number,
  maxBytes = TRANSCRIPTS_RESULT_MAX_BYTES,
  exporting = false,
): void {
  if (bytes > maxBytes) {
    throw new TranscriptLibraryError(
      exporting ? "transcript_export_too_large" : "transcript_result_too_large",
      exporting
        ? "Transcript exceeds the download limit; use a local transcript export."
        : "Transcript response exceeds the read limit; request a smaller page or use a local transcript export.",
      maxBytes,
    );
  }
}

export type TranscriptReadPurpose = "page" | "export" | "legacy";

function byteLimit(purpose: TranscriptReadPurpose) {
  // The shipped unpaged reader bounded rows and projected text, not raw stored
  // inputs. Its public result budget is enforced after projection in library.ts.
  return purpose === "legacy"
    ? undefined
    : purpose === "export"
      ? TRANSCRIPTS_EXPORT_MAX_BYTES
      : TRANSCRIPTS_RESULT_MAX_BYTES;
}

function assertReadBytes(bytes: number, purpose: TranscriptReadPurpose) {
  const maxBytes = byteLimit(purpose);
  if (maxBytes !== undefined) {
    assertTranscriptByteCount(bytes, maxBytes, purpose === "export");
  }
}

function textBytes(...values: Expression<unknown>[]) {
  const eb = expressionBuilder();
  const bytes = values.reduce<Expression<number>>(
    (sum, value) => eb(sum, "+", eb.fn.coalesce(eb.fn<number>("octet_length", [value]), eb.val(0))),
    eb.val(0),
  );
  return eb.parens(bytes);
}

function boundedText<T extends string | null>(
  value: Expression<T>,
  bytes: Expression<number>,
  maxBytes: number | undefined,
) {
  if (maxBytes === undefined) {
    return expressionBuilder().parens(value);
  }
  // CASE pairs the size decision with its payload in one statement. The empty
  // branch preserves the row; callers reject its byte count before decoding.
  return expressionBuilder().case().when(bytes, "<=", maxBytes).then(value).else("").end();
}

function transcriptSpeakerObservationRows(
  utterances: ReturnType<typeof meetingTranscriptUtteranceQuery>,
) {
  return utterances
    .select(["speaker_id", "speaker_label"])
    .select((u) => u.fn.min<number>("sequence").as("first_sequence"))
    .where("speaker_label", "is not", null)
    .where("speaker_label", "!=", "")
    .groupBy(["speaker_id", "speaker_label"])
    .orderBy((u) => u.fn.min("sequence"), "asc");
}

type TranscriptSpeakerRosterRow = {
  speaker_key: number | null;
  speaker_label: string | null;
};

function transcriptSpeakerRosterRows(
  database: EngineConnection,
  utterances: ReturnType<typeof meetingTranscriptUtteranceQuery>,
) {
  const groups = transcriptSpeakerObservationRows(utterances);
  return meetingTranscriptDb(database)
    .selectFrom(groups.as("speaker_groups"))
    .select(["speaker_label", "first_sequence"])
    .select((eb) =>
      eb
        .case()
        .when("speaker_id", "is", null)
        .then(eb.val(null))
        .when("speaker_id", "=", "")
        .then(eb.val(null))
        .else(
          eb.fn.min<number>("first_sequence").over((window) => window.partitionBy("speaker_id")),
        )
        .end()
        .as("speaker_key"),
    )
    .orderBy("first_sequence", "asc");
}

/**
 * Streams first-seen label variants in session order. The resolver keeps the
 * first usable label per source identity, so SQL never reimplements terminal
 * text sanitation.
 * Resolver state is proportional to distinct source identities/display labels,
 * never transcript speech bytes or a materialized roster payload.
 */
export function iterateTranscriptSpeakerObservations(
  database: EngineConnection,
  session: Pick<TranscriptSessionDescriptor, "sessionId" | "startedAt">,
) {
  return iterateSqliteQuerySync(
    database,
    transcriptSpeakerObservationRows(meetingTranscriptUtteranceQuery(database, session)),
  );
}

function readQuery(
  database: EngineConnection,
  query: ReturnType<typeof meetingTranscriptSessionQuery>,
  purpose: TranscriptReadPurpose = "page",
) {
  const eb = expressionBuilder(query);
  const notes = eb
    .selectFrom("meeting_transcript_summaries as notes")
    .whereRef("notes.session_id", "=", "meeting_transcript_sessions.session_id")
    .whereRef("notes.session_started_at", "=", "meeting_transcript_sessions.started_at");
  const overview = notes.select("notes.overview").$asScalar();
  const summarySource = notes
    .select((n) => jsonExtractText(database, n.ref("notes.summary_json"), "source").as("source"))
    .$asScalar();
  const utterances = meetingTranscriptDb(database)
    .selectFrom("meeting_transcript_utterances")
    .where(
      "meeting_transcript_utterances.session_id",
      "=",
      eb.ref("meeting_transcript_sessions.session_id"),
    )
    .where(
      "meeting_transcript_utterances.session_started_at",
      "=",
      eb.ref("meeting_transcript_sessions.started_at"),
    );
  // Group source identities in SQL, then assign display suffixes after the
  // existing byte gate. A label is not an identity: distinct source IDs may
  // share it, while label-only imports remain distinct from those IDs.
  const speakers = transcriptSpeakerRosterRows(database, utterances);
  const participants = jsonArrayFrom(database, speakers, ["first_sequence"]).$castTo<string>();
  const lastAt = utterances
    .select((u) => u.fn.coalesce("ended_at", "started_at").as("at"))
    .orderBy("sequence", "desc")
    .limit(1)
    .$asScalar();
  const identityBytes = textBytes(eb.ref("session_id"), eb.ref("started_at"), eb.ref("selector"));
  const bytes = textBytes(
    eb.ref("session_id"),
    eb.ref("started_at"),
    eb.ref("selector"),
    eb.ref("source_json"),
    eb.ref("metadata_json"),
    eb.ref("title"),
    eb.ref("stopped_at"),
    lastAt,
    overview,
    summarySource,
    participants,
  );
  const maxBytes = byteLimit(purpose);
  const columns = (payloadBytes: Expression<number>) =>
    [
      boundedText(eb.ref("session_id"), identityBytes, maxBytes).as("session_id"),
      boundedText(eb.ref("started_at"), identityBytes, maxBytes).as("started_at"),
      boundedText(eb.ref("selector"), identityBytes, maxBytes).as("selector"),
      boundedText(eb.ref("source_json"), payloadBytes, maxBytes).as("source_json"),
      boundedText(eb.ref("metadata_json"), payloadBytes, maxBytes).as("metadata_json"),
      boundedText(eb.ref("title"), payloadBytes, maxBytes).as("title"),
      boundedText(eb.ref("stopped_at"), payloadBytes, maxBytes).as("stopped_at"),
      boundedText(lastAt, payloadBytes, maxBytes).as("last_utterance_at"),
      boundedText(overview, payloadBytes, maxBytes).as("overview"),
      boundedText(summarySource, payloadBytes, maxBytes).as("summary_source"),
      boundedText(participants, payloadBytes, maxBytes).as("participants_json"),
      eb.parens(payloadBytes).as("payload_bytes"),
      identityBytes.as("identity_bytes"),
      utterances
        .select((u) => u.fn.countAll<number>().as("count"))
        .$asScalar()
        .as("utterance_count"),
      "updated_at_ms",
      eb.exists(notes.select("notes.session_id")).as("has_summary"),
    ] as const;
  if (maxBytes === undefined) {
    return query.select(columns(bytes));
  }
  // Reuse byte counts across payload guards without retaining unbounded bodies.
  const measured = meetingTranscriptDb(database)
    .with(
      (cte) => cte("read_sizes").materialized(),
      () =>
        query.select([
          "session_id as read_session_id",
          "started_at as read_started_at",
          bytes.as("payload_bytes"),
        ]),
    )
    .selectFrom("read_sizes")
    .innerJoin("meeting_transcript_sessions", (join) =>
      join
        .onRef("meeting_transcript_sessions.session_id", "=", "read_sizes.read_session_id")
        .onRef("meeting_transcript_sessions.started_at", "=", "read_sizes.read_started_at"),
    );
  return measured.select((sizes) => columns(sizes.ref("read_sizes.payload_bytes")));
}

type TranscriptReadRow = Awaited<
  ReturnType<ReturnType<typeof readQuery>["executeTakeFirstOrThrow"]>
>;

function transcriptParticipants(value: string | null): string[] {
  // SAFETY: readQuery serializes only the typed columns from transcriptSpeakerRosterRows.
  const observations = JSON.parse(value ?? "[]") as TranscriptSpeakerRosterRow[];
  const label = createTranscriptSpeakerLabels();
  const participants = new Set<string>();
  for (const observation of observations) {
    const participant = label(
      observation.speaker_key === null ? undefined : String(observation.speaker_key),
      observation.speaker_label,
    );
    if (participant) {
      participants.add(participant);
    }
  }
  return [...participants];
}

function transcriptReadEntryFromRow(
  row: TranscriptReadRow,
  purpose: TranscriptReadPurpose = "page",
): TranscriptReadEntry {
  assertReadBytes(row.payload_bytes, purpose);
  const session = sessionFromRow(row);
  const summarySource: TranscriptsSummary["source"] | undefined =
    row.summary_source === "model" || row.summary_source === "heuristic"
      ? row.summary_source
      : undefined;
  return {
    session,
    // Doctor owns historical selector repair; reads return the handle that actually resolves.
    selector: row.selector,
    hasSummary: Boolean(row.has_summary),
    utteranceCount: row.utterance_count,
    participants: transcriptParticipants(row.participants_json),
    overview: typeof row.overview === "string" ? row.overview : undefined,
    summarySource,
    updatedAt: new Date(row.updated_at_ms).toISOString(),
    lastUtteranceAt: row.last_utterance_at ?? null,
  };
}

export type TranscriptReadOptions = Omit<TranscriptsListParams, "cursor"> & {
  after?: { startedAt: string; sessionId: string };
  offset?: number;
  session?: Pick<TranscriptSessionDescriptor, "sessionId" | "startedAt">;
};

/** Chronological selection uses persisted instants; filters never turn into ownership. */
function readTranscriptPage<Entry>(
  database: EngineConnection,
  options: TranscriptReadOptions,
  project: (entry: TranscriptReadEntry) => Entry,
): TranscriptReadPage<Entry> {
  const limit = transcriptPageLimit(options.limit, TRANSCRIPTS_LIST_MAX);
  let query = meetingTranscriptDb(database).selectFrom("meeting_transcript_sessions");
  if (options.session) {
    query = query
      .where("session_id", "=", options.session.sessionId)
      .where("started_at", "=", options.session.startedAt);
  }
  if (options.offset !== undefined) {
    query = query.offset(options.offset);
  }
  if (options.providerId) {
    query = query.where("provider_id", "=", options.providerId);
  }
  if (options.accountId) {
    query = query.where("source_account_id", "=", options.accountId);
  }
  if (options.agentId) {
    query = query.where("metadata_agent_id", "=", options.agentId);
  }
  if (options.startedAfter) {
    const startedAfter = parseDateStringTimestampMs(options.startedAfter) ?? null;
    query = query.where("started_at_ms", ">=", startedAfter);
  }
  if (options.startedBefore) {
    const startedBefore = parseDateStringTimestampMs(options.startedBefore) ?? null;
    query = query.where("started_at_ms", "<", startedBefore);
  }
  if (options.after) {
    const after = options.after;
    // The original string is identity only; its persisted instant survives timezone changes.
    const cursor = executeSqliteQueryTakeFirstSync(
      database,
      meetingTranscriptSessionQuery(database, after).select("started_at_ms"),
    );
    if (!cursor) {
      throw new TranscriptLibraryError(
        "transcript_invalid_cursor",
        "Transcript cursor session no longer exists; restart pagination.",
      );
    }
    const afterTime = cursor.started_at_ms;
    query = query.where((eb) => {
      const afterIdentity = eb(
        eb.refTuple("session_id", "started_at"),
        ">",
        eb.tuple(after.sessionId, after.startedAt),
      );
      return afterTime === null
        ? eb.and([eb("started_at_ms", "is", null), afterIdentity])
        : eb.or([
            eb("started_at_ms", "<", afterTime),
            eb("started_at_ms", "is", null),
            eb.and([eb("started_at_ms", "=", afterTime), afterIdentity]),
          ]);
    });
  }
  if (options.query) {
    const search = options.query;
    query = query.where((eb) => {
      const matches = (field: Expression<string | null>): Expression<SqlBool> =>
        eb(
          engineStringPosition(
            database,
            eb.fn<string | null>("lower", [field]),
            eb.fn<string>("lower", [eb.val(search)]),
          ),
          ">",
          0,
        );
      const fields = [
        eb.ref("title"),
        eb.ref("session_id"),
        eb.ref("provider_id"),
        // Raw meeting URLs can contain credentials or tokens hidden by the public
        // projection. Search must not expose those values through result membership.
        eb.ref("source_account_id"),
        eb.ref("source_guild_id"),
        eb.ref("source_channel_id"),
        eb.ref("source_thread_ts"),
        eb.ref("source_file_id"),
      ];
      return eb.or([
        ...fields.map(matches),
        eb.exists(
          eb
            .selectFrom("meeting_transcript_summaries as notes")
            .select("notes.session_id")
            .whereRef("notes.session_id", "=", "meeting_transcript_sessions.session_id")
            .whereRef("notes.session_started_at", "=", "meeting_transcript_sessions.started_at")
            .where((notes) =>
              notes.or([
                matches(notes.ref("notes.markdown")),
                matches(notes.ref("notes.overview")),
              ]),
            ),
        ),
        eb.exists(
          eb
            .selectFrom("meeting_transcript_utterances as utterance")
            .select("utterance.session_id")
            .whereRef("utterance.session_id", "=", "meeting_transcript_sessions.session_id")
            .whereRef("utterance.session_started_at", "=", "meeting_transcript_sessions.started_at")
            .where((utterance) => matches(utterance.ref("utterance.text"))),
        ),
      ]);
    });
  }
  const keys = query
    .select(["session_id", "started_at"])
    .orderBy("started_at_ms", (order) => order.desc().nullsLast())
    .orderBy("session_id", "asc")
    .orderBy("started_at", "asc")
    .limit(limit + 1);
  // Select identities before projecting notes and participants, so the scan
  // evaluates expensive payloads only for this page and its lookahead.
  const rows = iterateSqliteQuerySync(
    database,
    readQuery(
      database,
      meetingTranscriptDb(database)
        .selectFrom("meeting_transcript_sessions")
        .where((eb) =>
          eb(
            eb.refTuple("session_id", "started_at"),
            "in",
            keys.$asTuple("session_id", "started_at"),
          ),
        ),
    )
      .orderBy("meeting_transcript_sessions.started_at_ms", (order) => order.desc().nullsLast())
      .orderBy("meeting_transcript_sessions.session_id", "asc")
      .orderBy("meeting_transcript_sessions.started_at", "asc"),
  );
  const entries: Entry[] = [];
  let bytes = 0;
  for (const row of rows) {
    // Lookahead establishes presence only, even when its payload exceeds the cap.
    if (entries.length === limit) {
      return { entries, hasMore: true };
    }
    const entry = project(transcriptReadEntryFromRow(row));
    bytes += Buffer.byteLength(JSON.stringify(entry), "utf8");
    assertTranscriptByteCount(bytes);
    entries.push(entry);
  }
  return { entries, hasMore: false };
}

/** Selectors are unique; identity and payload bounds remain in the same SQLite statement. */
export function readTranscriptEntry(
  database: EngineConnection,
  selector: string,
  purpose: TranscriptReadPurpose = "page",
) {
  const row = executeSqliteQueryTakeFirstSync(
    database,
    readQuery(
      database,
      meetingTranscriptDb(database)
        .selectFrom("meeting_transcript_sessions")
        .where("selector", "=", selector),
      purpose,
    ),
  );
  if (!row) {
    return undefined;
  }
  assertReadBytes(row.identity_bytes, purpose);
  return row.selector === selector ? transcriptReadEntryFromRow(row, purpose) : undefined;
}

export function readLatestTranscriptEntry(database: EngineConnection) {
  const row = executeSqliteQueryTakeFirstSync(
    database,
    readQuery(
      database,
      meetingTranscriptDb(database)
        .selectFrom("meeting_transcript_sessions")
        .where("next_utterance_seq", ">", 0)
        .orderBy("updated_at_ms", "desc")
        .orderBy("meeting_transcript_sessions.started_at", "desc")
        .orderBy("meeting_transcript_sessions.session_id", "asc")
        .limit(1),
    ),
  );
  return row ? transcriptReadEntryFromRow(row) : undefined;
}

export type TranscriptReadPage<Entry> = { entries: Entry[]; hasMore: boolean };
export type TranscriptLibraryPage = TranscriptReadPage<ReturnType<typeof projectTranscriptSession>>;

export function queryTranscriptReadEntries(
  database: EngineConnection,
  options: TranscriptReadOptions & { projection?: "public" },
) {
  return options.projection === "public"
    ? readTranscriptPage(database, options, projectTranscriptSession)
    : readTranscriptPage(database, options, (entry) => {
        // Reads need attribution, while provider authorization uses the unchanged source.
        const agentId = entry.session.metadata?.agentId;
        entry.session.metadata = typeof agentId === "string" ? { agentId } : undefined;
        return entry;
      });
}

function utteranceQuery(
  database: EngineConnection,
  session: TranscriptSessionDescriptor,
  purpose: TranscriptReadPurpose,
) {
  return meetingTranscriptUtteranceQuery(database, session).select((eb) => {
    const maxBytes = byteLimit(purpose);
    const utteranceId = purpose === "legacy" ? eb.val(null) : eb.ref("utterance_id");
    const bytes = textBytes(
      utteranceId,
      eb.ref("started_at"),
      eb.ref("ended_at"),
      eb.ref("speaker_id"),
      eb.ref("speaker_label"),
      eb.ref("text"),
    );
    return [
      boundedText(utteranceId, bytes, maxBytes).as("utterance_id"),
      boundedText(eb.ref("started_at"), bytes, maxBytes).as("started_at"),
      boundedText(eb.ref("ended_at"), bytes, maxBytes).as("ended_at"),
      boundedText(eb.ref("speaker_id"), bytes, maxBytes).as("speaker_id"),
      boundedText(eb.ref("speaker_label"), bytes, maxBytes).as("speaker_label"),
      boundedText(eb.ref("text"), bytes, maxBytes).as("text"),
      bytes.as("payload_bytes"),
      "sequence",
      "final",
    ];
  });
}

function transcriptReadUtteranceFromRow(
  row: Awaited<ReturnType<ReturnType<typeof utteranceQuery>["executeTakeFirstOrThrow"]>>,
): TranscriptUtterance {
  return {
    sequence: row.sequence,
    id: row.utterance_id ?? undefined,
    startedAt: row.started_at ?? undefined,
    endedAt: row.ended_at ?? undefined,
    speakerId: row.speaker_id ?? undefined,
    speakerLabel: row.speaker_label ?? undefined,
    text: row.text,
    final: row.final === null ? undefined : row.final === 1,
  };
}

function readTranscriptUtterancePage(
  database: EngineConnection,
  session: TranscriptSessionDescriptor,
  options: { limit?: number; after?: number; query?: string },
  purpose: "page" | "legacy" = "page",
) {
  const recent = purpose === "legacy";
  const limit = recent ? TRANSCRIPTS_LEGACY_MAX_UTTERANCES : transcriptPageLimit(options.limit);
  let query = utteranceQuery(database, session, purpose);
  if (options.after !== undefined) {
    query = query.where("sequence", ">", options.after);
  }
  if (options.query) {
    const search = options.query;
    query = query.where((eb) =>
      eb(
        engineStringPosition(
          database,
          eb.fn<string>("lower", [eb.ref("text")]),
          eb.fn<string>("lower", [eb.val(search)]),
        ),
        ">",
        0,
      ),
    );
  }
  const rows = iterateSqliteQuerySync(
    database,
    query.orderBy("sequence", recent ? "desc" : "asc").limit(recent ? limit : limit + 1),
  );
  const utterances: TranscriptUtterance[] = [];
  let bytes = 0;
  for (const row of rows) {
    if (utterances.length === limit) {
      return { utterances, hasMore: true };
    }
    bytes += row.payload_bytes;
    assertReadBytes(bytes, purpose);
    utterances.push(transcriptReadUtteranceFromRow(row));
  }
  return { utterances: recent ? utterances.toReversed() : utterances, hasMore: false };
}

/** Omit the duplicated transcript in SQL before materializing the stored summary. */
export function readStoredTranscriptNotes(
  database: EngineConnection,
  session: Pick<TranscriptSessionDescriptor, "sessionId" | "startedAt">,
  purpose: TranscriptReadPurpose = "page",
): TranscriptReadNotes {
  const row = executeSqliteQueryTakeFirstSync(
    database,
    meetingTranscriptDb(database)
      .selectFrom("meeting_transcript_summaries")
      .select((eb) => {
        const summary = jsonRemoveKey(database, eb.ref("summary_json"), "transcript");
        const bytes = textBytes(summary, eb.ref("markdown"));
        return [
          boundedText(summary, bytes, byteLimit(purpose)).as("summary"),
          boundedText(eb.ref("markdown"), bytes, byteLimit(purpose)).as("markdown"),
          bytes.as("payload_bytes"),
        ];
      })
      .where("session_id", "=", session.sessionId)
      .where("session_started_at", "=", session.startedAt),
  );
  if (!row) {
    return {};
  }
  assertReadBytes(row.payload_bytes, purpose);
  let summary: Omit<TranscriptsSummary, "transcript"> | undefined;
  if (row.summary) {
    // SAFETY: writeSummary/legacy import own the summary shape; this query removes only transcript.
    summary = JSON.parse(row.summary) as Omit<TranscriptsSummary, "transcript">;
  }
  return {
    summary,
    markdown: row.markdown ?? undefined,
  };
}

function requireTranscriptReadEntry(
  database: EngineConnection,
  selector: string,
  purpose: TranscriptReadPurpose,
) {
  const entry = readTranscriptEntry(database, selector, purpose);
  if (!entry) {
    throw new TranscriptLibraryError(
      "transcript_session_not_found",
      "Transcript not found; refresh the library and use its full selector.",
    );
  }
  return entry;
}

export function readTranscriptLibraryEntry(
  database: EngineConnection,
  params: TranscriptsGetParams,
) {
  const purpose: "legacy" | "page" =
    params.limit === undefined && params.cursor === undefined && params.query === undefined
      ? "legacy"
      : "page";
  const entry = requireTranscriptReadEntry(database, params.selector, purpose);
  const scope = cursorScope(["get", entry.selector, params.query]);
  const position = decodeCursor(params.cursor, scope);
  const after = asSafeIntegerInRange(position?.[0], { min: 0 });
  if (position && (position.length !== 1 || after === undefined)) {
    throw new TranscriptLibraryError(
      "transcript_invalid_cursor",
      "Invalid transcript reader cursor.",
    );
  }
  const page = params.includeUtterances
    ? readTranscriptUtterancePage(
        database,
        entry.session,
        { limit: params.limit, query: params.query, after },
        purpose,
      )
    : undefined;
  const notes = readStoredTranscriptNotes(database, entry.session, purpose);
  return { entry, page, notes, purpose, scope };
}

export type TranscriptExportRead = {
  entry: TranscriptReadEntry;
  notes: ReturnType<typeof readStoredTranscriptNotes> | undefined;
};

/** Stream canonical rows and notes in the caller's read snapshot without materializing files. */
export function* iterateTranscriptExport(
  database: EngineConnection,
  selector: string,
  includeNotes: boolean,
): Generator<TranscriptUtterance, TranscriptExportRead> {
  const entry = requireTranscriptReadEntry(database, selector, "export");
  for (const row of iterateSqliteQuerySync(
    database,
    utteranceQuery(database, entry.session, "export").orderBy("sequence", "asc"),
  )) {
    assertTranscriptByteCount(row.payload_bytes, TRANSCRIPTS_EXPORT_MAX_BYTES, true);
    yield transcriptReadUtteranceFromRow(row);
  }
  const notes = includeNotes
    ? readStoredTranscriptNotes(database, entry.session, "export")
    : undefined;
  return { entry, notes };
}
