import { isMainThread } from "node:worker_threads";
import type { AgentMessage, SessionTreeEntry } from "@openclaw/agent-core";
import { sql } from "kysely";
import {
  iterateSessionContextEntries,
  iterateSessionContextMessages,
  projectSessionContextMessage,
} from "../../../packages/agent-core/src/harness/session/session.js";
import {
  isSyntheticMissingToolResult,
  SYNTHETIC_MISSING_TOOL_RESULT_DETAIL_KEY,
} from "../../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import {
  jsonNativeFieldsValid,
  jsonLastStringValue,
  jsonValid,
} from "../../infra/database-engine/json-values.js";
import {
  executeSqliteQueryTakeFirstSync,
  iterateSqliteQuerySync,
  prepareSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import {
  readSqliteDatabaseScopedWriteToken,
  sqliteSessionIdWriteScope,
} from "../../infra/sqlite-database-admission.js";
import { getSqliteReadOperationRevision } from "../../infra/sqlite-schema-facts.js";
import type { SqliteTransactionOptions } from "../../infra/sqlite-transaction-types.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import type { UserTurnTranscriptAdmissionReceipt } from "../../sessions/user-turn-transcript.types.js";
import { withOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { chunkItems } from "../../utils/chunk-items.js";
import type {
  SessionTranscriptContextVersion,
  SessionTranscriptReadScope,
  TranscriptEvent,
} from "./session-accessor.sqlite-contract.js";
import {
  MODEL_CONTEXT_PAYLOAD_BATCH_SIZE,
  readCompactedModelContextNavigation,
} from "./session-accessor.sqlite-model-context-navigation.js";
import { resolveSqliteTranscriptReadScope } from "./session-accessor.sqlite-read-scope.js";
import { getSessionKysely, toDatabaseOptions } from "./session-accessor.sqlite-scope-helpers.js";
import {
  assertSessionTranscriptContextAnchorInDatabase,
  type TranscriptSourceAuthority,
} from "./session-accessor.sqlite-transcript-anchor.js";
import { readTranscriptContextVersionInTransaction } from "./session-accessor.sqlite-transcript-state.js";
import { readSessionContextSeed } from "./session-context-seed.js";
import type {
  SessionContextSeedRequest,
  SessionModelContextLimits,
  SessionTranscriptContextSnapshot,
  SessionTranscriptModelContext,
} from "./session-history-read.types.js";
import {
  readModelContextNavigationPages,
  type ModelContextNavigationRow,
} from "./session-model-context-pages.js";
import {
  projectModelContextEventSql,
  projectModelContextJson,
  projectPostgresModelContextRowsSql,
} from "./session-model-context-projection.js";
import { projectSessionModelContext } from "./session-model-context-read.js";
import type {
  ContextEntry,
  ModelContextRequest,
  ModelContextPrefix,
} from "./session-model-context-window.js";
import { sameSessionTranscriptContextVersion } from "./session-transcript-context-version.js";
import {
  resolveSqliteSessionTranscriptReadFence,
  runWithSessionTranscriptReadFence,
  SessionTranscriptReadFenceError,
} from "./session-transcript-read-fence.js";
import type { TranscriptEntryAnchor } from "./transcript-entry-anchor.js";
import {
  transcriptEventJsonSql,
  transcriptEventModelBytesSql,
  transcriptEventModelNavigationSql,
  transcriptEventNavigationSql,
  transcriptEventRetainedModelBytesSql,
  transcriptPredicateSql,
} from "./transcript-payload.js";
import { assertTranscriptNavigationValid } from "./transcript-predicate-fields.js";
import {
  scanSessionTranscriptTree,
  selectSessionTranscriptTreePathNodes,
} from "./transcript-tree.js";

export type { SessionModelContextLimits } from "./session-history-read.types.js";
type TranscriptContextSnapshot = {
  prepared?: { requests: ModelContextRequest[]; prefix: ModelContextPrefix };
  header: TranscriptEvent;
  entries: ContextEntry[];
  version: SessionTranscriptContextVersion;
  readEntry: (entry: ContextEntry) => SessionTreeEntry;
  readMessages: () => Generator<AgentMessage>;
  readModelEntrySizes: (requests: readonly ModelContextRequest[]) => Map<ContextEntry, number>;
  readModelEntries: (
    requests: readonly ModelContextRequest[],
  ) => Map<ContextEntry, SessionTreeEntry>;
};

/** Unadmitted context retains the prefix captured by its original read snapshot. */
export function validateSessionTranscriptContextVersion(
  scope: SessionTranscriptReadScope,
  version: SessionTranscriptContextVersion | undefined,
): void {
  validateDetachedSessionTranscriptContext(scope, { version });
}

function validateContextVersion(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  version: SessionTranscriptContextVersion | undefined,
  consistency: "exact" | "prefix",
): void {
  const current = readTranscriptContextVersionInTransaction(database, sessionId);
  if (sameSessionTranscriptContextVersion(current, version)) {
    return;
  }
  const changed = () =>
    new SessionTranscriptReadFenceError("Session transcript changed during context read");
  if (
    consistency === "exact" ||
    !version?.generation ||
    current.generation !== version.generation ||
    version.rawSeq === null ||
    current.rawSeq === null ||
    current.rawSeq <= version.rawSeq
  ) {
    throw changed();
  }
  // Generation preserves prefix bytes; navigation must also preserve the original path.
  const entries = Array.from(
    iterateSqliteQuerySync(
      database.db,
      getSessionKysely(database.db)
        .selectFrom("transcript_events")
        .select(["seq", transcriptEventModelNavigationSql(database.db).as("navigation_json")])
        .where("session_id", "=", sessionId)
        .orderBy("seq", "asc"),
    ),
    (row) => {
      // SAFETY: The codec owns the navigation object; sequence comes from the same row.
      const entry = JSON.parse(row.navigation_json) as ContextEntry;
      entry.seq = row.seq;
      return entry;
    },
  );
  const headSeq = version.rawSeq;
  const prefix = scanSessionTranscriptTree(entries.filter((entry) => entry.seq <= headSeq));
  const tree = scanSessionTranscriptTree(entries);
  const suffix = tree.nodes.filter(({ entry }) => entry.seq > headSeq);
  const expected = [...selectSessionTranscriptTreePathNodes(prefix, prefix.leafId), ...suffix];
  const path = selectSessionTranscriptTreePathNodes(tree, tree.leafId);
  if (
    entries.at(-1)?.seq !== current.rawSeq ||
    suffix.some(({ entry }) =>
      ["compaction", "reset", "leaf", "branch_summary"].includes(entry.type),
    ) ||
    expected.length !== path.length ||
    expected.some(
      (node, index) => node.id !== path[index]?.id || node.parentId !== path[index]?.parentId,
    )
  ) {
    throw changed();
  }
}

/** Revalidate admission after an asynchronous read before accepting its detached result. */
export function validateSessionTranscriptContextAdmission(
  scope: SessionTranscriptReadScope,
  admission: UserTurnTranscriptAdmissionReceipt | undefined,
): void {
  if (!admission) {
    return;
  }
  validateDetachedSessionTranscriptContext(scope, { admission });
}

type TranscriptContextValidation = {
  version?: SessionTranscriptContextVersion;
  admission?: UserTurnTranscriptAdmissionReceipt;
  through?: TranscriptEntryAnchor;
  expectedAuthority?: TranscriptSourceAuthority;
};

/** Released validators share admission; only multi-statement version reads need a snapshot. */
function validateDetachedSessionTranscriptContext(
  scope: SessionTranscriptReadScope,
  validation: Pick<TranscriptContextValidation, "version" | "admission">,
): void {
  const resolved = resolveSqliteTranscriptReadScope(scope);
  const result = withOpenClawAgentDatabaseReadOnly((database) => {
    const validate = () => {
      validateSessionTranscriptContextInDatabase(database, resolved, validation, "prefix");
    };
    return validation.admission ? validate() : runSqliteReadSnapshotSync(database.db, validate);
  }, toDatabaseOptions(resolved));
  if (!result.found && (validation.admission || validation.version)) {
    throw new SessionTranscriptReadFenceError(
      validation.admission
        ? "Current-turn transcript admission is no longer readable"
        : "Session transcript changed during context read",
    );
  }
}

/** Validate detached context using the final reader's transaction-local facts. */
export function validateSessionTranscriptContextInDatabase(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  resolved: ReturnType<typeof resolveSqliteTranscriptReadScope>,
  validation: TranscriptContextValidation,
  consistency: "exact" | "prefix" = "exact",
): void {
  const { version, admission, through } = validation;
  if (admission) {
    if (
      !runWithSessionTranscriptReadFence(admission, () =>
        resolveSqliteSessionTranscriptReadFence({ database, ...resolved }),
      )
    ) {
      throw new SessionTranscriptReadFenceError(
        "Current-turn transcript admission is no longer readable",
      );
    }
  } else if (!through) {
    validateContextVersion(database, resolved.sessionId, version, consistency);
  }
  if (through) {
    assertSessionTranscriptContextAnchorInDatabase(
      database,
      resolved,
      through,
      validation.expectedAuthority,
    );
  }
}

function modelContextBatchSql(requests: readonly ModelContextRequest[]) {
  const bySeq = new Map(requests.map(({ entry }) => [entry.seq, entry]));
  const omitted = requests.flatMap(({ entry, omitCheckpoint }) =>
    omitCheckpoint ? [entry.seq] : [],
  );
  const omitCheckpoint = omitted.length
    ? /* kysely-allow-raw: checkpoint omission is scoped to bound row identities in this payload batch. */ sql<number>`CASE WHEN seq IN (${sql.join(omitted)}) THEN 1 ELSE 0 END`
    : sql.lit(0);
  const omissions = requests.flatMap(({ entry, toolResultOmission }) =>
    toolResultOmission ? [sql`WHEN ${entry.seq} THEN ${toolResultOmission}`] : [],
  );
  const omission = omissions.length
    ? /* kysely-allow-raw: owned row identities and omission notices are bound values, not SQL text. */ sql<
        string | null
      >`CASE seq ${sql.join(omissions, sql` `)} ELSE NULL END`
    : undefined;
  return { bySeq, omitCheckpoint, omission };
}

/** Read a transient context without opening the writer lifecycle or copying native evidence. */
export function readSessionTranscriptModelContext(
  scope: SessionTranscriptReadScope,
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
  const result = withTranscriptContextSnapshot(
    scope,
    ({ header, entries, readModelEntries, readModelEntrySizes, version, prepared }) => {
      return projectSessionModelContext(
        { header, entries, readModelEntries, readModelEntrySizes, version, prepared },
        limits,
      );
    },
    through,
    limits,
  );
  return result.found ? result.value : { events: [] };
}

/** Consume full-fidelity context lazily inside one read snapshot, never retaining raw history. */
export function readSessionTranscriptContextMessages<T>(
  scope: SessionTranscriptReadScope,
  read: (
    messages: Iterable<AgentMessage>,
    header: unknown,
    version?: SessionTranscriptContextVersion,
  ) => T,
): T {
  const result = withTranscriptContextSnapshot(scope, ({ header, readMessages, version }) => {
    const messages = readMessages();
    try {
      return read(messages, header, version);
    } finally {
      // Retained iterators cannot read after the snapshot closes, including early rejection.
      messages.return(undefined);
    }
  });
  return result.found ? result.value : read([], undefined);
}

/** Select native history in its original snapshot before full payloads cross the worker. */
export function readSessionTranscriptContextSeed(
  scope: SessionTranscriptReadScope,
  seed: SessionContextSeedRequest,
): SessionTranscriptContextSnapshot {
  const result = withTranscriptContextSnapshot(
    scope,
    ({ header, entries, readEntry, version }) => ({
      ...readSessionContextSeed(entries, seed, readEntry),
      header,
      version,
    }),
    undefined,
    undefined,
    seed,
  );
  return result.found ? result.value : { ...readSessionContextSeed([], seed), header: undefined };
}

/**
 * Reads the navigation write token, then starts the read snapshot. The order matters: a token read
 * after SQLite pins its view could certify rows older than it. Only event-limited reads can reuse
 * the history index, so other reads skip the receipt.
 */
function runNavigationReadSnapshot<T>(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  maxEvents: number | undefined,
  operation: (navigationReadToken: string | undefined) => T,
  options: SqliteTransactionOptions,
): T {
  const navigationReadToken =
    maxEvents !== undefined && getSqliteReadOperationRevision(database.db)
      ? readSqliteDatabaseScopedWriteToken(database.db, [sqliteSessionIdWriteScope(sessionId)])
      : undefined;
  return runSqliteReadSnapshotSync(database.db, () => operation(navigationReadToken), options);
}

function withTranscriptContextSnapshot<T>(
  scope: SessionTranscriptReadScope,
  read: (snapshot: TranscriptContextSnapshot) => T,
  through?: TranscriptEntryAnchor,
  limits?: SessionModelContextLimits,
  seed?: SessionContextSeedRequest,
): { found: true; value: T } | { found: false } {
  const resolved = resolveSqliteTranscriptReadScope(scope);
  return withOpenClawAgentDatabaseReadOnly(
    (database) =>
      runNavigationReadSnapshot(
        database,
        resolved.sessionId,
        limits?.maxEvents,
        (navigationReadToken) => {
          const db = getSessionKysely(database.db);
          // Compressed rows were validated before encoding; inspect raw identity only.
          const nativeJsonValid = jsonValid(database.db, sql`coalesce(event_json, '{}')`);
          const fence = resolveSqliteSessionTranscriptReadFence({ database, ...resolved });
          const version = readTranscriptContextVersionInTransaction(database, resolved.sessionId);
          if (through) {
            assertSessionTranscriptContextAnchorInDatabase(database, resolved, through);
          }
          const base = db
            .selectFrom("transcript_events")
            .where("session_id", "=", resolved.sessionId)
            .$if(fence !== undefined, (query) => query.where("seq", "<", fence!.beforeRawSeq))
            .$if(through !== undefined, (query) => query.where("seq", "<=", through!.rawSeq));
          const header = executeSqliteQueryTakeFirstSync(
            database.db,
            base
              .select(transcriptEventJsonSql(database.db).as("event_json"))
              .select(
                transcriptPredicateSql(database.db, "navigation_valid").as("navigation_valid"),
              )
              .where((eb) =>
                eb.or([
                  eb(transcriptPredicateSql(database.db, "navigation_type"), "=", "session"),
                  eb(transcriptPredicateSql(database.db, "navigation_valid"), "=", 0),
                ]),
              )
              .orderBy("seq", "asc")
              .limit(1),
          );
          assertTranscriptNavigationValid(header?.navigation_valid);
          function* readRows(
            after: number,
            end: number,
            sequences?: number[],
          ): Generator<ModelContextNavigationRow> {
            const page = base
              .where("seq", ">", after)
              .where("seq", "<=", end)
              .$if(sequences !== undefined, (query) => query.where("seq", "in", sequences!));
            const query = isPostgresSqlConnection(database.db)
              ? db
                  .selectFrom(
                    projectPostgresModelContextRowsSql(
                      page.select(["seq", "event_json", "navigation_json"]),
                    ).as("context"),
                  )
                  .selectAll()
              : page
                  .select([
                    "seq",
                    transcriptEventModelNavigationSql(database.db).as("navigation_json"),
                    transcriptEventModelBytesSql(database.db).as("model_bytes"),
                    transcriptEventRetainedModelBytesSql(database.db).as("retained_bytes"),
                  ])
                  .orderBy("seq", "asc");
            for (const row of iterateSqliteQuerySync(database.db, query)) {
              const raw =
                "exceptional_json" in row && typeof row.exceptional_json === "string"
                  ? row.exceptional_json
                  : null;
              const bytes = (native: number, omitCheckpoint: boolean) =>
                raw === null
                  ? native
                  : Buffer.byteLength(projectModelContextJson(raw, false, omitCheckpoint), "utf8");
              const navigationJson =
                raw === null ? row.navigation_json : projectModelContextJson(raw, true);
              // SAFETY: SQL preserves entry discriminants; this fresh object has no other owner.
              const entry = JSON.parse(navigationJson) as ContextEntry;
              entry.seq = row.seq;
              yield {
                entry,
                bytes: bytes(row.model_bytes, false),
                withoutCheckpointBytes: bytes(row.retained_bytes ?? row.model_bytes, true),
                // PostgreSQL rows JSONB cannot decode use the JavaScript projection owner.
                ...(raw === null ? {} : { exceptional: true as const }),
              };
            }
          }
          const {
            rows: navigation,
            entries,
            anchorFound,
            prepared,
          } = readModelContextNavigationPages({
            database: database.db,
            sessionId: resolved.sessionId,
            generation: version.generation,
            readToken: navigationReadToken,
            anchorId: through?.entryId,
            maxEvents: limits?.maxEvents,
            through: Math.min(
              version.rawSeq ?? -1,
              fence ? fence.beforeRawSeq - 1 : Infinity,
              through?.rawSeq ?? Infinity,
            ),
            readRows,
            // Historical/fenced, full-fidelity and PostgreSQL reads keep canonical navigation.
            readCompacted:
              limits && !through && !fence && !isMainThread && !isPostgresSqlConnection(database.db)
                ? () => readCompactedModelContextNavigation(database, resolved, readRows)
                : undefined,
          });
          if (!anchorFound) {
            throw new SessionTranscriptReadFenceError(
              "Completed-turn anchor is outside the admitted context",
            );
          }
          const readPayload = prepareSqliteQuerySync<ContextEntry, { event_json: string }>(
            database.db,
            (parameter) =>
              base.select(transcriptEventJsonSql(database.db).as("event_json")).where(
                "seq",
                "=",
                parameter((row) => row.seq),
              ),
          );
          if (seed) {
            // Full-fidelity seed policy needs two scalar facts absent from model navigation.
            // Read them inside this same snapshot. Only exceptional JSON needs a full payload
            // fallback, matching the model reader when native field decoding is unavailable.
            if (seed.admittedKey) {
              const source = transcriptEventNavigationSql(database.db);
              const native = jsonNativeFieldsValid(database.db, source);
              const key = jsonLastStringValue(database.db, source, ["message", "idempotencyKey"]);
              const role = jsonLastStringValue(database.db, source, ["message", "role"]);
              const bySeq = new Map(entries.map((entry) => [entry.seq, entry]));
              for (const row of iterateSqliteQuerySync(
                database.db,
                base
                  .select(["seq", native.as("native")])
                  // General role predicates and SQLite model navigation can select the first
                  // outer message. Admission instead follows the full reader's final members.
                  .where((eb) =>
                    eb.or([
                      eb.and([eb(key, "=", seed.admittedKey!), eb(role, "=", "user")]),
                      eb.not(native),
                    ]),
                  ),
              )) {
                const entry = bySeq.get(row.seq);
                if (entry?.type === "message") {
                  const full = row.native
                    ? undefined
                    : hydrateContextEntry(readPayload(entry).rows[0]!.event_json, entry);
                  if (
                    row.native ||
                    (full?.type === "message" &&
                      full.message.role === "user" &&
                      Reflect.get(full.message, "idempotencyKey") === seed.admittedKey)
                  ) {
                    Object.assign(entry.message, {
                      role: "user",
                      idempotencyKey: seed.admittedKey,
                    });
                  }
                }
              }
            }
            const source = transcriptEventJsonSql(database.db);
            const native = jsonNativeFieldsValid(database.db, source);
            const summary = jsonLastStringValue(database.db, source, ["summary"]);
            const summaries = new Set<number>();
            // Predicate discriminators intentionally omit branch_summary. Select the
            // canonical path's identities instead of losing those entries before hydration.
            for (const batch of chunkItems(
              entries.filter((entry) => entry.type === "branch_summary"),
              MODEL_CONTEXT_PAYLOAD_BATCH_SIZE,
            )) {
              for (const row of iterateSqliteQuerySync(
                database.db,
                base
                  .select(["seq", native.as("native")])
                  .where(
                    "seq",
                    "in",
                    batch.map((entry) => entry.seq),
                  )
                  .where((eb) => eb.or([eb(summary, "!=", ""), eb.not(native)])),
              )) {
                const entry = batch.find((candidate) => candidate.seq === row.seq)!;
                const full = row.native
                  ? undefined
                  : hydrateContextEntry(readPayload(entry).rows[0]!.event_json, entry);
                if (row.native || (full?.type === "branch_summary" && full.summary)) {
                  summaries.add(row.seq);
                }
              }
            }
            for (const entry of entries) {
              if (entry.type === "branch_summary" && summaries.has(entry.seq)) {
                entry.summary = "nonempty";
              }
            }
          }
          // Cached navigation rows keep the classification when warm reads skip readRows.
          const exceptional = (request: ModelContextRequest) =>
            navigation.get(request.entry.seq)?.exceptional === true;
          const projectExceptional = (request: ModelContextRequest) =>
            projectModelContextJson(
              readPayload(request.entry).rows[0]!.event_json,
              false,
              request.omitCheckpoint,
              request.toolResultOmission,
            );
          const readEntry = (entry: ContextEntry) =>
            hydrateContextEntry(readPayload(entry).rows[0]!.event_json, entry);
          return read({
            prepared,
            header: header ? JSON.parse(header.event_json) : undefined,
            entries,
            version,
            readEntry,
            *readMessages() {
              // PostgreSQL's synchronous adapter buffers a whole result, unlike SQLite's cursor.
              if (isPostgresSqlConnection(database.db)) {
                yield* iterateSessionContextMessages(entries, readEntry);
                return;
              }
              const selections = iterateSessionContextEntries(entries);
              let next = selections.next();
              while (!next.done) {
                const batch: Array<
                  Parameters<typeof projectSessionContextMessage<ContextEntry>>[0]
                > = [];
                let failure: { error: unknown } | undefined;
                // Compaction and background placements can reorder rows. Split at each reversal
                // so the primary-key cursor preserves context order without sorting payloads.
                while (
                  !next.done &&
                  batch.length < MODEL_CONTEXT_PAYLOAD_BATCH_SIZE &&
                  (batch.length === 0 || next.value.entry.seq > batch.at(-1)!.entry.seq)
                ) {
                  if (next.value.entry.type !== "reset") {
                    batch.push(next.value);
                  }
                  try {
                    next = selections.next();
                  } catch (error) {
                    // A short consumer must not observe a later malformed placement.
                    failure = { error };
                    break;
                  }
                }
                let index = 0;
                for (const row of batch.length === 0
                  ? []
                  : iterateSqliteQuerySync(
                      database.db,
                      base
                        .select(transcriptEventJsonSql(database.db).as("event_json"))
                        .where(
                          "seq",
                          "in",
                          batch.map(({ entry }) => entry.seq),
                        )
                        .orderBy("seq", "asc"),
                    )) {
                  const message = projectSessionContextMessage(batch[index++]!, (entry) =>
                    hydrateContextEntry(row.event_json, entry),
                  );
                  if (message) {
                    yield message;
                  }
                }
                if (failure) {
                  throw failure.error;
                }
              }
            },
            readModelEntrySizes: (requests) => {
              const sizes = new Map<ContextEntry, number>();
              for (const request of requests) {
                if (exceptional(request) && request.toolResultOmission) {
                  sizes.set(request.entry, Buffer.byteLength(projectExceptional(request), "utf8"));
                } else if (!request.toolResultOmission) {
                  const row = navigation.get(request.entry.seq)!;
                  sizes.set(
                    request.entry,
                    request.omitCheckpoint ? row.withoutCheckpointBytes : row.bytes,
                  );
                }
              }
              for (const batch of chunkItems(
                requests.filter((request) => request.toolResultOmission && !exceptional(request)),
                MODEL_CONTEXT_PAYLOAD_BATCH_SIZE,
              )) {
                const { bySeq, omitCheckpoint, omission } = modelContextBatchSql(batch);
                const query = base
                  .select((eb) => [
                    "seq",
                    eb
                      .fn<number>("octet_length", [
                        projectModelContextEventSql(
                          database.db,
                          transcriptEventJsonSql(database.db),
                          omitCheckpoint,
                          omission,
                          transcriptPredicateSql(database.db, "message_role"),
                          nativeJsonValid,
                        ),
                      ])
                      .as("bytes"),
                  ])
                  .where("seq", "in", [...bySeq.keys()]);
                for (const row of iterateSqliteQuerySync(database.db, query)) {
                  sizes.set(bySeq.get(row.seq)!, row.bytes);
                }
              }
              return sizes;
            },
            readModelEntries: (requests) => {
              const payloads = new Map<ContextEntry, SessionTreeEntry>();
              const hydrate = (entry: ContextEntry, eventJson: string) => {
                const hydrated = hydrateContextEntry(eventJson, entry);
                if (
                  entry.type === "message" &&
                  entry.message.role === "toolResult" &&
                  isSyntheticMissingToolResult(entry.message) &&
                  hydrated.type === "message" &&
                  hydrated.message.role === "toolResult"
                ) {
                  // Retain pairing provenance after SQL removes opaque tool details.
                  hydrated.message.details = { [SYNTHETIC_MISSING_TOOL_RESULT_DETAIL_KEY]: true };
                }
                payloads.set(entry, hydrated);
              };
              const native = requests.filter((request) => {
                if (!exceptional(request)) {
                  return true;
                }
                hydrate(request.entry, projectExceptional(request));
                return false;
              });
              for (const batch of chunkItems(native, MODEL_CONTEXT_PAYLOAD_BATCH_SIZE)) {
                const { bySeq, omitCheckpoint, omission } = modelContextBatchSql(batch);
                // Bound both IN lists while keeping payload selection inside the navigation snapshot.
                // SQL removes obsolete replay/private fields before they enter JavaScript.
                const query = base
                  .select([
                    "seq",
                    projectModelContextEventSql(
                      database.db,
                      transcriptEventJsonSql(database.db),
                      omitCheckpoint,
                      omission,
                      transcriptPredicateSql(database.db, "message_role"),
                      nativeJsonValid,
                    ).as("event_json"),
                  ])
                  .where("seq", "in", [...bySeq.keys()]);
                for (const row of iterateSqliteQuerySync(database.db, query)) {
                  hydrate(bySeq.get(row.seq)!, row.event_json);
                }
              }
              return payloads;
            },
          });
        },
        { operationLabel: "session context snapshot read" },
      ),
    toDatabaseOptions(resolved),
  );
}

function hydrateContextEntry(eventJson: string, entry: ContextEntry): SessionTreeEntry {
  // SAFETY: This fresh payload and its navigation row belong to the same snapshot.
  const hydrated = JSON.parse(eventJson) as SessionTreeEntry;
  hydrated.parentId = entry.parentId;
  if (
    (entry.type === "compaction" || entry.type === "reset") &&
    entry.firstKeptEntryId !== undefined
  ) {
    Object.assign(hydrated, { firstKeptEntryId: entry.firstKeptEntryId });
  }
  return hydrated;
}
