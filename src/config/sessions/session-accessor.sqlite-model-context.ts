import { isMainThread } from "node:worker_threads";
import type { AgentMessage, SessionTreeEntry } from "@openclaw/agent-core";
import { sql, type Compilable, type Expression } from "kysely";
import { readConsumedBoundary } from "../../../packages/agent-core/src/harness/compaction/compaction-details.js";
import {
  iterateSessionContextEntries,
  iterateSessionContextMessages,
  projectSessionContextMessage,
} from "../../../packages/agent-core/src/harness/session/session.js";
import {
  hasUnsettledToolStatus,
  UNSETTLED_TOOL_RESULT_DETAIL_KEY,
  isSyntheticMissingToolResult,
  SYNTHETIC_MISSING_TOOL_RESULT_DETAIL_KEY,
} from "../../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import { OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER } from "../../../packages/agent-core/src/harness/session/transcript-model.js";
import { hashToolResultText } from "../../agents/embedded-agent-runner/tool-result-text-budget.js";
import { buildToolResultReplacementPlan } from "../../agents/embedded-agent-runner/tool-result-truncation-core.js";
import {
  jsonNativeFieldsValid,
  jsonLastStringValue,
  jsonPathValue,
  jsonObjectTextLookup,
  jsonValid,
} from "../../infra/database-engine/json-values.js";
import {
  executeSqliteQuerySync,
  iterateSqliteQuerySync,
  prepareSqliteQuerySync,
  sqliteNumberSet,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../../infra/sql-connection.js";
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
import { getActiveTranscriptKysely } from "./session-accessor.sqlite-projection-read.js";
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
import { projectSessionModelContextNavigation } from "./session-model-context-navigation.js";
import {
  readModelContextNavigationPages,
  readModelContextNavigationRevision,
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
  isCanonicalSessionTranscriptEntry,
  parseSessionTranscriptTreeEntry,
  scanSessionTranscriptTree,
  selectSessionTranscriptTreePathNodes,
} from "./transcript-tree.js";
import { readTranscriptInOrder } from "./transcript-v2-ranges.js";
import { transcriptRowOwnerSql } from "./transcript-v2-reads.js";

export type { SessionModelContextLimits } from "./session-history-read.types.js";
type TranscriptContextSnapshot = {
  prepared?: { requests: ModelContextRequest[]; prefix: ModelContextPrefix };
  header: TranscriptEvent;
  entries: ContextEntry[];
  version: SessionTranscriptContextVersion;
  toolSourceHashes?: Map<string, string>;
  readEntry: (entry: ContextEntry) => SessionTreeEntry;
  readMessages: () => Generator<AgentMessage>;
  readModelEntrySizes: (requests: readonly ModelContextRequest[]) => Map<ContextEntry, number>;
  readModelEntries: (
    requests: readonly ModelContextRequest[],
  ) => Map<ContextEntry, SessionTreeEntry>;
};

export function validateSessionTranscriptContextVersion(
  scope: SessionTranscriptReadScope,
  version: SessionTranscriptContextVersion | undefined,
): void {
  validateDetachedSessionTranscriptContext(scope, { version });
}

const MAX_FAST_PREFIX_SUFFIX_ROWS = 64;
const PREFIX_DISQUALIFYING_TYPES = new Set(["compaction", "reset", "leaf", "branch_summary"]);

function tryValidateLinearActiveSuffix(
  database: Pick<OpenClawAgentDatabase, "db">,
  iterateRows: <Row>(query: Compilable<Row>) => IterableIterator<Row>,
  sessionId: string,
  headSeq: number,
  currentRawSeq: number,
): "valid" | "changed" | "fallback" {
  const activeDb = getActiveTranscriptKysely(database);
  const suffixRows = Array.from(
    iterateRows(
      activeDb
        .selectFrom("transcript_events as event")
        .leftJoin("session_transcript_index_state as state", (join) =>
          join.onRef("state.session_id", "=", "event.session_id"),
        )
        .leftJoin("session_transcript_active_events as active", (join) =>
          join
            .onRef("active.session_id", "=", "event.session_id")
            .onRef("active.event_seq", "=", "event.seq"),
        )
        .leftJoin("transcript_event_identities as identity", (join) =>
          join
            .onRef("identity.session_id", "=", "event.session_id")
            .onRef("identity.seq", "=", "event.seq"),
        )
        .select((eb) => [
          "event.seq",
          transcriptEventModelNavigationSql(database.db, "event").as("navigation_json"),
          "state.indexed_seq",
          "state.needs_rebuild",
          "state.leaf_event_id",
          "state.active_event_count",
          "active.active_position",
          "identity.event_id",
          "identity.parent_id",
          eb
            .selectFrom("session_transcript_active_events as pred")
            .innerJoin("transcript_event_identities as pred_id", (join) =>
              join
                .onRef("pred_id.session_id", "=", "pred.session_id")
                .onRef("pred_id.seq", "=", "pred.event_seq"),
            )
            .select("pred_id.event_id")
            .where("pred.session_id", "=", sessionId)
            .where(
              "pred.active_position",
              "=",
              /* kysely-allow-raw: look up the active predecessor immediately before the first suffix row. */
              sql<number>`"active"."active_position" - 1`,
            )
            .where("pred.event_seq", "=", headSeq)
            .limit(1)
            .as("pred_event_id"),
          eb
            .exists(
              eb
                .selectFrom("session_transcript_active_events as extra")
                .select("extra.active_position")
                .where("extra.session_id", "=", sessionId)
                .whereRef("extra.active_position", ">=", "state.active_event_count"),
            )
            .as("has_extra_active"),
        ])
        .where("event.session_id", "=", sessionId)
        .where("event.seq", ">", headSeq)
        .orderBy("event.seq", "asc")
        .limit(MAX_FAST_PREFIX_SUFFIX_ROWS + 1),
    ),
  );
  if (suffixRows.length === 0) {
    return "changed";
  }
  if (suffixRows.length > MAX_FAST_PREFIX_SUFFIX_ROWS) {
    return "fallback";
  }
  if (suffixRows.at(-1)?.seq !== currentRawSeq) {
    return "changed";
  }
  const suffixParsed: Array<{ seq: number; id: string; parentId: string | null }> = [];
  const seenIds = new Set<string>();
  for (const row of suffixRows) {
    // SAFETY: The codec owns the navigation object; sequence comes from the same row.
    const entry = JSON.parse(row.navigation_json) as ContextEntry;
    const parsed = parseSessionTranscriptTreeEntry(entry);
    if (!parsed) {
      return "fallback";
    }
    if (PREFIX_DISQUALIFYING_TYPES.has(entry.type)) {
      return "changed";
    }
    if (
      !isCanonicalSessionTranscriptEntry(entry) ||
      parsed.appendMode === "side" ||
      parsed.leafId !== parsed.id ||
      parsed.id === parsed.parentId ||
      seenIds.has(parsed.id)
    ) {
      return "fallback";
    }
    if (suffixParsed.length > 0 && parsed.parentId !== suffixParsed.at(-1)!.id) {
      return "fallback";
    }
    seenIds.add(parsed.id);
    suffixParsed.push({ seq: row.seq, id: parsed.id, parentId: parsed.parentId });
  }
  const first = suffixRows[0]!;
  if (
    first.needs_rebuild !== 0 ||
    first.indexed_seq !== currentRawSeq ||
    first.leaf_event_id !== suffixParsed.at(-1)!.id ||
    first.active_event_count === null ||
    first.active_event_count <= suffixParsed.length ||
    Boolean(first.has_extra_active)
  ) {
    return "fallback";
  }
  const firstSuffixPos = first.active_event_count - suffixParsed.length;
  if (first.pred_event_id !== suffixParsed[0]!.parentId) {
    return "fallback";
  }
  for (let i = 0; i < suffixParsed.length; i++) {
    const row = suffixRows[i]!;
    const expected = suffixParsed[i]!;
    if (
      row.active_position !== firstSuffixPos + i ||
      row.event_id !== expected.id ||
      row.parent_id !== expected.parentId
    ) {
      return "fallback";
    }
  }
  return "valid";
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
  const iterateRows = <Row>(query: Compilable<Row>) => iterateSqliteQuerySync(database.db, query);
  const fastResult = tryValidateLinearActiveSuffix(
    database,
    iterateRows,
    sessionId,
    version.rawSeq,
    current.rawSeq,
  );
  if (fastResult === "valid") {
    return;
  }
  if (fastResult === "changed") {
    throw changed();
  }
  const entries = Array.from(
    iterateRows(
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
    suffix.some(({ entry }) => PREFIX_DISQUALIFYING_TYPES.has(entry.type)) ||
    expected.length !== path.length ||
    expected.some(
      (node, index) => node.id !== path[index]?.id || node.parentId !== path[index]?.parentId,
    )
  ) {
    throw changed();
  }
}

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

function modelContextBatchSql(
  db: EngineConnection,
  requests: readonly ModelContextRequest[],
  seq: Expression<number>,
) {
  const omitted = requests.flatMap(({ entry, omitCheckpoint }) =>
    omitCheckpoint ? [entry.seq] : [],
  );
  const omitCheckpoint = omitted.length
    ? /* kysely-allow-raw: checkpoint omission is scoped to bound row identities in this payload batch. */ sql<number>`CASE WHEN ${seq} IN ${sqliteNumberSet(omitted)} THEN 1 ELSE 0 END`
    : sql.lit(0);
  const omissionEntries = requests.flatMap(({ entry, toolResultOmission }) =>
    toolResultOmission ? ([[String(entry.seq), toolResultOmission]] as const) : [],
  );
  const omission = omissionEntries.length
    ? jsonObjectTextLookup(db, JSON.stringify(Object.fromEntries(omissionEntries)), seq)
    : undefined;
  return { omitCheckpoint, omission };
}

export function readSessionTranscriptModelContext(
  scope: SessionTranscriptReadScope,
  through?: TranscriptEntryAnchor,
  limits?: SessionModelContextLimits,
  kind: "model" | "fork" = "model",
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
    ({
      header,
      entries,
      readModelEntries,
      readModelEntrySizes,
      version,
      prepared,
      toolSourceHashes,
    }) => {
      const context = projectSessionModelContext(
        { header, entries, readModelEntries, readModelEntrySizes, version, prepared },
        limits,
      );
      if (toolSourceHashes?.size) {
        context.toolSourceHashes = toolSourceHashes;
      }
      return context;
    },
    { kind, through, limits },
  );
  return result.found ? result.value : { events: [] };
}

type ForkAncestor = Record<"id" | "entry", string>;

/** Follows parent links back from an entry, so a compaction inside its turn doesn't hide the turn's input. */
export function readSessionForkTurnEntries(through: TranscriptEntryAnchor) {
  const resolved = resolveSqliteTranscriptReadScope(through);
  const result = withOpenClawAgentDatabaseReadOnly(({ db }) => {
    const entry = transcriptEventJsonSql(db, "event");
    const role = transcriptPredicateSql(db, "message_role", "event");
    const provider = jsonLastStringValue(db, entry, ["message", "provider"]);
    const model = jsonLastStringValue(db, entry, ["message", "model"]);
    const steered = jsonLastStringValue(db, entry, ["message", "__openclaw", "steerTargetRunId"]);
    const excluded = jsonPathValue(db, entry, sql.lit("$.message.excludeFromContext"));
    /* kysely-allow-raw: like the normal context, skip rows marked excludeFromContext. */
    const shown = sql`(CASE WHEN ${jsonNativeFieldsValid(db, entry)} THEN CAST(${excluded} AS TEXT) IN ('1', 'true') END) IS NOT TRUE`;
    const input = sql`(${role} = 'user' AND ${shown} AND ${steered} IS NULL)`;
    const reply = sql`(child.replied IS NOT TRUE AND ${role} = 'assistant' AND ${shown})`;
    const identities = getSessionKysely(db)
      .selectFrom("transcript_event_identities")
      .select(["event_id", "parent_id", "seq", "event_type"])
      .where("session_id", "=", resolved.sessionId);
    const owner = transcriptRowOwnerSql(
      db,
      resolved.sessionId,
      /* kysely-allow-raw: fixed alias from the recursive walk below. */ sql.ref("identity.seq"),
    );
    const ancestors = /* kysely-allow-raw: recursive walk. transcript-allow-stored-rows: joined by owner. */ sql<ForkAncestor>`(
        SELECT event_id AS id, event_id AS parent_id, seq + 1 AS seq, NULLIF(event_id, event_id) AS entry, FALSE AS replied
        FROM ${identities} AS origin
        WHERE event_id = ${through.entryId}
        UNION ALL
        SELECT child.parent_id, CASE WHEN ${input} THEN NULL ELSE identity.parent_id END, identity.seq,
          CASE WHEN identity.seq IS NULL THEN ''
            WHEN ${input} OR ${reply} THEN ${entry} END,
          child.replied OR (${reply} AND ${model} <> '' AND ${provider} NOT IN ('', ${OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER}))
        FROM ancestor AS child
        LEFT JOIN ${identities} AS identity
          ON identity.event_id = child.parent_id AND identity.seq < child.seq
        LEFT JOIN transcript_events AS event ON event.session_id = ${owner} AND event.seq = identity.seq
        WHERE child.parent_id IS NOT NULL
          AND (identity.seq < (SELECT MAX(seq) FROM ${identities} AS boundary
            WHERE event_type = 'reset' AND seq <= ${through.rawSeq})) IS NOT TRUE)`;
    const query = getSessionKysely(db).withRecursive("ancestor", () => ancestors);
    const rows = query.selectFrom("ancestor").selectAll().where("entry", "is not", null);
    return executeSqliteQuerySync(db, rows).rows.map((row) => {
      if (!row.entry) {
        throw new Error(`Session "${through.sessionKey}" has no readable entry "${row.id}".`);
      }
      return JSON.parse(row.entry);
    });
  }, toDatabaseOptions(resolved));
  return result.found ? result.value : [];
}

export function readSessionTranscriptContextMessages<T>(
  scope: SessionTranscriptReadScope,
  read: (
    messages: Iterable<AgentMessage>,
    header: unknown,
    version?: SessionTranscriptContextVersion,
  ) => T,
): T {
  const result = withTranscriptContextSnapshot(
    scope,
    ({ header, readMessages, version }) => {
      const messages = readMessages();
      try {
        return read(messages, header, version);
      } finally {
        messages.return(undefined);
      }
    },
    { kind: "messages" },
  );
  return result.found ? result.value : read([], undefined);
}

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
    { kind: "messages", seed },
  );
  return result.found ? result.value : { ...readSessionContextSeed([], seed), header: undefined };
}

function withTranscriptNavigationSnapshot<T>(
  db: OpenClawAgentDatabase["db"],
  sessionId: string | undefined,
  read: (navigationWriteRevision: ReturnType<typeof readModelContextNavigationRevision>) => T,
): T {
  // A nested read may already be pinned to rows older than the live cache receipts.
  const revision =
    sessionId !== undefined && !db.isTransaction
      ? readModelContextNavigationRevision(db, sessionId)
      : undefined;
  return runSqliteReadSnapshotSync(db, () => read(revision), {
    operationLabel: "session context snapshot read",
  });
}

function withTranscriptContextSnapshot<T>(
  scope: SessionTranscriptReadScope,
  read: (snapshot: TranscriptContextSnapshot) => T,
  selection:
    | {
        kind: "model" | "fork";
        through?: TranscriptEntryAnchor;
        limits?: SessionModelContextLimits;
      }
    | { kind: "messages"; seed?: SessionContextSeedRequest },
): { found: true; value: T } | { found: false } {
  const { through, limits } = selection.kind === "messages" ? {} : selection;
  const seed = selection.kind === "messages" ? selection.seed : undefined;
  const compactedReader = !isMainThread && (selection.kind !== "model" || limits !== undefined);
  const resolved = resolveSqliteTranscriptReadScope(scope);
  return withOpenClawAgentDatabaseReadOnly(
    (database) =>
      withTranscriptNavigationSnapshot(
        database.db,
        limits !== undefined || (compactedReader && !isPostgresSqlConnection(database.db))
          ? resolved.sessionId
          : undefined,
        (navigationWriteRevision) => {
          const db = getSessionKysely(database.db);
          const nativeJsonValid = jsonValid(database.db, sql`coalesce(event_json, '{}')`);
          const fence = resolveSqliteSessionTranscriptReadFence({ database, ...resolved });
          const version = readTranscriptContextVersionInTransaction(database, resolved.sessionId);
          if (through) {
            assertSessionTranscriptContextAnchorInDatabase(database, resolved, through);
          }
          const selectRows = (source: typeof db, sessionId: string) =>
            source
              .selectFrom("transcript_events")
              .where("session_id", "=", sessionId)
              .$if(fence !== undefined, (query) => query.where("seq", "<", fence!.beforeRawSeq))
              .$if(through !== undefined, (query) => query.where("seq", "<=", through!.rawSeq));
          const transcriptRows = selectRows(db, resolved.sessionId);
          const [header] = readTranscriptInOrder(
            database.db,
            resolved.sessionId,
            { by: "sequence", limit: 1 },
            (stored: typeof db, { ownerId, first, last }) =>
              selectRows(stored, ownerId)
                .where("seq", ">=", first)
                .where("seq", "<=", last)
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
                .orderBy("seq", "asc"),
          );
          assertTranscriptNavigationValid(header?.navigation_valid);
          function* readRows(
            after: number,
            end: number,
            sequences?: number[],
          ): Generator<ModelContextNavigationRow> {
            const page = transcriptRows
              .where("seq", ">", after)
              .where("seq", "<=", end)
              .$if(sequences !== undefined, (query) =>
                query.where("seq", "in", sqliteNumberSet(sequences!)),
              );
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
                    (selection.kind !== "messages"
                      ? transcriptEventModelBytesSql(database.db)
                      : sql.lit(0)
                    ).as("model_bytes"),
                    (selection.kind !== "messages"
                      ? transcriptEventRetainedModelBytesSql(database.db)
                      : sql.lit(null)
                    ).as("retained_bytes"),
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
                ...(raw === null ? {} : { exceptional: true as const }),
              };
            }
          }
          const readPayload = prepareSqliteQuerySync<ContextEntry, { event_json: string }>(
            database.db,
            (parameter) =>
              transcriptRows.select(transcriptEventJsonSql(database.db).as("event_json")).where(
                "seq",
                "=",
                parameter((row) => row.seq),
              ),
          );
          const refreshToolFacts = (entries: ContextEntry[]) => {
            const checkpointIndex = entries.findLastIndex(
              (entry) => entry.type === "compaction" || entry.type === "reset",
            );
            const checkpoint = entries[checkpointIndex];
            const marked =
              checkpoint?.type === "compaction" && readConsumedBoundary(checkpoint.details);
            if (marked || limits?.forCompaction) {
              const first = marked
                ? entries.findIndex((entry) => entry.id === checkpoint.firstKeptEntryId)
                : checkpointIndex + 1;
              const retained =
                first < 0
                  ? []
                  : entries.slice(first, limits?.forCompaction ? undefined : checkpointIndex);
              if (
                retained.some(
                  (entry) =>
                    entry.type === "message" &&
                    ((entry.message.role === "assistant" && entry.message.api === undefined) ||
                      (entry.message.role === "toolResult" &&
                        !Object.hasOwn(entry.message.details ?? {}, "status"))),
                )
              ) {
                const sources = retained.filter(
                  (entry) =>
                    entry.type === "message" &&
                    ((entry.message.role === "assistant" && entry.message.api === undefined) ||
                      (entry.message.role === "toolResult" &&
                        !Object.hasOwn(entry.message.details ?? {}, "status"))),
                );
                for (const batch of chunkItems(sources, MODEL_CONTEXT_PAYLOAD_BATCH_SIZE)) {
                  const pending = new Map(batch.map((entry) => [entry.seq, entry]));
                  for (const row of iterateSqliteQuerySync(
                    database.db,
                    transcriptRows
                      .select(["seq", transcriptEventJsonSql(database.db).as("event_json")])
                      .where("seq", "in", sqliteNumberSet([...pending.keys()])),
                  )) {
                    const entry = pending.get(row.seq);
                    if (entry?.type !== "message") {
                      throw new Error("Unexpected checkpoint tool source");
                    }
                    const projected = projectSessionModelContextNavigation(
                      hydrateContextEntry(row.event_json, entry),
                    );
                    if (
                      projected.type !== "message" ||
                      projected.id !== entry.id ||
                      projected.message.role !== entry.message.role
                    ) {
                      throw new Error("Checkpoint tool source does not match the selected history");
                    }
                    entry.message = projected.message;
                    pending.delete(row.seq);
                  }
                  if (pending.size) {
                    throw new Error("Checkpoint tool source is unavailable");
                  }
                }
              }
            }
          };
          const {
            rows: navigation,
            entries,
            anchorFound,
            prepared,
          } = readModelContextNavigationPages({
            database: database.db,
            navigationWriteRevision,
            sessionId: resolved.sessionId,
            version,
            anchorId: through?.entryId,
            maxEvents: limits?.modelToolMaxChars === undefined ? limits?.maxEvents : undefined,
            through: Math.min(
              version.rawSeq ?? -1,
              fence ? fence.beforeRawSeq - 1 : Infinity,
              through?.rawSeq ?? Infinity,
            ),
            readRows,
            prepareEntries: refreshToolFacts,
            readCompacted:
              compactedReader &&
              (!fence || (selection.kind !== "messages" && !through)) &&
              !isPostgresSqlConnection(database.db)
                ? () =>
                    readCompactedModelContextNavigation(database, resolved, readRows, {
                      kind: selection.kind,
                      prefixToken:
                        typeof navigationWriteRevision === "string"
                          ? navigationWriteRevision
                          : undefined,
                      through,
                      fence,
                    })
                : undefined,
          });
          if (!anchorFound) {
            throw new SessionTranscriptReadFenceError(
              "Completed-turn anchor is outside the admitted context",
            );
          }
          const toolSourceHashes = new Map<string, string>();
          if (seed) {
            if (seed.admittedKey) {
              const source = transcriptEventNavigationSql(database.db);
              const native = jsonNativeFieldsValid(database.db, source);
              const key = jsonLastStringValue(database.db, source, ["message", "idempotencyKey"]);
              const role = jsonLastStringValue(database.db, source, ["message", "role"]);
              const bySeq = new Map(entries.map((entry) => [entry.seq, entry]));
              for (const batch of chunkItems(
                entries.filter((entry) => entry.type === "message"),
                MODEL_CONTEXT_PAYLOAD_BATCH_SIZE,
              )) {
                for (const row of iterateSqliteQuerySync(
                  database.db,
                  transcriptRows
                    .select(["seq", native.as("native")])
                    .where("seq", "in", sqliteNumberSet(batch.map((entry) => entry.seq)))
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
            }
            const source = transcriptEventJsonSql(database.db);
            const native = jsonNativeFieldsValid(database.db, source);
            const summary = jsonLastStringValue(database.db, source, ["summary"]);
            const summaries = new Set<number>();
            for (const batch of chunkItems(
              entries.filter((entry) => entry.type === "branch_summary"),
              MODEL_CONTEXT_PAYLOAD_BATCH_SIZE,
            )) {
              for (const row of iterateSqliteQuerySync(
                database.db,
                transcriptRows
                  .select(["seq", native.as("native")])
                  .where("seq", "in", sqliteNumberSet(batch.map((entry) => entry.seq)))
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
                    failure = { error };
                    break;
                  }
                }
                let index = 0;
                for (const row of batch.length === 0
                  ? []
                  : iterateSqliteQuerySync(
                      database.db,
                      transcriptRows
                        .select(["seq", transcriptEventJsonSql(database.db).as("event_json")])
                        .where("seq", "in", sqliteNumberSet(batch.map(({ entry }) => entry.seq)))
                        .orderBy("seq", "asc"),
                    )) {
                  const selectedEntry = batch[index++];
                  if (!selectedEntry || selectedEntry.entry.seq !== row.seq) {
                    throw new Error("Unexpected session context payload sequence");
                  }
                  const message = projectSessionContextMessage(selectedEntry, (entry) =>
                    hydrateContextEntry(row.event_json, entry),
                  );
                  if (message) {
                    yield message;
                  }
                }
                if (index !== batch.length) {
                  throw new Error("Missing session context payload");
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
                const bySeq = new Map(batch.map(({ entry }) => [entry.seq, entry]));
                const query = transcriptRows
                  .select((eb) => {
                    const { omitCheckpoint, omission } = modelContextBatchSql(
                      database.db,
                      batch,
                      eb.ref("seq"),
                    );
                    return [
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
                    ];
                  })
                  .where("seq", "in", sqliteNumberSet([...bySeq.keys()]));
                for (const row of iterateSqliteQuerySync(database.db, query)) {
                  sizes.set(bySeq.get(row.seq)!, row.bytes);
                }
              }
              return sizes;
            },
            toolSourceHashes,
            readModelEntries: (requests) => {
              const maxChars = limits?.modelToolMaxChars;
              const lastAssistant = requests.findLastIndex(
                ({ entry }) => entry.type === "message" && entry.message.role === "assistant",
              );
              const trailing =
                maxChars === undefined
                  ? undefined
                  : new Set(requests.slice(lastAssistant + 1).map(({ entry }) => entry));
              const payloads = new Map<ContextEntry, SessionTreeEntry>();
              const hydrate = (entry: ContextEntry, eventJson: string) => {
                const hydrated = hydrateContextEntry(eventJson, entry);
                if (
                  entry.type === "message" &&
                  entry.message.role === "toolResult" &&
                  hydrated.type === "message" &&
                  hydrated.message.role === "toolResult"
                ) {
                  if (isSyntheticMissingToolResult(entry.message)) {
                    hydrated.message.details = { [SYNTHETIC_MISSING_TOOL_RESULT_DETAIL_KEY]: true };
                  } else if (hasUnsettledToolStatus(entry.message.details)) {
                    hydrated.message.details = { [UNSETTLED_TOOL_RESULT_DETAIL_KEY]: true };
                  }
                }
                if (
                  maxChars !== undefined &&
                  hydrated.type === "message" &&
                  hydrated.message.role === "toolResult"
                ) {
                  const source = hydrated.message;
                  const projected = buildToolResultReplacementPlan({
                    messages: [source],
                    maxChars,
                    aggregateBudgetChars: maxChars,
                    protectTrailingToolResults: trailing?.has(entry),
                  }).messages[0];
                  if (projected?.role === "toolResult" && projected !== source) {
                    toolSourceHashes.set(entry.id, hashToolResultText(source));
                    hydrated.message = structuredClone(projected);
                  }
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
                const bySeq = new Map(batch.map(({ entry }) => [entry.seq, entry]));
                const query = transcriptRows
                  .select((eb) => {
                    const { omitCheckpoint, omission } = modelContextBatchSql(
                      database.db,
                      batch,
                      eb.ref("seq"),
                    );
                    return [
                      "seq",
                      projectModelContextEventSql(
                        database.db,
                        transcriptEventJsonSql(database.db),
                        omitCheckpoint,
                        omission,
                        transcriptPredicateSql(database.db, "message_role"),
                        nativeJsonValid,
                      ).as("event_json"),
                    ];
                  })
                  .where("seq", "in", sqliteNumberSet([...bySeq.keys()]));
                for (const row of iterateSqliteQuerySync(database.db, query)) {
                  hydrate(bySeq.get(row.seq)!, row.event_json);
                }
              }
              return payloads;
            },
          });
        },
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
