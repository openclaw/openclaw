import { withFreshOpenClawAgentDatabaseReadOnly } from "openclaw/plugin-sdk/memory-core-host-engine-knn";
import {
  isPostgresSqlConnection,
  loadSqliteVecExtension,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
  openNodeSqliteDatabase,
  tableExists,
  tableHasColumn,
  sqliteStringSet,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import { referencesSession, scrubMemoryContent } from "./memory-forget-content.js";
import type {
  ForgetDatabase,
  ForgetIndexPlan,
  ForgetIndexReadInput,
} from "./memory-forget-index-task.js";
import { isMemorySessionIndexable } from "./memory/manager-session-sync-state.js";
import { hasSelectedSessionImport } from "./session-import-item.js";

export async function readMemoryForgetIndexInWorker(
  request: ForgetIndexReadInput,
): Promise<ForgetIndexPlan> {
  const options = {
    agentId: request.agentId,
    path: request.databasePath,
    env: { OPENCLAW_STATE_DIR: request.stateDir },
  };
  const params = {
    agentId: request.agentId,
    removedPaths: new Set(request.removedPaths),
    sessionIds: new Set(request.sessionIds),
    excludedSessionIds: new Set(request.excludedSessionIds),
    entryKeys: new Set(request.entryKeys),
    corpusSnippets: new Set(request.corpusSnippets),
    quotations: new Map(request.quotations.map(([length, hashes]) => [length, new Set(hashes)])),
  };
  const result = withFreshOpenClawAgentDatabaseReadOnly(({ db }) => {
    const postgres = isPostgresSqlConnection(db);
    const kysely = getNodeSqliteKysely<ForgetDatabase>(db);
    const indexedChunksBase = kysely
      .selectFrom("memory_index_chunks as chunk")
      .select(["chunk.id", "chunk.path", "chunk.source"])
      .$if(tableExists(db, "memory_index_chunk_provenance"), (query) =>
        query
          .leftJoin(
            "memory_index_chunk_provenance as provenance",
            "provenance.chunk_id",
            "chunk.id",
          )
          .select([
            "provenance.origin_class as originClass",
            "provenance.session_kind as sessionKind",
          ]),
      );
    type IndexedChunk = {
      id: string;
      path: string;
      source: string;
      originClass?: ForgetDatabase["memory_index_chunk_provenance"]["origin_class"] | null;
      sessionKind?: ForgetDatabase["memory_index_chunk_provenance"]["session_kind"] | null;
    };
    const indexedChunksQuery = indexedChunksBase.select((eb) =>
      eb.case("chunk.source").when("sessions").then("").else(eb.ref("chunk.text")).end().as("text"),
    );
    const changedPaths = new Set(request.changedPaths);
    const matchesChunk = (chunk: IndexedChunk) =>
      changedPaths.has(chunk.path) ||
      referencesSession(chunk.path, params.agentId, params.sessionIds) ||
      (params.sessionIds.size > 0 &&
        chunk.source === "sessions" &&
        (chunk.originClass === "system" ||
          !isMemorySessionIndexable({ sessionKind: chunk.sessionKind ?? "unknown" }) ||
          referencesSession(chunk.path, params.agentId, params.excludedSessionIds)));
    const chunks: IndexedChunk[] = [];
    let currentPath: string | undefined;
    let pathChunks: IndexedChunk[] = [];
    let selectedChunks: IndexedChunk[] = [];
    const flushPath = () => {
      if (currentPath === undefined) {
        return;
      }
      for (const chunk of changedPaths.has(currentPath) ? pathChunks : selectedChunks) {
        chunks.push(chunk);
      }
      pathChunks = [];
      selectedChunks = [];
    };
    for (const chunk of iterateSqliteQuerySync(db, indexedChunksQuery.orderBy("chunk.path"))) {
      if (currentPath !== undefined && chunk.path !== currentPath) {
        flushPath();
      }
      currentPath = chunk.path;
      const metadata: IndexedChunk = {
        id: chunk.id,
        path: chunk.path,
        source: chunk.source,
        originClass: chunk.originClass,
        sessionKind: chunk.sessionKind,
      };
      pathChunks.push(metadata);
      if (
        chunk.source === "memory" &&
        (hasSelectedSessionImport(chunk.text, params.agentId, params.sessionIds) ||
          scrubMemoryContent({ ...params, content: chunk.text }).content !== chunk.text)
      ) {
        changedPaths.add(chunk.path);
      }
      if (matchesChunk(metadata)) {
        selectedChunks.push(metadata);
      }
    }
    flushPath();
    const removedSessionPaths = new Set(
      chunks.filter((chunk) => chunk.source === "sessions").map((chunk) => chunk.path),
    );
    const indexOnlyPaths = new Set(changedPaths);
    for (const path of request.changedPaths) {
      indexOnlyPaths.delete(path);
    }
    const sourcePaths = new Set([
      ...params.removedPaths,
      ...removedSessionPaths,
      ...indexOnlyPaths,
    ]);
    const sources =
      sourcePaths.size > 0
        ? executeSqliteQuerySync(
            db,
            kysely
              .selectFrom("memory_index_sources")
              .select(["path", "source"])
              .where("path", "in", sqliteStringSet([...sourcePaths])),
          ).rows.filter(
            (source) =>
              params.removedPaths.has(source.path) ||
              (source.source === "memory" && indexOnlyPaths.has(source.path)) ||
              (source.source === "sessions" && removedSessionPaths.has(source.path)),
          )
        : [];
    const chunkIds = chunks.map((chunk) => chunk.id);
    const ftsRows = postgres
      ? tableHasColumn(db, "memory_index_chunks", "openclaw_search")
        ? chunkIds.length
        : 0
      : chunkIds.length > 0 && tableExists(db, "memory_index_chunks_fts")
        ? executeSqliteQuerySync(
            db,
            kysely
              .selectFrom("memory_index_chunks_fts")
              .select((eb) => eb.fn.countAll<number>().as("count"))
              .where(
                "rowid",
                "in",
                kysely
                  .selectFrom("memory_index_chunks")
                  .select("chunk_rowid")
                  .where("id", "in", sqliteStringSet(chunkIds)),
              ),
          ).rows[0]!.count
        : 0;
    const hasVectorTable = tableExists(db, "memory_index_chunks_vec");
    const vectorRows =
      postgres && hasVectorTable && chunkIds.length > 0
        ? executeSqliteQuerySync(
            db,
            kysely
              .selectFrom("memory_index_chunks_vec")
              .select((eb) => eb.fn.countAll<number>().as("count"))
              .where("id", "in", sqliteStringSet(chunkIds)),
          ).rows[0]!.count
        : 0;
    let embeddingCacheRows = 0;
    if (params.sessionIds.size > 0 && tableExists(db, "memory_embedding_cache")) {
      embeddingCacheRows = executeSqliteQuerySync(
        db,
        kysely
          .selectFrom("memory_embedding_cache")
          .select((eb) => eb.fn.countAll<number>().as("count")),
      ).rows[0]!.count;
    }
    return {
      chunks: chunks.map(({ id, path, source }) => ({ id, path, source })),
      sources,
      ftsRows,
      embeddingCacheRows,
      hasVectorTable,
      vectorRows,
      postgres,
    };
  }, options);
  if (!result.found) {
    return {
      chunks: [],
      sources: [],
      ftsRows: 0,
      vectorRows: 0,
      embeddingCacheRows: 0,
      hasVectorTable: false,
    };
  }
  const { postgres, ...plan } = result.value;
  if (postgres) {
    return plan;
  }
  let vectorRows = 0;
  let extensionPath: string | undefined;
  if (result.value.hasVectorTable && result.value.chunks.length > 0) {
    const probe = openNodeSqliteDatabase(":memory:", { allowExtension: true });
    let preparedExtensionPath: string;
    try {
      const loaded = await loadSqliteVecExtension({ db: probe });
      if (!loaded.ok || !loaded.extensionPath) {
        throw new Error(
          `memory forget cannot inspect vector index: ${loaded.error ?? "load failed"}`,
        );
      }
      preparedExtensionPath = loaded.extensionPath;
    } finally {
      probe.close();
    }
    extensionPath = preparedExtensionPath;
    const vectorResult = withFreshOpenClawAgentDatabaseReadOnly(
      ({ db: connection }) => {
        if (isPostgresSqlConnection(connection)) {
          throw new Error("memory forget vector extension requires a SQLite connection");
        }
        const db = connection;
        db.enableLoadExtension(true);
        db.loadExtension(preparedExtensionPath);
        const vectorKysely = getNodeSqliteKysely<ForgetDatabase>(db);
        return executeSqliteQuerySync(
          db,
          vectorKysely
            .selectFrom("memory_index_chunks_vec")
            .select((eb) => eb.fn.countAll<number>().as("count"))
            .where("id", "in", sqliteStringSet(result.value.chunks.map((chunk) => chunk.id))),
        ).rows[0]!.count;
      },
      options,
      { allowExtension: true },
    );
    vectorRows = vectorResult.found ? vectorResult.value : 0;
  }
  return { ...plan, vectorRows, extensionPath };
}
