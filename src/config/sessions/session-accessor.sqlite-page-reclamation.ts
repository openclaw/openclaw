import { publishSqliteWalCheckpointObservation } from "../../infra/sqlite-wal-checkpoint.js";
import type { SqliteWalReclamationResult } from "../../infra/sqlite-wal.js";
import {
  assertExistingDatabaseIdentity,
  readDatabasePathIdentity,
  readDatabasePathIdentitySync,
} from "../../infra/sqlite-worker-identity.js";
import type { SqliteWorkerStore } from "../../infra/sqlite-worker-store.js";
import type { OpenClawAgentDatabaseOptions } from "../../state/openclaw-agent-db.js";
import type {
  AgentDatabaseExecutionFileIdentity,
  AgentDatabaseOperations,
} from "../../state/openclaw-agent-execution-contract.js";
import { toAgentExecutionConstraints } from "../../state/openclaw-agent-execution-scope.js";
import {
  captureOpenClawAgentDatabaseExecutionAsync,
  supportsOpenClawAgentDatabaseExecution,
} from "../../state/openclaw-agent-execution.js";
import { runExclusiveSqliteTranscriptArchiveWorker } from "./session-accessor.sqlite-archive.js";
import type { ReclamationDatabaseOptions } from "./session-accessor.sqlite-lifecycle-types.js";
import { resolveSessionReclamationDatabaseOptions } from "./session-accessor.sqlite-reclamation.js";
import {
  runExclusiveSqliteSessionWrite,
  withSqliteSessionDatabase,
} from "./session-accessor.sqlite-scope.js";
import { withSqliteMutationWorkerLifetime } from "./session-accessor.sqlite-worker-request.js";
import { captureSessionActorStorageOwner } from "./session-actor-storage-binding.js";
import {
  ARCHIVE_RETENTION_BATCH_SIZE,
  type SessionArchivePruningSnapshot,
  type SessionArchivePruningOperations,
  type SessionArchivePruningSource,
} from "./session-history-archive-pruning.types.js";
import {
  sessionStoreLane,
  prepareSessionStoreCandidatesInWorker,
} from "./session-transcript-worker-resources.js";
import { withSessionHistoryWorkerDatabase } from "./session-transcript-worker-runtime.js";
import { createSessionWorkerExecutionSource } from "./session-worker-execution-source.js";

export type SqliteSessionPageReclaimer = (maxPages?: number) => Promise<SqliteWalReclamationResult>;

function buildReadCustody(
  sourcePath: string,
  physical: Awaited<ReturnType<typeof readDatabasePathIdentity>>,
) {
  return sourcePath === physical.canonicalPath
    ? undefined
    : [
        {
          sourcePath,
          candidates: [
            { path: sourcePath, physicalPath: physical.canonicalPath, identity: physical },
          ],
        },
      ];
}

export async function readSqliteSessionArchivePruning(
  input: OpenClawAgentDatabaseOptions,
): Promise<SessionArchivePruningSnapshot | null> {
  if (
    captureSessionActorStorageOwner(
      { ...input, storePath: input.path },
      { assertCurrent() {}, authorize() {} },
    )
  ) {
    return null;
  }
  const options = resolveSessionReclamationDatabaseOptions(input);
  if (!supportsOpenClawAgentDatabaseExecution(options)) {
    const { readSessionArchivePruningInDatabase } =
      await import("./session-history-archive-pruning.worker.js");
    return withSqliteSessionDatabase(options, (database) =>
      readSessionArchivePruningInDatabase(database),
    );
  }
  return withSqliteMutationWorkerLifetime(options, async (lifetime) => {
    const physical = await readDatabasePathIdentity(options.path);
    lifetime.assertCurrent();
    if (!physical.key.startsWith("file:")) {
      return null;
    }
    const databaseOptions = { ...options, path: physical.canonicalPath };
    const expectedIdentity: AgentDatabaseExecutionFileIdentity = {
      kind: "file",
      physicalIdentity: physical.key.slice("file:".length),
      nativeLocation: physical.canonicalPath,
    };
    return withSessionHistoryWorkerDatabase(
      {
        ...databaseOptions,
        requestedPaths: [options.path],
        readCustody: buildReadCustody(options.path, physical),
      },
      async (reader) => {
        const result = await reader.readArchivePruning({
          env: databaseOptions.env,
          expectedIdentity,
        });
        reader.assertCurrent();
        lifetime.assertCurrent();
        return result;
      },
    );
  });
}

export async function withSqliteSessionPageReclamation<T>(
  input: OpenClawAgentDatabaseOptions,
  run: (
    reclaim: SqliteSessionPageReclaimer,
    assertCurrent: () => void,
    databaseOptions: ReclamationDatabaseOptions,
    archives: SessionArchivePruningOperations,
  ) => Promise<T>,
  assertCallerCurrent?: () => void,
  capturedSource?: SessionArchivePruningSource,
  callerSignal?: AbortSignal,
): Promise<T> {
  if (
    captureSessionActorStorageOwner(
      { ...input, storePath: input.path },
      { assertCurrent() {}, authorize() {} },
    )
  ) {
    throw new Error("Incognito sessions have no disk pages or archives to reclaim");
  }
  const options = resolveSessionReclamationDatabaseOptions(input);
  const nativeOwner = !supportsOpenClawAgentDatabaseExecution(options);
  const nativePhysical = nativeOwner
    ? (capturedSource?.readIdentity ?? readDatabasePathIdentitySync(options.path))
    : undefined;
  if (nativePhysical && !nativePhysical.key.startsWith("file:")) {
    throw new Error("SQLite archive pruning requires its existing database");
  }
  const runWithLifetime: Parameters<typeof withSqliteMutationWorkerLifetime<T>>[1] = async (
    lifetime,
  ) => {
    const { signal } = lifetime;
    const assertCurrent = () => {
      lifetime.assertCurrent();
      assertCallerCurrent?.();
    };
    const withArchiveWriter = <Value>(
      databaseOptions: ReclamationDatabaseOptions,
      assertWriterCurrent: () => void,
      operation: () => Promise<Value>,
    ): Promise<Value> => {
      const write = () =>
        runExclusiveSqliteSessionWrite(
          databaseOptions,
          async () => {
            assertWriterCurrent();
            return operation();
          },
          "session.history.archive-prune",
          undefined,
          "foreground",
          signal,
        );
      return runExclusiveSqliteTranscriptArchiveWorker(write, signal);
    };
    if (nativePhysical) {
      const {
        readSessionArchivePruningInDatabase,
        deletePublishedSessionArchiveInDatabase,
        removeLegacySessionArchiveInDatabase,
        pruneSessionArchivesByRetentionInDatabase,
      } = await import("./session-history-archive-pruning.worker.js");
      const databaseOptions = { ...options, path: nativePhysical.canonicalPath };
      const assertNativeCurrent = () => {
        assertCurrent();
        assertExistingDatabaseIdentity(options.path, nativePhysical.key);
        assertExistingDatabaseIdentity(databaseOptions.path, nativePhysical.key);
      };
      assertNativeCurrent();
      const withNativeDb = <Value>(
        fn: (database: Parameters<Parameters<typeof withSqliteSessionDatabase>[1]>[0]) => Value,
      ) => withSqliteSessionDatabase(databaseOptions, fn, assertNativeCurrent);
      return run(
        (maxPages) =>
          runExclusiveSqliteSessionWrite(
            databaseOptions,
            async () =>
              withNativeDb((database) => {
                assertNativeCurrent();
                return database.walMaintenance.reclaimFreePages({
                  maxPages,
                  beforeMutation: assertNativeCurrent,
                  onCommit: assertNativeCurrent,
                });
              }),
            "session.history.free-pages",
            undefined,
            "foreground",
            signal,
          ),
        assertNativeCurrent,
        databaseOptions,
        {
          revalidateSource: async () => assertNativeCurrent(),
          withWriter: (operation) =>
            withArchiveWriter(databaseOptions, assertNativeCurrent, operation),
          read: async () =>
            withNativeDb((database) => {
              assertNativeCurrent();
              return readSessionArchivePruningInDatabase(database).archives[0] ?? null;
            }),
          readRetentionCandidates: async ({ offset, createdBefore }) =>
            withNativeDb(
              (database) =>
                readSessionArchivePruningInDatabase(
                  database,
                  ARCHIVE_RETENTION_BATCH_SIZE,
                  offset,
                  createdBefore,
                ).archives,
            ),
          pruneRetention: async (retention) =>
            withNativeDb((database) =>
              pruneSessionArchivesByRetentionInDatabase(
                database,
                databaseOptions,
                retention,
                assertNativeCurrent,
              ),
            ),
          removeLegacy: async (filePath) =>
            withNativeDb((database) =>
              removeLegacySessionArchiveInDatabase(
                database,
                databaseOptions,
                filePath,
                assertNativeCurrent,
              ),
            ),
          deletePublished: async (row) =>
            withNativeDb((database) => {
              deletePublishedSessionArchiveInDatabase(
                database,
                databaseOptions,
                row,
                assertNativeCurrent,
              );
            }),
        },
      );
    }
    const execution = await captureOpenClawAgentDatabaseExecutionAsync(
      options,
      capturedSource ? toAgentExecutionConstraints(capturedSource.readIdentity) : {},
    );
    try {
      const physical = capturedSource?.readIdentity ?? execution.capturedIdentity;
      if (!physical.key.startsWith("file:")) {
        throw new Error("SQLite archive pruning requires its existing file owner");
      }
      const databaseOptions = { ...options, path: physical.canonicalPath };
      const expectedIdentity: AgentDatabaseExecutionFileIdentity = {
        kind: "file",
        physicalIdentity: physical.key.slice("file:".length),
        birthtime: physical.birthtime,
        nativeLocation: physical.canonicalPath,
      };
      const readCustody = capturedSource?.readCustody ?? buildReadCustody(options.path, physical);
      const assertPruningCurrent = () => {
        assertCurrent();
        execution.assertCurrent();
      };
      const source = createSessionWorkerExecutionSource(
        assertPruningCurrent,
        "SQLite archive pruning authority expired",
        readCustody,
      );
      const write = async <Value>(
        operation: (
          worker: Pick<SqliteWorkerStore<AgentDatabaseOperations>, "execute">,
        ) => Promise<Value>,
        label: "session.history.free-pages" | "session.history.archive-prune",
      ): Promise<Value> => {
        const result = await runExclusiveSqliteSessionWrite(
          databaseOptions,
          async () => {
            assertPruningCurrent();
            return execution.runExisting(
              source,
              async (worker) => ({ value: await operation(worker) }),
              { retireNativeOnFailure: true },
            );
          },
          label,
          undefined,
          "worker",
          signal,
        );
        assertPruningCurrent();
        if (!result) {
          throw new Error("SQLite archive pruning lost its prepared database");
        }
        return result.value;
      };
      const pruneInWorker = <
        Type extends
          | "session.archivePruning.pruneRetention"
          | "session.archivePruning.removeLegacy"
          | "session.archivePruning.deletePublished",
      >(
        type: Type,
        payload: AgentDatabaseOperations[Type]["input"],
      ) =>
        write(
          (worker) =>
            worker.execute({ type, input: payload } as Parameters<typeof worker.execute>[0]), // SAFETY: payload type coupled to generic Type
          "session.history.archive-prune",
        ) as Promise<AgentDatabaseOperations[Type]["output"]>; // SAFETY: worker execute return matches operation Type output
      assertPruningCurrent();
      return await withSessionHistoryWorkerDatabase(
        { ...databaseOptions, requestedPaths: [options.path], readCustody },
        async (reader) => {
          const readArchives = async (extra?: {
            limit?: number;
            offset?: number;
            createdBefore?: number;
          }) => {
            assertPruningCurrent();
            const result = await reader.readArchivePruning(
              {
                env: databaseOptions.env,
                expectedIdentity,
                ...extra,
              },
              signal,
            );
            assertPruningCurrent();
            return result.archives;
          };
          assertPruningCurrent();
          return run(
            async (maxPages) => {
              const result = await write(
                (worker) =>
                  worker.execute({
                    type: "session.archivePruning.reclaimPages",
                    input: { maxPages },
                  }),
                "session.history.free-pages",
              );
              if (result.checkpoint) {
                result.checkpoint = publishSqliteWalCheckpointObservation(
                  databaseOptions.path,
                  result.checkpoint,
                );
              }
              return result;
            },
            assertPruningCurrent,
            databaseOptions,
            {
              async revalidateSource() {
                await prepareSessionStoreCandidatesInWorker(
                  {
                    validate: {
                      readCustody,
                      candidates: [],
                      sources: [{ path: databaseOptions.path, identity: physical }],
                    },
                  },
                  undefined,
                  signal,
                );
                assertPruningCurrent();
              },
              withWriter: (operation) =>
                withArchiveWriter(databaseOptions, assertPruningCurrent, operation),
              read: async () => (await readArchives())[0] ?? null,
              readRetentionCandidates: ({ offset, createdBefore }) =>
                readArchives({ limit: ARCHIVE_RETENTION_BATCH_SIZE, offset, createdBefore }),
              pruneRetention: (retention) =>
                pruneInWorker("session.archivePruning.pruneRetention", retention),
              removeLegacy: (filePath) =>
                pruneInWorker("session.archivePruning.removeLegacy", { filePath }),
              deletePublished: (row) =>
                pruneInWorker("session.archivePruning.deletePublished", row),
            },
          );
        },
        sessionStoreLane,
      );
    } finally {
      await execution.release();
    }
  };
  return withSqliteMutationWorkerLifetime(options, runWithLifetime, callerSignal);
}
