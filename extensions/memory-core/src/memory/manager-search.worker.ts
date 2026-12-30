import type { EngineConnection } from "openclaw/plugin-sdk/database-engine-worker-runtime";
import {
  openOpenClawAgentDatabaseReadOnly,
  retainOpenClawAgentDatabaseReadOnly,
  loadSqliteVecExtension,
  readOpenClawAgentDatabaseIdentity,
  withOpenClawAgentDatabaseReadOnly,
} from "openclaw/plugin-sdk/memory-core-host-engine-knn";
import {
  isPostgresSqlConnection,
  getDatabaseEngineSelection,
  DatabaseSearchCapabilityUnavailableError,
  readCuratedMemoryTriggerCandidates,
  readCuratedProjectMemoryCandidates,
  MEMORY_INDEX_FTS_TABLE,
  MEMORY_INDEX_STATE_TABLE,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
  getAdmittedSqliteSchemaFacts,
  tableExists,
  tableHasColumn,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { serveWorkerTasks } from "openclaw/plugin-sdk/worker-task-server";
import { readMemoryOriginsInWorker } from "../memory-entry-origin-reads.js";
import type {
  MemoryOriginReadInput,
  MemoryOriginReadOutput,
} from "../memory-entry-origins-task.js";
import { readMemoryForgetIndexInWorker } from "../memory-forget-index-read.js";
import type { ForgetIndexPlan, ForgetIndexReadInput } from "../memory-forget-index-task.js";
import { quotationMatcher, type QuotationCandidate } from "../session-quotation-match.js";
import type { MemoryDatabaseAdmission } from "./manager-database-admission.js";
import { readMemoryIndex, type MemoryIndexReadCommand } from "./manager-index-read.js";
import {
  readMemoryRetrievalIndexState,
  readMemoryRecallData,
  readMemoryDatabaseFacts,
  type MemoryRecallQuery,
} from "./manager-retrieval-read.js";
import { searchKeywordWithFallback } from "./manager-search-keyword.js";
import {
  searchPostgresMemoryKeyword,
  searchPostgresMemoryVector,
} from "./manager-search-postgres.js";
import type {
  MemoryKeywordWorkerQuery,
  MemoryKeywordWorkerResult,
  MemoryVectorWorkerQuery,
} from "./manager-search-types.js";
import { searchChunksByEmbedding } from "./manager-search-vector.js";
import { inspectMemoryIndexPresenceInWorker } from "./manager-status-presence.js";
import { collectMemoryStatusSnapshot, type MemoryStatusQuery } from "./manager-status-state.js";

export type MemorySearchWorkerInput =
  | ForgetIndexReadInput
  | MemoryOriginReadInput
  | { kind: "prewarm" }
  | { kind: "presence"; databasePath: string; agentId?: string }
  | ({ databasePath: string; agentId: string } & (
      | { kind: "keyword"; query: MemoryKeywordWorkerQuery; includeIndexState?: boolean }
      | { kind: "vector"; query: MemoryVectorWorkerQuery }
      | { kind: "indexed-quotations"; candidates: readonly QuotationCandidate[] }
      | { kind: "index-state"; checkTriggers?: boolean }
      | { kind: "admission" }
      | { kind: "status"; query: MemoryStatusQuery }
      | { kind: "vector-load"; extensionPath?: string }
      | {
          kind: "index-read";
          command: MemoryIndexReadCommand;
        }
      | ({ kind: "recall-metadata" } & MemoryRecallQuery)
      | {
          kind: "curated";
          projectsOnly: boolean;
          limit: number;
          activeProjectKeys?: string[];
          checkProvenanceRepair: boolean;
        }
    ));
export type MemorySearchWorkerOutput =
  | { kind: "indexed-quotations"; hashes: string[] }
  | { kind: "forget-index-plan"; plan: ForgetIndexPlan }
  | MemoryOriginReadOutput
  | { kind: "prewarm" }
  | { kind: "presence"; present: boolean }
  | {
      kind: "index-state";
      state: ReturnType<typeof readMemoryRetrievalIndexState> & { hasTriggers?: boolean };
    }
  | { kind: "admission"; admission: MemoryDatabaseAdmission }
  | { kind: "status"; snapshot: ReturnType<typeof collectMemoryStatusSnapshot> }
  | { kind: "vector-load"; result: Awaited<ReturnType<typeof loadSqliteVecExtension>> }
  | { kind: "index-read"; read: ReturnType<typeof readMemoryIndex> }
  | ({ kind: "recall-metadata" } & ReturnType<typeof readMemoryRecallData>)
  | {
      kind: "curated";
      rows: ReturnType<typeof readCuratedMemoryTriggerCandidates>;
      provenanceRepairPending: boolean;
    }
  | MemoryKeywordWorkerResult
  | {
      kind: "vector";
      rows: Awaited<ReturnType<typeof searchChunksByEmbedding>>;
      capabilityError?: { capability: "fullText" | "vector"; message: string };
    };

export function executeMemorySearchWorkerQuery(
  database: EngineConnection,
  request: { kind: "vector"; query: MemoryVectorWorkerQuery },
): Promise<Extract<MemorySearchWorkerOutput, { kind: "vector" }>>;
export function executeMemorySearchWorkerQuery(
  database: EngineConnection,
  request: { kind: "keyword"; query: MemoryKeywordWorkerQuery },
): Promise<MemoryKeywordWorkerResult>;
export async function executeMemorySearchWorkerQuery(
  database: EngineConnection,
  request:
    | { kind: "vector"; query: MemoryVectorWorkerQuery }
    | { kind: "keyword"; query: MemoryKeywordWorkerQuery },
): Promise<MemoryKeywordWorkerResult | Extract<MemorySearchWorkerOutput, { kind: "vector" }>> {
  if (isPostgresSqlConnection(database)) {
    return request.kind === "vector"
      ? { kind: "vector", rows: await searchPostgresMemoryVector(database, request.query) }
      : { kind: "keyword", ...(await searchPostgresMemoryKeyword(database, request.query)) };
  }
  const db = database;
  return request.kind === "vector"
    ? { kind: "vector", rows: await searchChunksByEmbedding({ ...request.query, db }) }
    : { kind: "keyword", ...(await searchKeywordWithFallback({ ...request.query, db })) };
}

serveWorkerTasks(async (input): Promise<MemorySearchWorkerOutput> => {
  // SAFETY: The paired runtime constructs the private request union.
  const request = input as MemorySearchWorkerInput;
  if (request.kind === "prewarm") {
    return { kind: "prewarm" };
  }
  if (request.kind === "presence") {
    if (getDatabaseEngineSelection()?.effectiveEngines.agent === "postgres") {
      const result = withOpenClawAgentDatabaseReadOnly(
        ({ db }) => {
          if (!tableExists(db, MEMORY_INDEX_STATE_TABLE)) {
            return false;
          }
          const facts = readMemoryDatabaseFacts(db);
          return (
            facts.meta !== null ||
            facts.hasIndexedChunks ||
            Boolean(db.prepare("SELECT 1 FROM memory_index_sources LIMIT 1").get())
          );
        },
        { agentId: request.agentId ?? "main", path: request.databasePath },
      );
      return { kind: "presence", present: result.found && result.value };
    }
    return { kind: "presence", present: inspectMemoryIndexPresenceInWorker(request.databasePath) };
  }
  if (request.kind === "forget-index-plan") {
    return { kind: request.kind, plan: await readMemoryForgetIndexInWorker(request) };
  }
  if (request.kind === "origin-rows" || request.kind === "session-tombstones") {
    return readMemoryOriginsInWorker(request);
  }
  if (request.kind === "recall-metadata") {
    const result = withOpenClawAgentDatabaseReadOnly(
      ({ db }) => readMemoryRecallData(db, request),
      { agentId: request.agentId, path: request.databasePath },
    );
    if (!result.found) {
      throw new Error(`Memory search database unavailable: ${result.reason}`);
    }
    return { kind: "recall-metadata", ...result.value };
  }
  const target = { agentId: request.agentId, path: request.databasePath };
  const opened =
    request.kind === "vector-load"
      ? openOpenClawAgentDatabaseReadOnly(target, { allowExtension: true })
      : retainOpenClawAgentDatabaseReadOnly(target);
  if (!opened.found) {
    if (opened.reason === "database-missing" && request.kind === "admission") {
      return { kind: "admission", admission: { hasIndex: false, ftsAvailable: false } };
    }
    if (opened.reason === "database-missing" && request.kind === "status") {
      return {
        kind: "status",
        snapshot: collectMemoryStatusSnapshot(undefined, request.databasePath, request.query),
      };
    }
    if (
      opened.reason === "database-missing" &&
      (request.kind === "index-state" || (request.kind === "keyword" && request.includeIndexState))
    ) {
      const state: ReturnType<typeof readMemoryRetrievalIndexState> = {
        meta: null,
        hasIndexedChunks: false,
        hasIndexedSessions: false,
        hasFtsContent: false,
        vectorState: { state: "empty" },
      };
      return request.kind === "index-state"
        ? { kind: "index-state", state }
        : { kind: "keyword", indexState: state, body: { rows: [] }, path: { rows: [] } };
    }
    throw new Error(`Memory search database unavailable: ${opened.reason}`);
  }
  try {
    const db = opened.database.db;
    if (request.kind === "admission" || request.kind === "status") {
      const schema = getAdmittedSqliteSchemaFacts(db);
      const postgres = isPostgresSqlConnection(db);
      if (!schema && !postgres) {
        throw new Error("Memory reader requires admitted schema facts");
      }
      const hasIndex = tableExists(db, MEMORY_INDEX_STATE_TABLE);
      if (request.kind === "admission") {
        return {
          kind: "admission",
          admission: {
            hasIndex,
            ...(postgres ? { engine: "postgres" as const } : {}),
            ftsAvailable:
              hasIndex &&
              (postgres
                ? tableHasColumn(db, "memory_index_chunks", "openclaw_search")
                : schema!.tables.has(MEMORY_INDEX_FTS_TABLE)),
            facts: hasIndex ? readMemoryDatabaseFacts(db) : undefined,
            identity: readOpenClawAgentDatabaseIdentity(opened.database),
          },
        };
      }
      return {
        kind: "status",
        snapshot: collectMemoryStatusSnapshot(
          hasIndex ? db : undefined,
          request.databasePath,
          request.query,
        ),
      };
    }
    if (request.kind === "vector-load") {
      if (isPostgresSqlConnection(db)) {
        return { kind: "vector-load", result: { ok: true } };
      }
      return {
        kind: "vector-load",
        result: await loadSqliteVecExtension({ db, extensionPath: request.extensionPath }),
      };
    }
    if (request.kind === "indexed-quotations") {
      const matcher = quotationMatcher(request.candidates);
      if (tableExists(db, "memory_index_chunks")) {
        const rows = getNodeSqliteKysely<{ memory_index_chunks: { source: string; text: string } }>(
          db,
        )
          .selectFrom("memory_index_chunks")
          .select("text")
          .where("source", "=", "memory");
        for (const { text } of iterateSqliteQuerySync(db, rows)) {
          matcher.scan(text);
          if (matcher.matches.size === request.candidates.length) {
            break;
          }
        }
      }
      return { kind: request.kind, hashes: [...matcher.matches] };
    }
    if (request.kind === "index-read") {
      return {
        kind: "index-read",
        read: readMemoryIndex(db, request.command),
      };
    }
    if (request.kind === "index-state") {
      const state = readMemoryRetrievalIndexState(db);
      if (request.checkTriggers && state.hasIndexedChunks) {
        const metadata = getNodeSqliteKysely<{
          memory_index_chunk_recall_metadata: { triggers: string | null };
        }>(db);
        const hasTriggers =
          executeSqliteQuerySync(
            db,
            metadata
              .selectFrom("memory_index_chunk_recall_metadata")
              .select("triggers")
              .where("triggers", "is not", null)
              .limit(1),
          ).rows.length > 0;
        return { kind: "index-state", state: { ...state, hasTriggers } };
      }
      return { kind: "index-state", state };
    }
    if (request.kind === "curated") {
      const provenanceRepairPending =
        request.checkProvenanceRepair &&
        executeSqliteQuerySync(
          db,
          getNodeSqliteKysely<{ memory_index_sources: { source: string; hash: string } }>(db)
            .selectFrom("memory_index_sources")
            .select("hash")
            .where("source", "=", "memory")
            .where("hash", "=", "")
            .limit(1),
        ).rows.length > 0;
      return {
        kind: "curated",
        provenanceRepairPending,
        rows: provenanceRepairPending
          ? []
          : request.projectsOnly
            ? readCuratedProjectMemoryCandidates(db, request.limit, request.activeProjectKeys ?? [])
            : readCuratedMemoryTriggerCandidates(db, request.limit, request.activeProjectKeys),
      };
    }
    if (request.kind === "vector") {
      try {
        return await executeMemorySearchWorkerQuery(db, request);
      } catch (error) {
        if (error instanceof DatabaseSearchCapabilityUnavailableError) {
          return {
            kind: "vector",
            rows: [],
            capabilityError: { capability: error.capability, message: error.message },
          };
        }
        throw error;
      }
    }
    const indexState = request.includeIndexState ? readMemoryRetrievalIndexState(db) : undefined;
    const { body, path } = await executeMemorySearchWorkerQuery(db, request);
    const recallData = request.query.includeRecallMetadata
      ? readMemoryRecallData(db, {
          candidates: [...body.rows, ...path.rows],
          includeMemoryMtimes: false,
        })
      : undefined;
    return {
      kind: "keyword",
      body,
      path,
      ...(indexState ? { indexState } : {}),
      ...(recallData ? { recallData } : {}),
    };
  } finally {
    if ("claim" in opened) {
      opened.claim.release();
    } else {
      opened.database.close();
    }
  }
});
