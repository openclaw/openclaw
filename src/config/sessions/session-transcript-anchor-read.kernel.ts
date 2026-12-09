import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { sql } from "kysely";
import { jsonPathValue, jsonType } from "../../infra/database-engine/json-values.js";
import { iterateSqliteQuerySync } from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import { coerceRequiredSqliteNumber as sqliteNumber } from "../../infra/sqlite-number.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { readSessionTranscriptRunId } from "../../sessions/transcript-events.js";
import type { UserTurnTranscriptAdmissionReceipt } from "../../sessions/user-turn-transcript.types.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import type { SessionTranscriptWriteScope } from "./session-accessor.sqlite-contract.js";
import {
  readExactSessionEntryRow,
  readSessionEntryRow,
} from "./session-accessor.sqlite-entry-read.js";
import { readSessionTranscriptMetadataInDatabase } from "./session-accessor.sqlite-metadata-read.js";
import { validateSessionTranscriptContextInDatabase } from "./session-accessor.sqlite-model-context.js";
import {
  readCurrentProjectionSnapshot,
  type CurrentTranscriptProjection,
} from "./session-accessor.sqlite-projection-read.js";
import { readTranscriptEventAtSeqInTransaction } from "./session-accessor.sqlite-read.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope-helpers.js";
import type { ResolvedTranscriptScope } from "./session-accessor.sqlite-scope.js";
import {
  isOnActivePathInProjection,
  readActiveTranscriptEntryAnchorFromProjection,
  readActiveTranscriptEntryAnchorInTransaction,
} from "./session-accessor.sqlite-transcript-anchor.js";
import { readTranscriptAppendIdentities } from "./session-accessor.sqlite-transcript-identity.js";
import {
  hasSessionTranscriptMessageInDatabase,
  readTranscriptHeaderFromDatabase,
} from "./session-accessor.sqlite-transcript-metadata-read.js";
import { readTranscriptNavigationEvents } from "./session-accessor.sqlite-transcript-parent.js";
import { readSessionTranscriptWatermarkInDatabase } from "./session-accessor.sqlite-transcript-watermark.js";
import type { SessionEntrySummary } from "./session-accessor.types.js";
import { readVerifiedSessionColdChunks } from "./session-cold-storage-chunks.js";
import { decodeSessionColdRecords, SessionColdArchiveError } from "./session-cold-storage-codec.js";
import {
  readHotSessionTranscriptSnapshot,
  readSessionColdTranscript,
} from "./session-cold-storage-state.js";
import type {
  InheritedTranscriptMessage,
  SessionTranscriptAnchorEntry,
  SessionTranscriptAnchorFacts,
} from "./session-transcript-anchor-read.types.js";
import { SessionTranscriptProjectionUnavailableError } from "./session-transcript-projection-error.js";
import {
  resolveSqliteSessionTranscriptReadFence,
  runWithSessionTranscriptReadFence,
} from "./session-transcript-read-fence.js";
import { SessionTranscriptWriterClaimReboundError } from "./session-transcript-writer-claim-error.js";
import type { TranscriptEntryAnchor } from "./transcript-entry-anchor.js";
import { readInheritedThrough, readInheritedTranscriptEntrySource } from "./transcript-header.js";
import { projectTranscriptNavigationFields } from "./transcript-navigation-fields.js";
import { transcriptEventFieldsSql } from "./transcript-payload.js";
import type { InternalSessionEntry } from "./types.js";

export type SessionTranscriptAnchorSelection = {
  entryIds: readonly string[];
  inheritedMessage?: InheritedTranscriptMessage;
  activePathEntryId?: string | null;
  afterSeq?: number;
  /** Payload selection stays in the history lane and shares the anchor snapshot. */
  includeMessagesForRunId?: string;
  includeSession?: boolean;
  includeHeader?: boolean;
  includeWatermark?: boolean;
  includeMessagePresence?: boolean;
  includeMetadata?: boolean;
  contextValidation?: Parameters<typeof validateSessionTranscriptContextInDatabase>[2];
  contextAuthority?: true | { permissionMode: InternalSessionEntry["permissionMode"] };
  replayValidation?: Pick<
    SessionTranscriptWriteScope,
    "expectedLifecycleRevision" | "expectedWriterRunId"
  > & { allowInitial: boolean; admission?: UserTurnTranscriptAdmissionReceipt };
};

type AnchorMessageReader = (projection: CurrentTranscriptProjection, entryId: string) => unknown;

function readArchivedForkPrefix(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  { sessionId, messageId }: InheritedTranscriptMessage,
) {
  const archive = readSessionColdTranscript(database.db, sessionId);
  if (!archive) {
    return undefined;
  }
  let header: unknown;
  let remaining = new Set<string>();
  let idempotencyKey: string | null = null;
  const navigation: Record<string, unknown>[] = [];
  try {
    for (const chunk of readVerifiedSessionColdChunks(database.db, database.path, archive)) {
      try {
        for (const record of decodeSessionColdRecords(chunk.bytes, chunk.archive)) {
          if (record.kind === "identity" && record.row.event_id === messageId) {
            idempotencyKey = record.row.message_idempotency_key;
          } else if (record.kind === "event" && record.row.seq === 0) {
            header = JSON.parse(record.row.event_json);
            remaining = new Set(readInheritedThrough(header));
          } else if (record.kind === "event" && remaining.size > 0) {
            const event = asOptionalRecord(JSON.parse(record.row.event_json));
            if (event) {
              navigation.push(projectTranscriptNavigationFields(event));
              if (typeof event.id === "string") {
                remaining.delete(event.id);
              }
            }
          }
        }
      } catch (cause) {
        throw new SessionColdArchiveError("Cold transcript archive contains invalid records", {
          cause,
        });
      }
      if (remaining.size === 0) {
        break;
      }
    }
  } catch (error) {
    if (!(error instanceof SessionColdArchiveError)) {
      throw error;
    }
    createSubsystemLogger("sessions/history-worker").warn(error.message, { sessionId });
    return undefined;
  }
  return { header, navigation, idempotencyKey };
}

export function readSessionEntryTranscriptFacts(
  database: Pick<OpenClawAgentDatabase, "agentId" | "db" | "path">,
  request: {
    transcript?: Omit<SessionTranscriptAnchorSelection, "afterSeq" | "includeMessagesForRunId"> & {
      sessionKey: string;
      agentId?: string;
    };
    env: NodeJS.ProcessEnv;
  },
  entries: readonly SessionEntrySummary[],
): { transcript?: SessionTranscriptAnchorFacts } {
  const selection = request.transcript;
  if (!selection) {
    return {};
  }
  const entry = entries.find((row) => row.sessionKey === selection.sessionKey)?.entry;
  if (!entry) {
    return {
      transcript: {
        anchors: [],
        ...(selection.activePathEntryId !== undefined
          ? { onActivePath: selection.activePathEntryId === null }
          : {}),
      },
    };
  }
  return {
    transcript: readSessionTranscriptAnchorFactsInDatabase(
      database,
      {
        agentId: selection.agentId ?? database.agentId,
        sessionId: entry.sessionId,
        sessionKey: selection.sessionKey,
        path: database.path,
        env: request.env,
      },
      selection,
      undefined,
      undefined,
      entry,
    ),
  };
}

/** Load display policy before entering the synchronous anchor snapshot. */
export async function prepareSessionTranscriptAnchorMessageReader(
  selection: SessionTranscriptAnchorSelection,
): Promise<AnchorMessageReader | undefined> {
  if (selection.includeMessagesForRunId === undefined) {
    return undefined;
  }
  const { readSessionTranscriptHistoryEventByIdFromProjection } =
    await import("./session-accessor.sqlite-history-query.js");
  return (projection, entryId) =>
    asOptionalRecord(
      readSessionTranscriptHistoryEventByIdFromProjection(projection, entryId, {
        currentOnly: true,
        maxBytes: Number.MAX_SAFE_INTEGER,
      })?.event,
    )?.message;
}

/** The cohort's entry and optional reply-tail facts belong to the same snapshot. */
export function readSessionTranscriptAnchorFactsInDatabase(
  database: Pick<OpenClawAgentDatabase, "agentId" | "db" | "path">,
  resolved: ResolvedTranscriptScope,
  selection: SessionTranscriptAnchorSelection,
  readMessage?: AnchorMessageReader,
  projection?: CurrentTranscriptProjection,
  preparedEntry?: SessionTranscriptAnchorEntry,
  messagePresence?: true,
): SessionTranscriptAnchorFacts {
  if (
    projection &&
    (!database.db.isTransaction ||
      projection.database.db !== database.db ||
      projection.database.path !== database.path ||
      projection.database.agentId !== database.agentId ||
      projection.resolved.agentId !== resolved.agentId ||
      projection.resolved.sessionId !== resolved.sessionId ||
      projection.resolved.sessionKey !== resolved.sessionKey)
  ) {
    throw new Error("Transcript anchor projection differs from its selected session snapshot");
  }
  if (selection.includeMessagesForRunId !== undefined && !readMessage) {
    throw new Error("Transcript anchor message selection requires prepared display policy");
  }
  const read = (): SessionTranscriptAnchorFacts => {
    const readWatermark = (currentProjection = projection) =>
      currentProjection
        ? {
            generation: currentProjection.version.generation,
            maxSeq: currentProjection.version.rawSeq,
          }
        : readSessionTranscriptWatermarkInDatabase(database, resolved.sessionId);
    const contextEntry = selection.contextAuthority
      ? (preparedEntry ?? readSessionEntryRow(database, resolved.sessionKey)?.entry)
      : undefined;
    const contextAuthority = selection.contextAuthority
      ? {
          entry: contextEntry && {
            sessionId: contextEntry.sessionId,
            updatedAt: contextEntry.updatedAt,
            lifecycleRevision: contextEntry.lifecycleRevision,
            activeWriterRunId: contextEntry.activeWriterRunId,
            cliHistoryBoundary: contextEntry.cliHistoryBoundary,
            permissionMode: contextEntry.permissionMode,
          },
          watermark: readWatermark(),
        }
      : undefined;
    // Session replacement and permission refusal precede transcript-anchor refusal.
    if (
      selection.contextAuthority &&
      (!contextEntry ||
        contextEntry.sessionId !== resolved.sessionId ||
        (selection.contextAuthority !== true &&
          contextEntry.permissionMode !== selection.contextAuthority.permissionMode))
    ) {
      return { anchors: [], contextAuthority };
    }
    let replayValidated: SessionTranscriptAnchorFacts["replayValidated"];
    const replay = selection.replayValidation;
    if (replay) {
      const entry = preparedEntry ?? readSessionEntryRow(database, resolved.sessionKey)?.entry;
      if (
        !entry &&
        replay.allowInitial &&
        readTranscriptHeaderFromDatabase(database, resolved.sessionId) === undefined
      ) {
        replayValidated = "initial";
      } else if (
        !entry ||
        entry.sessionId !== resolved.sessionId ||
        (replay.expectedLifecycleRevision !== undefined &&
          entry.lifecycleRevision !== replay.expectedLifecycleRevision) ||
        (replay.expectedWriterRunId !== undefined &&
          entry.activeWriterRunId !== replay.expectedWriterRunId)
      ) {
        throw new SessionTranscriptWriterClaimReboundError();
      } else {
        replayValidated = "current";
      }
    }
    const fence = replay
      ? runWithSessionTranscriptReadFence(replay.admission, () =>
          resolveSqliteSessionTranscriptReadFence({ database, ...resolved }),
        )
      : undefined;
    const context = selection.contextValidation;
    if (context) {
      // Appends can supersede or complete a prepared replay; only snapshots retain a prefix.
      validateSessionTranscriptContextInDatabase(
        database,
        resolved,
        context,
        replay ? "exact" : "prefix",
      );
    }
    const validated = {
      ...(selection.includeMetadata
        ? { metadata: readSessionTranscriptMetadataInDatabase(database, resolved.sessionId) }
        : {}),
      ...(selection.includeMessagePresence
        ? {
            // A selected message proves presence; a bounded window cannot prove absence.
            messagePresence:
              messagePresence ??
              hasSessionTranscriptMessageInDatabase(database, resolved.sessionId),
          }
        : {}),
      ...(contextAuthority ? { contextAuthority } : {}),
      ...(context ? { contextValidated: true as const } : {}),
      ...(replayValidated ? { replayValidated } : {}),
    };
    const entry = selection.includeSession
      ? (preparedEntry ??
        readExactSessionEntryRow(database, resolved.sessionKey, "list", "canonical")?.entry)
      : undefined;
    const session = entry
      ? { sessionId: entry.sessionId, lifecycleRevision: entry.lifecycleRevision }
      : undefined;
    const sessionFacts = selection.includeSession ? { session } : {};
    const header: Pick<SessionTranscriptAnchorFacts, "header"> = {};
    if (selection.includeHeader) {
      try {
        header.header = readTranscriptHeaderFromDatabase(database, resolved.sessionId);
      } catch {
        // Lifecycle header metadata is best effort; reader admission and owner checks still fail closed.
      }
    }
    const readAnchors = (currentProjection?: CurrentTranscriptProjection) => {
      const watermark = selection.includeWatermark
        ? {
            watermark: contextAuthority?.watermark ?? readWatermark(currentProjection),
          }
        : {};
      const anchors = new Map<string, TranscriptEntryAnchor | undefined>();
      const readAnchor = (entryId: string) => {
        if (anchors.has(entryId)) {
          return anchors.get(entryId);
        }
        const anchor = currentProjection
          ? readActiveTranscriptEntryAnchorFromProjection(currentProjection, entryId)
          : readActiveTranscriptEntryAnchorInTransaction({ database, resolved, entryId });
        const value = fence && anchor && anchor.rawSeq >= fence.beforeRawSeq ? undefined : anchor;
        anchors.set(entryId, value);
        return value;
      };
      const { inheritedMessage } = selection;
      let archived: ReturnType<typeof readArchivedForkPrefix>;
      const inherited =
        inheritedMessage &&
        readInheritedTranscriptEntrySource(
          readExactSessionEntryRow(database, resolved.sessionKey, "full", "canonical")?.entry,
          inheritedMessage,
          () => {
            const retained = readTranscriptEventAtSeqInTransaction(database, resolved.sessionId, 0);
            if (retained) {
              return retained.event;
            }
            archived = readArchivedForkPrefix(database, inheritedMessage);
            return archived?.header;
          },
          (id) => (archived ? undefined : readAnchor(id)),
          (tips) => {
            if (archived) {
              return archived.navigation;
            }
            const identities = readTranscriptAppendIdentities(
              database,
              resolved.sessionId,
              tips,
              [],
            );
            const end = identities.reduce((last, row) => Math.max(last, row.seq), -1);
            return readTranscriptNavigationEvents(database, resolved.sessionId, end);
          },
          () =>
            archived
              ? archived.idempotencyKey
              : readTranscriptAppendIdentities(
                  database,
                  resolved.sessionId,
                  [inheritedMessage.messageId],
                  [],
                )[0]?.message_idempotency_key,
        );
      const selected = selection.entryIds.flatMap((entryId) => readAnchor(entryId) ?? []);
      const activePath =
        selection.activePathEntryId !== undefined && currentProjection
          ? {
              onActivePath: isOnActivePathInProjection(
                currentProjection,
                selection.activePathEntryId,
              ),
            }
          : {};
      if (selection.afterSeq === undefined) {
        return {
          anchors: selected,
          ...(inherited && { inheritedMessageSource: inherited }),
          ...activePath,
          ...validated,
          ...watermark,
          ...sessionFacts,
          ...header,
        };
      }
      const rows = readHotSessionTranscriptSnapshot(
        database,
        resolved.sessionId,
        "incremental",
        () => {
          const connection = database.db;
          const db = getSessionKysely(connection);
          if (isPostgresSqlConnection(connection)) {
            const eventField = (path: string) => {
              const identity =
                /* kysely-allow-raw: fixed literal identity column; PostgreSQL rows are never compressed. */ sql.ref<string>(
                  "transcript_events.event_json",
                );
              const jsonPath = sql.val(path);
              return /* kysely-allow-raw: string-typed JSON field, matching the SQLite field reader. */ sql`CASE WHEN ${jsonType(connection, identity, jsonPath)} = 'string' THEN ${jsonPathValue<string>(connection, identity, jsonPath)} END`;
            };
            return iterateSqliteQuerySync(
              connection,
              db
                .selectFrom("transcript_events")
                .select([
                  "seq",
                  eventField("$.id").as("entry_id"),
                  eventField("$.message.role").as("role"),
                  eventField("$.message.__openclaw.runId").as("run_id"),
                ])
                .where("session_id", "=", resolved.sessionId)
                .where("seq", ">", selection.afterSeq!)
                .orderBy("seq", "asc"),
            );
          }
          const tailFields = db.with(
            (cte) => cte("tail_fields").materialized(),
            () =>
              db
                .selectFrom("transcript_events")
                .select([
                  "seq",
                  transcriptEventFieldsSql(connection, "transcript_events", [
                    { name: "entryId", path: "$.id" },
                    { name: "role", path: "$.message.role" },
                    { name: "runId", path: "$.message.__openclaw.runId" },
                  ]).as("payload_fields"),
                ])
                .where("session_id", "=", resolved.sessionId)
                .where("seq", ">", selection.afterSeq!),
          );
          return iterateSqliteQuerySync(
            database.db,
            tailFields
              .selectFrom("tail_fields")
              .select([
                "seq",
                jsonPathValue<unknown>(
                  database.db,
                  /* kysely-allow-raw: fixed literal CTE column holding only the projected scalars. */ sql.ref(
                    "tail_fields.payload_fields",
                  ),
                  sql.val("$.entryId"),
                ).as("entry_id"),
                jsonPathValue<unknown>(
                  database.db,
                  /* kysely-allow-raw: fixed literal CTE column holding only the projected scalars. */ sql.ref(
                    "tail_fields.payload_fields",
                  ),
                  sql.val("$.role"),
                ).as("role"),
                jsonPathValue<unknown>(
                  database.db,
                  /* kysely-allow-raw: fixed literal CTE column holding only the projected scalars. */ sql.ref(
                    "tail_fields.payload_fields",
                  ),
                  sql.val("$.runId"),
                ).as("run_id"),
              ])
              .orderBy("seq", "asc"),
          );
        },
      );
      const entries: NonNullable<SessionTranscriptAnchorFacts["tail"]>["entries"] = [];
      let lastSeq: number | undefined;
      for (const row of rows) {
        lastSeq = sqliteNumber(row.seq);
        if (typeof row.entry_id !== "string" || (row.role !== "user" && row.role !== "assistant")) {
          continue;
        }
        const runId = readSessionTranscriptRunId({
          __openclaw: { runId: row.run_id },
        });
        const includeMessage =
          currentProjection !== undefined &&
          selection.includeMessagesForRunId !== undefined &&
          row.role === "assistant" &&
          runId === selection.includeMessagesForRunId;
        const anchor =
          row.role === "user" || includeMessage
            ? readAnchor(row.entry_id)
            : anchors.get(row.entry_id);
        const displayed =
          includeMessage && anchor ? readMessage?.(currentProjection, row.entry_id) : undefined;
        entries.push({
          entryId: row.entry_id,
          role: row.role,
          ...(runId ? { runId } : {}),
          ...(anchor ? { anchor } : {}),
          ...(displayed ? { message: displayed } : {}),
        });
      }
      return {
        anchors: selection.includeMessagesForRunId
          ? [...anchors.values()].flatMap((anchor) => anchor ?? [])
          : selected,
        ...validated,
        ...watermark,
        ...sessionFacts,
        ...header,
        ...(inherited && { inheritedMessageSource: inherited }),
        tail: { lastSeq, entries },
      };
    };
    if (projection) {
      return readAnchors(projection);
    }
    if (
      selection.activePathEntryId !== undefined ||
      (selection.replayValidation && selection.entryIds.length > 0) ||
      selection.includeMessagesForRunId !== undefined
    ) {
      // Complete cold navigation can validate a displayed leaf without restoring bodies.
      const allowCold =
        selection.activePathEntryId !== undefined &&
        selection.inheritedMessage === undefined &&
        selection.entryIds.length === 0 &&
        selection.afterSeq === undefined &&
        selection.includeMessagesForRunId === undefined &&
        !selection.includeHeader &&
        !selection.includeWatermark &&
        !selection.includeMessagePresence &&
        !selection.includeMetadata &&
        selection.contextAuthority === undefined &&
        selection.replayValidation === undefined &&
        selection.contextValidation === undefined;
      const result = readCurrentProjectionSnapshot(database, resolved, readAnchors, undefined, {
        allowCold,
      });
      if (result.kind !== "value") {
        throw new SessionTranscriptProjectionUnavailableError(resolved.sessionId);
      }
      return result.value;
    }
    return readAnchors();
  };
  const singleStatement =
    selection.entryIds.length === 0 &&
    ((selection.contextValidation?.through !== undefined &&
      selection.contextValidation.admission === undefined &&
      Object.keys(selection).every((key) => key === "entryIds" || key === "contextValidation")) ||
      (selection.includeWatermark === true &&
        Object.keys(selection).every((key) => key === "entryIds" || key === "includeWatermark")));
  return database.db.isTransaction || singleStatement
    ? read()
    : runSqliteReadSnapshotSync(database.db, read, {
        databaseLabel: database.path,
        operationLabel: "session transcript anchors read",
      });
}
