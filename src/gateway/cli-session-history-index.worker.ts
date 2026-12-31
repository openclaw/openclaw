import { crc32 } from "node:zlib";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  enableNodeSqliteKyselyStatementCache,
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  prepareSqliteQuerySync,
  prepareSqliteQueryTakeFirstSync,
} from "../infra/kysely-sync.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { ChatTurnVisibility } from "./chat-turn-visibility.js";
import {
  orderCliHistoryRows,
  createCliHistoryRow,
  DEDUPE_TIMESTAMP_WINDOW_MS,
  RESERVED_FOR_MEDIA_MATCH,
  mergeCliHistoryRow,
  type CliHistoryMergeStore,
  type HistoryMatch,
  type HistoryRow,
  type HistoryTextMatch,
  type HistoryTextMatchTime,
} from "./cli-session-history-index-policy.js";
import {
  decodeIndexedHistoryText,
  readCliHistoryCoverageUsers,
  readCoveredCliAggregateReconciliation,
} from "./cli-session-history-index.coverage.js";
import {
  type AggregateTextRemoval,
  createCliAssistantCoverage,
  inspectCliAssistantAggregate,
  isCliAssistantAggregateMessage,
  isNativeToolResultMessage,
  stripCoveredAggregateTextForDisplay,
} from "./cli-session-history.merge-aggregates.js";

const INDEX_INSERT_BATCH_ROWS = 65;
const INDEX_ORDINAL_BATCH_ROWS = 256;
const INDEX_INSERT_BATCH_BYTES = 1024 * 1024;

function isClaudeCliAssistantImport(role: string | null, metadata: string | null): boolean {
  if (role !== "assistant" || !metadata) {
    return false;
  }
  const meta = asOptionalRecord(JSON.parse(metadata));
  return normalizeOptionalString(meta?.importedFrom) === "claude-cli";
}
type HistoryDatabase = {
  messages: HistoryRow;
  imports: HistoryRow;
  floors: { role: string; text: string; minimum_order: number };
  coverage_aggregates: { message_id: number; plan: string };
  coverage_segments: { import_id: number; turn: number };
};

export class CliSessionHistoryIndex {
  private readonly database;
  private readonly db;
  private readonly insertMessage;
  private readonly insertImport;
  private readonly assignOrdinal;
  private readonly insertCoverageAggregate;
  private readonly insertCoverageSegment;
  private readonly readOrderFloor;
  private readonly advanceOrderFloor;
  private readonly importedTextChecksums = new Set<number>();
  private readonly pendingImports: HistoryRow[] = [];
  private pendingImportBytes = 0;
  private readonly nativeTurns = new ChatTurnVisibility();
  private readonly localRuns = new ChatTurnVisibility();
  private nextLocal = 0;
  private nextImport = 0;
  private expanded = false;
  private hasAggregates = false;
  private readonly coverage = createCliAssistantCoverage();
  private readonly nativeToolResultImports: boolean[] = [];
  private aggregateTextRemovals = new Map<number, AggregateTextRemoval>();
  private droppedLocalIds = new Set<number>();
  count = 0;

  constructor() {
    this.database = openNodeSqliteDatabase("");
    this.db = getNodeSqliteKysely<HistoryDatabase>(this.database);
    const columns = `id INTEGER PRIMARY KEY, local_seq INTEGER, import_ref INTEGER, message_id TEXT, payload TEXT, bytes INTEGER NOT NULL, role TEXT,
      text TEXT, drift_text TEXT, timestamp REAL, record_timestamp REAL, external_key TEXT, media_key TEXT,
      media_prompt INTEGER NOT NULL, metadata TEXT, consumed INTEGER NOT NULL,
      ordinal INTEGER`;
    // sqlite-allow-raw -- Reconstructible temporary schema; no canonical writes or durability.
    this.database
      .exec(`PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA cache_size = -2048;
      CREATE TABLE messages (${columns}); CREATE TABLE imports (${columns});
      CREATE TABLE floors (role TEXT NOT NULL, text TEXT NOT NULL, minimum_order INTEGER NOT NULL, PRIMARY KEY(role,text));
      CREATE INDEX match_external ON messages(external_key, id);
      CREATE INDEX match_text ON messages(role, text, consumed, id);
      CREATE INDEX match_timed_text ON messages(role, text, consumed, id) WHERE timestamp IS NOT NULL;
      CREATE INDEX match_undated_text ON messages(role, text, consumed, id) WHERE timestamp IS NULL;
      CREATE INDEX match_media ON messages(media_key, consumed, id);
      CREATE INDEX message_identity ON messages(message_id);
      CREATE INDEX local_sequence ON messages(local_seq);
      CREATE UNIQUE INDEX history_ordinal ON messages(ordinal);
      CREATE TABLE coverage_aggregates (message_id INTEGER PRIMARY KEY, plan TEXT NOT NULL);
      CREATE TABLE coverage_segments (import_id INTEGER PRIMARY KEY, turn INTEGER NOT NULL);
      CREATE INDEX coverage_segment_turn ON coverage_segments(turn, import_id);`);
    enableNodeSqliteKyselyStatementCache(this.database);
    this.insertMessage = this.createInserter("messages");
    this.insertImport = this.createInserter("imports");
    this.insertCoverageAggregate = prepareSqliteQuerySync<{ messageId: number; plan: string }>(
      this.database,
      (parameter) =>
        this.db
          .insertInto("coverage_aggregates")
          .values({
            message_id: parameter((row) => row.messageId),
            plan: parameter((row) => row.plan),
          })
          .onConflict((conflict) => conflict.column("message_id").doNothing()),
    );
    this.insertCoverageSegment = prepareSqliteQuerySync<{ importId: number; turn: number }>(
      this.database,
      (parameter) =>
        this.db.insertInto("coverage_segments").values({
          import_id: parameter((row) => row.importId),
          turn: parameter((row) => row.turn),
        }),
    );
    this.readOrderFloor = prepareSqliteQueryTakeFirstSync<
      { role: string; text: string },
      { minimum_order: number }
    >(this.database, (parameter) =>
      this.db
        .selectFrom("floors")
        .select("minimum_order")
        .where(
          "role",
          "=",
          parameter((row) => row.role),
        )
        .where(
          "text",
          "=",
          parameter((row) => row.text),
        ),
    );
    this.advanceOrderFloor = prepareSqliteQuerySync<{
      role: string;
      text: string;
      minimumOrder: number;
    }>(this.database, (parameter) =>
      this.db
        .insertInto("floors")
        .values({
          role: parameter((row) => row.role),
          text: parameter((row) => row.text),
          minimum_order: parameter((row) => row.minimumOrder),
        })
        .onConflict((conflict) =>
          conflict.columns(["role", "text"]).doUpdateSet((eb) => ({
            minimum_order:
              /* pg-sqlite-only: This display index owns a private native SQLite database. */ eb.fn<number>(
                "max",
                [eb.ref("floors.minimum_order"), eb.ref("excluded.minimum_order")],
              ),
          })),
        ),
    );
    this.assignOrdinal = prepareSqliteQuerySync<{ id: number; ordinal: number }>(
      this.database,
      (parameter) =>
        this.db
          .updateTable("messages")
          .set({ ordinal: parameter((row) => row.ordinal) })
          .where(
            "id",
            "=",
            parameter((row) => row.id),
          ),
    );
  }

  private createInserter(table: "messages" | "imports") {
    return prepareSqliteQuerySync<HistoryRow>(this.database, (parameter) => {
      const query = this.db.insertInto(table).values({
        id: parameter((row) => row.id),
        local_seq: parameter((row) => row.local_seq),
        import_ref: parameter((row) => row.import_ref),
        message_id: parameter((row) => row.message_id),
        payload: parameter((row) => row.payload),
        bytes: parameter((row) => row.bytes),
        role: parameter((row) => row.role),
        text: parameter((row) => row.text),
        drift_text: parameter((row) => row.drift_text),
        timestamp: parameter((row) => row.timestamp),
        record_timestamp: parameter((row) => row.record_timestamp),
        external_key: parameter((row) => row.external_key),
        media_key: parameter((row) => row.media_key),
        media_prompt: parameter((row) => row.media_prompt),
        metadata: parameter((row) => row.metadata),
        consumed: parameter((row) => row.consumed),
        ordinal: parameter((row) => row.ordinal),
      });
      return table === "messages"
        ? query.onConflict((conflict) => conflict.column("id").doNothing())
        : query;
    });
  }

  close(): void {
    this.coverage.release();
    this.importedTextChecksums.clear();
    this.pendingImports.length = 0;
    this.nativeToolResultImports.length = 0;
    this.aggregateTextRemovals.clear();
    this.droppedLocalIds.clear();
    this.database.close();
  }

  appendLocal(messages: readonly { message: unknown; seq: number }[]): void {
    for (let offset = 0; offset < messages.length; offset += INDEX_INSERT_BATCH_ROWS) {
      let aggregates: Array<{ messageId: number; plan: string }> | undefined;
      const rows = messages
        .slice(offset, offset + INDEX_INSERT_BATCH_ROWS)
        .map(({ message, seq }) => {
          this.localRuns.observeRun(message);
          const id = seq - 1;
          this.nextLocal = Math.max(this.nextLocal, id + 1);
          const row = createCliHistoryRow(message, id, seq);
          const plan = isCliAssistantAggregateMessage(message, row.role ?? undefined)
            ? inspectCliAssistantAggregate(message)
            : undefined;
          if (plan) {
            (aggregates ??= []).push({ messageId: id, plan: JSON.stringify(plan) });
          } else if (
            row.text !== null &&
            this.nextImport > 0 &&
            !this.importedTextChecksums.has(crc32(row.text))
          ) {
            row.text = null;
          }
          return row;
        });
      runSqliteImmediateTransactionSync(this.database, () => {
        for (const row of rows) {
          this.insertMessage(row);
        }
        if (aggregates) {
          for (const aggregate of aggregates) {
            this.insertCoverageAggregate(aggregate);
          }
          this.hasAggregates = true;
        }
      });
    }
  }

  appendImported(message: unknown): void {
    this.nativeTurns.observeNative(message);
    const row = createCliHistoryRow(message, this.nextImport++);
    for (const text of [row.text, row.drift_text]) {
      if (text !== null) {
        this.importedTextChecksums.add(crc32(text));
      }
    }
    this.nativeToolResultImports[row.id] = isNativeToolResultMessage(message);
    if (this.pendingImportBytes + row.bytes > INDEX_INSERT_BATCH_BYTES) {
      this.flushImports();
    }
    this.pendingImports.push(row);
    this.pendingImportBytes += row.bytes;
    if (this.pendingImports.length >= INDEX_INSERT_BATCH_ROWS) {
      this.flushImports();
    }
  }

  private noteImportedCoverage(
    imported: Pick<HistoryRow, "id" | "role" | "text" | "timestamp" | "metadata" | "external_key">,
    match?: HistoryMatch,
    byIdentity = false,
    byRecordTime = false,
  ): void {
    const matchedUser = match?.role === "user" ? match : undefined;
    const noted = this.coverage.noteImported({
      role: imported.role,
      timestamp: imported.timestamp,
      duplicate: Boolean(match),
      claudeAssistant: isClaudeCliAssistantImport(imported.role, imported.metadata),
      matchedLocalTurn: matchedUser?.id,
      matchedLocalText: matchedUser ? decodeIndexedHistoryText(matchedUser.text) : undefined,
      matchedByIdentity: byIdentity && matchedUser !== undefined,
      matchedByRecordTime: byRecordTime,
      excludeExternalIdentity: imported.external_key !== null,
      toolResult: this.nativeToolResultImports[imported.id] === true,
      hasText: imported.text !== null,
    });
    if (noted.segmentTurn !== undefined) {
      this.insertCoverageSegment({ importId: imported.id, turn: noted.segmentTurn });
    }
  }

  private flushImports(): void {
    if (!this.pendingImports.length) {
      return;
    }
    runSqliteImmediateTransactionSync(this.database, () => {
      for (const row of this.pendingImports) {
        this.insertImport(row);
      }
    });
    this.pendingImports.length = 0;
    this.pendingImportBytes = 0;
  }

  finish(covered?: ReadonlyMap<number, number>): void {
    this.flushImports();
    this.importedTextChecksums.clear();
    executeSqliteQuerySync(
      this.database,
      this.db
        .updateTable("messages")
        .set({ consumed: 1 })
        .where(
          "id",
          "in",
          this.db
            .selectFrom("messages")
            .select(({ fn }) => fn.max<number>("id").as("id"))
            .where(
              "external_key",
              "in",
              this.db
                .selectFrom("imports")
                .select("external_key")
                .where("external_key", "is not", null),
            )
            .groupBy("external_key"),
        ),
    );
    if (this.hasAggregates) {
      this.coverage.setLocalUsers(readCliHistoryCoverageUsers(this.database));
    }
    executeSqliteQuerySync(
      this.database,
      this.db
        .updateTable("messages")
        .set({ consumed: RESERVED_FOR_MEDIA_MATCH })
        .where("consumed", "=", 0)
        .where(
          "media_key",
          "in",
          this.db.selectFrom("imports").select("media_key").where("media_key", "is not", null),
        ),
    );
    const candidates = () =>
      this.db.selectFrom("messages").select(["id", "text", "metadata", "role", "external_key"]);
    const matchExternal = prepareSqliteQueryTakeFirstSync<string, HistoryMatch>(
      this.database,
      (parameter) =>
        candidates()
          .where(
            "external_key",
            "=",
            parameter((key) => key),
          )
          .orderBy("id", "desc")
          .limit(1),
    );
    const matchMedia = prepareSqliteQueryTakeFirstSync<string, HistoryMatch>(
      this.database,
      (parameter) =>
        candidates()
          .where(
            "media_key",
            "=",
            parameter((key) => key),
          )
          .where("local_seq", "is not", null)
          .where("consumed", "=", RESERVED_FOR_MEDIA_MATCH)
          .orderBy("id")
          .limit(1),
    );
    const textMatchers = (external: boolean) => {
      const create = (time: HistoryTextMatchTime) =>
        prepareSqliteQueryTakeFirstSync<HistoryTextMatch, HistoryMatch>(
          this.database,
          (parameter) => {
            let query = candidates()
              .where(
                "role",
                "=",
                parameter((row) => row.role),
              )
              .where(
                "text",
                "=",
                parameter((row) => row.text),
              )
              .where("consumed", "=", 0)
              .where(
                "id",
                ">=",
                parameter((row) => row.floor),
              )
              .orderBy("id")
              .limit(1);
            if (external) {
              query = query.where("external_key", "is", null);
            }
            if (time === "window" || time === "recorded") {
              const column = time === "window" ? "timestamp" : "record_timestamp";
              query = query
                .where(
                  column,
                  ">=",
                  parameter((row) => (row.timestamp ?? 0) - DEDUPE_TIMESTAMP_WINDOW_MS),
                )
                .where(
                  column,
                  "<=",
                  parameter((row) => (row.timestamp ?? 0) + DEDUPE_TIMESTAMP_WINDOW_MS),
                );
            } else if (time === "missing") {
              query = query.where("timestamp", "is", null);
            }
            return query;
          },
        );
      return {
        any: create("any"),
        window: create("window"),
        recorded: create("recorded"),
        missing: create("missing"),
      };
    };
    const matchers = { withIdentity: textMatchers(true), withoutIdentity: textMatchers(false) };
    const consume = prepareSqliteQuerySync<Pick<HistoryRow, "id" | "metadata" | "external_key">>(
      this.database,
      (parameter) =>
        this.db
          .updateTable("messages")
          .set({
            metadata: parameter((row) => row.metadata),
            consumed: 1,
            external_key: parameter((row) => row.external_key),
          })
          .where(
            "id",
            "=",
            parameter((row) => row.id),
          ),
    );
    const store: CliHistoryMergeStore = {
      nativeTurns: this.nativeTurns,
      localRuns: this.localRuns,
      matchExternal,
      matchMedia,
      matchers,
      consume,
      onMatch: this.hasAggregates
        ? (imported, matched, byIdentity, byRecordTime) =>
            this.noteImportedCoverage(imported, matched, byIdentity, byRecordTime)
        : undefined,
      minimumOrder: (role, text) =>
        this.readOrderFloor({ role: role ?? "", text })?.minimum_order ?? 0,
      advanceOrderFloor: (floor) => {
        this.advanceOrderFloor(floor);
      },
    };
    for (let offset = 0; offset < this.nextImport; offset += INDEX_INSERT_BATCH_ROWS) {
      const batch = executeSqliteQuerySync(
        this.database,
        this.db
          .selectFrom("imports")
          .select([
            "id",
            "local_seq",
            "import_ref",
            "message_id",
            "bytes",
            "role",
            "text",
            "drift_text",
            "timestamp",
            "record_timestamp",
            "external_key",
            "media_key",
            "media_prompt",
            "metadata",
            "consumed",
            "ordinal",
          ])
          .where("id", ">=", offset)
          .orderBy("id")
          .limit(INDEX_INSERT_BATCH_ROWS),
      ).rows;
      runSqliteImmediateTransactionSync(this.database, () => {
        for (const imported of batch) {
          if (!mergeCliHistoryRow(imported, store, covered?.get(imported.id))) {
            if (this.hasAggregates) {
              this.noteImportedCoverage(imported);
            }
            this.insertMessage({
              ...imported,
              id: this.nextLocal++,
              payload: null,
              import_ref: imported.id,
              consumed: 1,
            });
            this.expanded = true;
          }
        }
      });
    }
    this.coverage.release();
    let selected = executeSqliteQuerySync(
      this.database,
      this.db
        .selectFrom("messages")
        .select(["id", "local_seq", "import_ref", "timestamp"])
        .orderBy("id"),
    ).rows;
    if (this.hasAggregates) {
      const reconciliation = readCoveredCliAggregateReconciliation(this.database);
      this.aggregateTextRemovals = reconciliation.aggregateTextRemovals;
      this.droppedLocalIds = reconciliation.droppedAggregateIds;
      if (reconciliation.updatedImportPayloads.size > 0) {
        this.writeReconciledImportPayloads(reconciliation.updatedImportPayloads, selected);
      }
      if (
        reconciliation.droppedAggregateIds.size > 0 ||
        reconciliation.droppedImportRefs.size > 0
      ) {
        selected = selected.filter(
          (row) =>
            !reconciliation.droppedAggregateIds.has(row.id) &&
            (row.import_ref === null || !reconciliation.droppedImportRefs.has(row.import_ref)),
        );
      }
    }
    const order = this.expanded ? orderCliHistoryRows(selected) : selected;
    for (let offset = 0; offset < order.length; offset += INDEX_ORDINAL_BATCH_ROWS) {
      const end = Math.min(order.length, offset + INDEX_ORDINAL_BATCH_ROWS);
      runSqliteImmediateTransactionSync(this.database, () => {
        for (let ordinal = offset; ordinal < end; ordinal++) {
          this.assignOrdinal({ id: order[ordinal]!.id, ordinal });
        }
      });
    }
    this.count = order.length;
  }

  private writeReconciledImportPayloads(
    updatedImportPayloads: ReadonlyMap<number, string>,
    selected: ReadonlyArray<{ id: number; import_ref: number | null }>,
  ): void {
    const importRefToMessageId = new Map<number, number>();
    for (const row of selected) {
      if (row.import_ref !== null && updatedImportPayloads.has(row.import_ref)) {
        importRefToMessageId.set(row.import_ref, row.id);
      }
    }
    const updateImportPayload = prepareSqliteQuerySync<{ id: number; payload: string }>(
      this.database,
      (parameter) =>
        this.db
          .updateTable("imports")
          .set({ payload: parameter((row) => row.payload) })
          .where(
            "id",
            "=",
            parameter((row) => row.id),
          ),
    );
    const updateMessageBytes = prepareSqliteQuerySync<{ id: number; bytes: number }>(
      this.database,
      (parameter) =>
        this.db
          .updateTable("messages")
          .set({ bytes: parameter((row) => row.bytes) })
          .where(
            "id",
            "=",
            parameter((row) => row.id),
          ),
    );
    runSqliteImmediateTransactionSync(this.database, () => {
      for (const [id, payload] of updatedImportPayloads) {
        updateImportPayload({ id, payload });
        const messageId = importRefToMessageId.get(id);
        if (messageId !== undefined) {
          updateMessageBytes({ id: messageId, bytes: Buffer.byteLength(payload, "utf8") });
        }
      }
    });
  }

  get importedCount(): number {
    return this.nextImport;
  }

  rows(start: number, end: number) {
    return executeSqliteQuerySync(
      this.database,
      this.db
        .selectFrom("messages")
        .select(["id", "local_seq", "metadata", "ordinal", "bytes"])
        .where("ordinal", ">=", start)
        .where("ordinal", "<", end)
        .orderBy("ordinal"),
    ).rows;
  }

  message(id: number): unknown {
    const row = executeSqliteQueryTakeFirstSync(
      this.database,
      this.db
        .selectFrom("messages")
        .innerJoin("imports", "imports.id", "messages.import_ref")
        .select("imports.payload")
        .where("messages.id", "=", id),
    );
    return row?.payload ? JSON.parse(row.payload) : undefined;
  }

  projectLocalMessage(id: number, message: unknown): unknown {
    const removal = this.aggregateTextRemovals.get(id);
    return removal ? stripCoveredAggregateTextForDisplay(message, removal) : message;
  }

  isDroppedLocal(localSeq?: number, messageId?: string): boolean {
    if (this.droppedLocalIds.size === 0 || (localSeq === undefined && messageId === undefined)) {
      return false;
    }
    let query = this.db
      .selectFrom("messages")
      .select("id")
      .where("local_seq", "is not", null)
      .where("ordinal", "is", null);
    if (localSeq !== undefined) {
      query = query.where("local_seq", "=", localSeq);
    }
    if (messageId !== undefined) {
      query = query.where("message_id", "=", JSON.stringify(messageId));
    }
    const row = executeSqliteQueryTakeFirstSync(this.database, query.limit(1));
    return row !== undefined && this.droppedLocalIds.has(row.id);
  }

  localOrdinal(seq: number): number | undefined {
    return (
      executeSqliteQueryTakeFirstSync(
        this.database,
        this.db.selectFrom("messages").select("ordinal").where("local_seq", "=", seq),
      )?.ordinal ?? undefined
    );
  }

  ordinal(messageId: string): number | undefined {
    return (
      executeSqliteQueryTakeFirstSync(
        this.database,
        this.db
          .selectFrom("messages")
          .select("ordinal")
          .where("message_id", "=", JSON.stringify(messageId))
          .orderBy("ordinal")
          .limit(1),
      )?.ordinal ?? undefined
    );
  }
}
