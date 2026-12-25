import type { DatabaseSync } from "node:sqlite";
import { createSubsystemLogger } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import { resolveRuntimeWorkerUrl } from "openclaw/plugin-sdk/process-runtime";
import {
  openSqliteWorkerStore,
  openNodeSqliteDatabase,
  openOpenClawAgentSqliteWorkerStoreV2,
  runSqliteWorkerStoreWrite,
  type OpenClawAgentSqliteWorkerStore,
  type SqliteWorkerStore,
  runQueuedStoreWrite,
  readOpenClawAgentDatabaseIdentity,
  readSqliteDatabaseScopedWriteTokenForPath,
  type StoreWriterQueue,
} from "openclaw/plugin-sdk/sqlite-runtime";
import { memoryCpuProcessEntrypoints } from "./manager-cpu-entrypoints.js";
import {
  runMemoryDatabaseAdmission,
  runMemoryIndexRead,
  runMemoryVectorLoad,
} from "./manager-cpu-worker-runtime.js";
import type {
  MemoryDatabaseAdmission,
  MemoryDatabaseOpenOptions,
} from "./manager-database-admission.js";
import { closeMemoryDatabase, openMemoryDatabaseReadOnlyAtPath } from "./manager-db.js";
import { withMemoryIndexGeneration } from "./manager-index-generation-lease.js";
import type { MemoryIndexReadCommand, MemoryIndexReadOperations } from "./manager-index-read.js";
import type {
  MemoryEmbeddingCacheMutation,
  MemoryPublicationOperations,
  MemoryPublicationResult,
  MemoryPublicationSchema,
  MemoryPublicationState,
} from "./manager-publication-task.js";
import { MEMORY_INDEX_WRITE_SCOPE } from "./manager-publication-task.js";
import { memoryEmbeddingCacheFitsInline } from "./manager-publication-transfer.js";
import {
  initializePublishedMemory,
  publishMemoryEmbeddingCache,
  publishMemorySource,
  runMemoryPublication,
  withPublishedMemoryExecution,
} from "./manager-publication.js";
import type { MemoryDatabaseFacts } from "./manager-retrieval-read.js";
import {
  assertMemoryShadowIdentity,
  readMemoryShadowIdentity,
  type MemoryShadowConnection,
} from "./manager-shadow-task.js";
import type { MemorySourceIndexReplacement } from "./manager-source-index-kernel.js";
import type { loadMemorySourceFileState } from "./manager-source-state.js";

type PublicationScope = Pick<SqliteWorkerStore<MemoryPublicationOperations>, "execute">;
type CachePruneInput = MemoryPublicationOperations["cache.prune"]["input"];
type CacheRetireInput = MemoryPublicationOperations["cache.retire"]["input"];
const log = createSubsystemLogger("memory");
type PublicationWorker = {
  store: Pick<
    OpenClawAgentSqliteWorkerStore<MemoryPublicationOperations>,
    "execute" | "run" | "close"
  >;
};

export class MemoryIndexDatabase {
  postgresStageId?: string;
  private readonly privateQueues = new Map<string, StoreWriterQueue>();
  private nativeWriterActive = false;
  private publicationWorker?: Promise<PublicationWorker>;
  private terminalSignal?: AbortSignal;
  private terminalSignalCleanup?: () => void;
  private readonly closeListeners = new Set<() => void>();
  private schemaAdmission?: Promise<void>;
  private factsToken?: string;
  private shadow?: {
    path: string;
    identity: MemoryShadowConnection["fileIdentity"];
    pragmas: MemoryShadowConnection["pragmas"];
  };
  private shadowClose?: Promise<void>;
  shadowReleased = false;

  static async openPublished(params: MemoryDatabaseOpenOptions): Promise<MemoryIndexDatabase> {
    let initialized: Awaited<ReturnType<typeof initializePublishedMemory>> | undefined;
    if (!params.readOnly) {
      initialized = await initializePublishedMemory(
        params.writeOptions,
        params.maintenanceSource ? undefined : params.schema,
        () => {
          const source = params.maintenanceSource;
          if (source && !source.isOpen) {
            throw new Error("Memory maintenance source connection changed");
          }
        },
      );
    }
    let database: MemoryIndexDatabase | undefined;
    try {
      const admitted = initialized?.admitted;
      const admission = params.readOnly
        ? await runMemoryDatabaseAdmission({
            databasePath: params.writeOptions.path,
            agentId: params.agentId,
          })
        : (params.maintenanceSource?.admission ?? admitted?.value.admission);
      if (!admission) {
        throw new Error("Memory worker did not publish database admission");
      }
      database = new MemoryIndexDatabase(
        undefined,
        undefined,
        params.readOnly,
        params.writeOptions,
        admission.hasIndex,
        admission,
      );
      if (initialized) {
        database.bindTerminalSignal(initialized.worker.terminalSignal);
        database.publicationWorker = Promise.resolve({
          store: initialized.worker,
        });
      }
      database.fts.enabled = params.schema.ftsEnabled;
      if (params.maintenanceSource) {
        database.installFacts(params.maintenanceSource.facts, params.maintenanceSource.factsToken);
      }
      if (
        params.maintenanceSource &&
        (!database.fts.enabled || params.maintenanceSource.fts.available)
      ) {
        Object.assign(database.fts, params.maintenanceSource.fts);
      } else if (params.readOnly) {
        database.fts.available =
          database.hasIndex && database.fts.enabled && admission.ftsAvailable;
        if (admission.facts) {
          database.installFacts(admission.facts);
        }
      } else if (admitted) {
        if (admitted.facts) {
          database.installFacts(admitted.facts, admitted.writeToken);
        }
        database.fts.available = admitted.value.ftsAvailable;
        database.fts.loadError = admitted.value.ftsError;
        if (params.schema.ftsEnabled && admitted.value.ftsError) {
          log.warn(`fts unavailable: ${admitted.value.ftsError}`);
        }
      }
      return database;
    } catch (error) {
      try {
        await initialized?.worker.close();
      } finally {
        database?.release();
      }
      throw error;
    }
  }

  static async openShadow(filename: string, allowExtension: boolean): Promise<MemoryIndexDatabase> {
    const store = await openSqliteWorkerStore<MemoryPublicationOperations>({
      moduleUrl: resolveRuntimeWorkerUrl(memoryCpuProcessEntrypoints.publication),
      databasePath: filename,
      input: { allowExtension },
    });
    let db: DatabaseSync | undefined;
    try {
      const connection = await store.execute({ type: "connection.inspect", input: undefined });
      assertMemoryShadowIdentity(filename, connection.fileIdentity);
      db = openNodeSqliteDatabase(filename, { readOnly: true, allowExtension });
      const database = new MemoryIndexDatabase(db);
      database.shadow = {
        path: filename,
        identity: connection.fileIdentity,
        pragmas: connection.pragmas,
      };
      database.publicationWorker = Promise.resolve(database.bindShadowWorker(store));
      return database;
    } catch (error) {
      try {
        await store.close();
      } finally {
        db?.close();
      }
      throw error;
    }
  }

  readonly vector: {
    enabled: boolean;
    available: boolean | null;
    semanticAvailable?: boolean;
    extensionPath?: string;
    loadError?: string;
    dims?: number;
  } = { enabled: false, available: null };
  readonly fts: {
    enabled: boolean;
    available: boolean;
    loadError?: string;
  } = { enabled: false, available: false };
  vectorReady: Promise<boolean> | null = null;
  ensuredVectorDimensions: number | undefined;
  facts: MemoryDatabaseFacts = {
    meta: null,
    serialized: null,
    revision: 0,
    hasIndexedChunks: false,
    hasSemanticChunks: false,
    invalidatedSources: [],
    hasVectorTable: false,
    vectorState: { state: "empty" },
    embeddingRefusal: null,
  };
  searchSchema: MemoryPublicationSchema = { fts: null, paths: null, vector: null };
  vectorDegradedWriteWarningShown = false;
  closed = false;

  private nativeDb?: DatabaseSync;
  private nativeRelease?: () => void;

  constructor(
    db?: DatabaseSync,
    release?: () => void,
    readonly readOnly = false,
    readonly writeOptions?: Parameters<typeof openOpenClawAgentSqliteWorkerStoreV2>[0],
    readonly hasIndex = true,
    readonly admission?: MemoryDatabaseAdmission,
  ) {
    this.nativeDb = db;
    this.nativeRelease = release ?? (db ? () => closeMemoryDatabase(db) : undefined);
  }

  get isOpen(): boolean {
    return !this.closed && !this.terminalSignal?.aborted && this.nativeDb?.isOpen !== false;
  }

  get supportsReindexSuspension(): boolean {
    return this.admission?.engine !== "postgres";
  }

  get db(): DatabaseSync {
    if (!this.isOpen) {
      throw new Error("Memory database owner is closed");
    }
    if (!this.nativeDb) {
      const target = this.writeOptions;
      if (!target?.agentId || !target.path) {
        throw new Error("Memory compatibility reader requires its captured target");
      }
      const connection = openMemoryDatabaseReadOnlyAtPath(target.path, false, target.agentId);
      this.nativeDb = connection.db;
      this.nativeRelease = connection.release;
    }
    return this.nativeDb;
  }

  onClose(listener: () => void): () => void {
    if (!this.isOpen) {
      listener();
      return () => {};
    }
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  private bindTerminalSignal(signal: AbortSignal): void {
    this.terminalSignalCleanup?.();
    this.terminalSignalCleanup = undefined;
    if (this.closed || this.terminalSignal?.aborted) {
      return;
    }
    this.terminalSignal = signal;
    if (signal.aborted) {
      this.notifyClosed();
      return;
    }
    const onAbort = () => {
      this.terminalSignalCleanup = undefined;
      this.notifyClosed();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    this.terminalSignalCleanup = () => signal.removeEventListener("abort", onAbort);
  }

  private notifyClosed(): void {
    if (this.closeListeners.size === 0) {
      return;
    }
    const listeners = Array.from(this.closeListeners);
    this.closeListeners.clear();
    for (const listener of listeners) {
      listener();
    }
  }

  release(): void {
    this.nativeRelease?.();
    this.closed = true;
    this.terminalSignalCleanup?.();
    this.terminalSignalCleanup = undefined;
    this.notifyClosed();
  }

  private writeToken(): string | undefined {
    const filename = this.shadow?.path ?? this.writeOptions?.path;
    return filename
      ? readSqliteDatabaseScopedWriteTokenForPath(filename, MEMORY_INDEX_WRITE_SCOPE)
      : undefined;
  }

  private installFacts(facts: MemoryDatabaseFacts, token?: string): void {
    this.facts = facts;
    this.factsToken = token;
  }

  async refreshFacts(): Promise<void> {
    if (!this.hasIndex || this.readOnly) {
      return;
    }
    const token = this.writeToken();
    if (token !== undefined && token === this.factsToken) {
      return;
    }
    this.installFacts(
      await this.read({ type: "index.facts", input: undefined }, () => {
        if (!this.isOpen) {
          throw new Error("Memory database owner closed before reading index facts");
        }
      }),
      token,
    );
  }

  async writeMetadata(meta: NonNullable<MemoryDatabaseFacts["meta"]>): Promise<void> {
    if (this.facts.serialized === JSON.stringify(meta)) {
      return;
    }
    await this.settlePublication(() =>
      this.executePublication({ type: "index.writeMetadata", input: meta }, () => {
        if (!this.isOpen) {
          throw new Error("Memory database owner closed before writing index metadata");
        }
      }),
    );
  }

  get isShadow(): boolean {
    return this.shadow !== undefined || this.postgresStageId !== undefined;
  }

  assertShadowPath(): void {
    if (this.shadow) {
      assertMemoryShadowIdentity(this.shadow.path, this.shadow.identity);
    }
  }

  withPrivateAccess<T>(
    operation: () => T | Promise<T>,
    options: { nativeWriter?: boolean; reentrant?: boolean } = {},
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error("Memory reindex database owner is closed"));
    }
    return runQueuedStoreWrite({
      queues: this.privateQueues,
      storePath: this.shadow?.path ?? "memory-index",
      label: "private memory index access",
      reentrant: options.reentrant === true && !this.nativeWriterActive,
      fn: async () => {
        if (!this.isOpen) {
          throw new Error("Memory reindex database owner is closed");
        }
        this.assertShadowPath();
        if (options.nativeWriter) {
          this.nativeWriterActive = true;
        }
        try {
          return await operation();
        } finally {
          if (options.nativeWriter) {
            this.nativeWriterActive = false;
          }
        }
      },
    });
  }

  private async drainPrivateAccess(): Promise<void> {
    while (this.privateQueues.size > 0) {
      await Promise.allSettled(
        Array.from(this.privateQueues.values()).flatMap((queue) =>
          queue.drainPromise ? [queue.drainPromise] : [],
        ),
      );
    }
  }

  private publicationState(): MemoryPublicationState {
    return {
      vector: { enabled: this.vector.enabled, available: this.vector.available },
      fts: { enabled: this.fts.enabled, available: this.fts.available },
      hasVectorTable: this.facts.hasVectorTable,
      ...(this.vector.available && this.vector.extensionPath
        ? { extensionPath: this.vector.extensionPath }
        : {}),
    };
  }

  private assertPublishedFileCurrent(): void {
    if (!this.isOpen || !this.writeOptions?.path) {
      throw new Error("Memory publication owner closed or changed");
    }
    const source =
      this.admission?.identity ??
      (this.nativeDb ? readOpenClawAgentDatabaseIdentity({ db: this.nativeDb }) : undefined);
    const current = readMemoryShadowIdentity(this.writeOptions.path);
    if (source?.identity !== `${current.device}:${current.inode}`) {
      throw new Error("Memory publication source file changed");
    }
  }

  private getPublicationWorker(): Promise<PublicationWorker> {
    this.publicationWorker ??= (async () => {
      const filename = this.shadow?.path ?? this.writeOptions?.path;
      if (!filename || this.readOnly || this.closed) {
        throw new Error("Memory publication requires its live file owner");
      }
      if (this.writeOptions) {
        this.assertPublishedFileCurrent();
        const store = await openOpenClawAgentSqliteWorkerStoreV2<MemoryPublicationOperations>(
          this.writeOptions,
          {
            version: 2,
            assertCurrent: () => {
              if (!this.isOpen) {
                throw new Error("Memory publication owner closed");
              }
            },
          },
          {
            moduleUrl: resolveRuntimeWorkerUrl(memoryCpuProcessEntrypoints.publication),
            input: { kind: "agent", stageId: this.postgresStageId },
          },
        );
        this.bindTerminalSignal(store.terminalSignal);
        return { store };
      }
      const pragmas = this.shadow!.pragmas;
      const worker = {
        moduleUrl: resolveRuntimeWorkerUrl(memoryCpuProcessEntrypoints.publication),
        input: {
          fileIdentity: this.shadow?.identity ?? readMemoryShadowIdentity(filename),
          pragmas,
        },
      };
      const store = await openSqliteWorkerStore<MemoryPublicationOperations>({
        ...worker,
        databasePath: filename,
        existingOnly: true,
        admission: {
          identity: `file:${this.shadow!.identity.device}:${this.shadow!.identity.inode}`,
          assertCurrent: () => {
            if (!this.isOpen) {
              throw new Error("Memory shadow owner closed before Worker open");
            }
            this.assertShadowPath();
          },
        },
      });
      if (!store) {
        throw new Error("Memory shadow disappeared before publication Worker open");
      }
      return this.bindShadowWorker(store);
    })().catch((error: unknown) => {
      this.publicationWorker = undefined;
      throw error;
    });
    return this.publicationWorker;
  }

  private bindShadowWorker(
    store: SqliteWorkerStore<MemoryPublicationOperations>,
  ): PublicationWorker {
    const run = <T>(
      operation: (scope: PublicationScope) => Promise<T>,
      assertCurrent: () => void,
    ) =>
      runSqliteWorkerStoreWrite(
        store,
        operation,
        () => {
          if (!this.isOpen) {
            throw new Error("Memory shadow owner closed");
          }
          this.assertShadowPath();
          assertCurrent();
        },
        [this.shadow!.path],
      );
    return {
      store: {
        run,
        execute: (command, assertCurrent, options) =>
          run((scope) => scope.execute(command, options), assertCurrent),
        close: () => store.close(),
      },
    };
  }

  private withPublicationWorker<T>(
    operation: (store: PublicationWorker["store"]) => Promise<T>,
    assertCurrent: () => void,
  ): Promise<T> {
    const run = async () => {
      assertCurrent();
      try {
        const worker = await this.getPublicationWorker();
        return await operation(worker.store);
      } catch (error) {
        const [cleanup] = await Promise.allSettled([this.retirePublicationWorker()]);
        if (cleanup.status === "rejected") {
          throw new AggregateError(
            [error, cleanup.reason],
            `${String(error)}; Memory publication cleanup failed: ${String(cleanup.reason)}`,
            { cause: error },
          );
        }
        throw error;
      }
    };
    return this.withPrivateAccess(run, { nativeWriter: true, reentrant: true });
  }

  private runPublication<T>(
    operation: (scope: PublicationScope) => Promise<T>,
    assertCurrent: () => void,
  ): Promise<T> {
    return this.withPublicationWorker(
      (store) => store.run(operation, assertCurrent),
      assertCurrent,
    );
  }

  executePublication<Key extends keyof MemoryPublicationOperations>(
    command: { type: Key; input: MemoryPublicationOperations[Key]["input"] },
    assertCurrent: () => void,
    options?: { signal?: AbortSignal },
  ): Promise<MemoryPublicationOperations[Key]["output"]> {
    return this.withPublicationWorker(
      (store) =>
        options
          ? store.execute(command, assertCurrent, options)
          : store.execute(command, assertCurrent),
      assertCurrent,
    );
  }

  async settlePublication<T>(
    run: () => Promise<MemoryPublicationResult<T>>,
    prepare: () => Promise<boolean> = async () => true,
  ): Promise<T | undefined> {
    const result = await runMemoryPublication({ run, prepare });
    if (result?.facts) {
      this.installFacts(result.facts, result.writeToken);
      this.searchSchema = result.searchSchema ?? this.searchSchema;
    }
    return result?.value;
  }

  async read<Command extends MemoryIndexReadCommand>(
    command: Command,
    assertCurrent: () => void,
  ): Promise<MemoryIndexReadOperations[Command["type"]]["output"]> {
    if (this.isShadow || (!this.readOnly && this.admission?.engine === "postgres")) {
      return this.executePublication(command, assertCurrent);
    }
    const target = this.writeOptions;
    if (!target?.agentId || !target.path) {
      throw new Error("Memory index reads require their captured database target");
    }
    assertCurrent();
    return runMemoryIndexRead({ agentId: target.agentId, databasePath: target.path }, command);
  }

  admitSchema(input: MemoryPublicationOperations["schema.admit"]["input"]): Promise<void> {
    this.schemaAdmission ??= this.settlePublication(() =>
      this.executePublication({ type: "schema.admit", input }, () => {
        if (!this.isOpen) {
          throw new Error("Memory database owner closed before schema admission");
        }
      }),
    ).then((result) => {
      if (!result) {
        throw new Error("Memory schema admission did not complete");
      }
      this.fts.enabled = input.ftsEnabled;
      this.fts.available = result.ftsAvailable;
      this.fts.loadError = result.ftsError;
      if (input.ftsEnabled && result.ftsError) {
        log.warn(`fts unavailable: ${result.ftsError}`);
      }
    });
    return this.schemaAdmission;
  }

  async readSourceState(query: Omit<Parameters<typeof loadMemorySourceFileState>[0], "db">) {
    const assertCurrent = () => {
      if (!this.isOpen) {
        throw new Error("Memory source owner closed during source preparation");
      }
      this.assertShadowPath();
    };
    if (!this.hasIndex) {
      return [];
    }
    return this.read({ type: "source.state", input: query }, assertCurrent);
  }

  async pruneEmbeddingCache(input: CachePruneInput, assertCurrent: () => void): Promise<boolean> {
    assertCurrent();
    const pruned = await this.settlePublication(() =>
      this.executePublication({ type: "cache.prune", input }, assertCurrent),
    );
    return pruned ?? false;
  }

  async retireEmbeddingCache(input: CacheRetireInput, assertCurrent: () => void) {
    assertCurrent();
    const next = await this.settlePublication(() =>
      this.executePublication({ type: "cache.retire", input }, assertCurrent),
    );
    return next ?? null;
  }

  async mutateEmbeddingCache(
    mutation: MemoryEmbeddingCacheMutation,
    assertCurrent: () => void,
    prepare: () => boolean,
  ): Promise<boolean | undefined> {
    const publish = (scope: PublicationScope) =>
      publishMemoryEmbeddingCache({
        scope,
        mutation,
        prepare,
        publish: (run, preparePublication) => this.settlePublication(run, preparePublication),
      });
    return mutation.kind === "clear" ||
      memoryEmbeddingCacheFitsInline(mutation.header, mutation.entries)
      ? publish({ execute: (command) => this.executePublication(command, assertCurrent) })
      : this.runPublication(publish, assertCurrent);
  }

  async replaceSource(
    replacement: MemorySourceIndexReplacement | MemorySourceIndexReplacement[],
    assertCurrent: () => void,
    prepare: () => Promise<boolean>,
  ) {
    return this.withSourceMutation(() =>
      publishMemorySource({
        replacement,
        state: () => this.publicationState(),
        execute: (command) => this.executePublication(command, assertCurrent),
        run: (operation) => this.runPublication(operation, assertCurrent),
        publish: (run, preparePublication) => this.settlePublication(run, preparePublication),
        prepare,
        assertPublished: this.isShadow ? assertCurrent : undefined,
      }),
    );
  }

  async deleteSource(
    input: Omit<MemoryPublicationOperations["source.delete"]["input"], "state">,
    assertCurrent: () => void,
  ) {
    return this.withSourceMutation(() =>
      this.settlePublication(() =>
        this.executePublication(
          { type: "source.delete", input: { ...input, state: this.publicationState() } },
          assertCurrent,
        ),
      ),
    );
  }

  restoreFileProvenance(
    input: MemoryPublicationOperations["source.restoreFileProvenance"]["input"],
    assertCurrent: () => void,
  ) {
    return this.withSourceMutation(() =>
      this.settlePublication(() =>
        this.executePublication({ type: "source.restoreFileProvenance", input }, assertCurrent),
      ),
    );
  }

  refreshSourceState(
    input: MemoryPublicationOperations["source.refresh"]["input"],
    assertCurrent: () => void,
  ) {
    return this.withSourceMutation(() =>
      this.settlePublication(() =>
        this.executePublication({ type: "source.refresh", input }, assertCurrent),
      ),
    );
  }

  async prepareVector(extensionPath: string | undefined, assertCurrent: () => void) {
    return this.readOnly
      ? runMemoryVectorLoad(this.writeOptions, extensionPath)
      : this.settlePublication(() =>
          this.executePublication(
            {
              type: "vector.prepare",
              input: { state: { ...this.publicationState(), extensionPath } },
            },
            assertCurrent,
          ),
        );
  }

  async updateIndexStructure<Key extends "vector.ensure" | "index.upgradeProviderKey">(
    command: { type: Key; input: MemoryPublicationOperations[Key]["input"] },
    assertCurrent: () => void,
  ) {
    return this.settlePublication<boolean | void>(() =>
      this.executePublication(command, assertCurrent),
    );
  }

  private withSourceMutation<T>(run: () => Promise<T>): Promise<T> {
    return this.writeOptions?.path
      ? withMemoryIndexGeneration(this.writeOptions.path, "mutation", run)
      : run();
  }

  async publishShadow(
    input: Omit<MemoryPublicationOperations["database.publish"]["input"], "state"> & {
      extensionPath?: string;
    },
    assertCurrent: () => void,
    options?: { signal?: AbortSignal },
  ) {
    await this.settlePublication(() =>
      this.executePublication(
        {
          type: "database.publish",
          input: {
            ...input,
            state: {
              ...this.publicationState(),
              extensionPath: input.sourceSchema.vector ? input.extensionPath : undefined,
            },
          },
        },
        assertCurrent,
        options,
      ),
    );
  }

  private async retirePublicationWorker(): Promise<void> {
    const worker = await this.publicationWorker;
    await worker?.store.close();
    this.publicationWorker = undefined;
  }

  closePublicationWorker(): Promise<void> {
    return runQueuedStoreWrite({
      queues: this.privateQueues,
      storePath: this.shadow?.path ?? "memory-index",
      label: "memory publication worker retirement",
      fn: () => this.retirePublicationWorker(),
    });
  }

  async withPublicationGeneration(run: () => Promise<void>): Promise<void> {
    if (!this.isOpen) {
      throw new Error("Memory publication requires its live file owner");
    }
    await withPublishedMemoryExecution(
      this.readOnly ? undefined : this.writeOptions,
      this.admission?.identity ??
        (this.nativeDb ? readOpenClawAgentDatabaseIdentity({ db: this.nativeDb }) : undefined),
      run,
    );
  }

  closeShadow(): Promise<void> {
    this.closed = true;
    this.shadowClose ??= (async () => {
      await this.drainPrivateAccess();
      await this.closePublicationWorker();
      this.release();
      this.shadowReleased = true;
    })().catch((error: unknown) => {
      this.shadowClose = undefined;
      throw error;
    });
    return this.shadowClose;
  }
}
