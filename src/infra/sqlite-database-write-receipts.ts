import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { toUSVString } from "node:util";
import { threadId } from "node:worker_threads";
import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { notifyListeners, registerListener } from "../shared/listeners.js";
import {
  sqliteWatchedRowScope,
  type OpenClawStateWatchedRow,
} from "../state/openclaw-state-row-watch.js";
import { sqlPublicationAnchor, type EngineConnection } from "./sql-connection.js";
import {
  isSqliteDatabaseAdmissionRetired as isRetired,
  readSqliteDatabaseGeneration,
  advanceSqliteDatabaseGeneration,
  retainSqliteDatabaseWriteScope,
  pruneSqliteDatabaseWriteScopes,
  SqliteDatabaseGenerationSlot,
  type Admission,
  type ScopedWriteRevision,
} from "./sqlite-database-admission-record.js";
import { isPreparingSqliteNativeMutation } from "./sqlite-native-observer.js";
import { hasSqlitePostCommitScope, stageSqliteTransactionState } from "./sqlite-post-commit.js";
import type { DatabasePathIdentity } from "./sqlite-worker-identity.js";

const state = resolveGlobalSingleton(Symbol.for("openclaw.sqliteDatabaseWriteScopes"), () => ({
  writeScopes: new WeakMap<DatabaseSync, readonly string[]>(),
  pendingWriteScopes: new WeakMap<DatabaseSync, Set<string> | null>(),
  sessionTranscriptScope: new WeakMap<DatabaseSync, boolean>(),
  pendingSessionTranscriptWrite: new WeakMap<DatabaseSync, boolean>(),
  localScopeRevisions: new WeakMap<DatabaseSync, Map<string, ScopedWriteRevision>>(),
  localUnscopedRevisions: new WeakMap<DatabaseSync, number>(),
  localSessionTranscriptWriteRevisions: new WeakMap<DatabaseSync, number>(),
}));

type SqliteDatabaseWriteScope = string | { sessionId: string; partition?: string };

export function sqliteSessionIdWriteScope(sessionId: string): { sessionId: string } {
  return { sessionId };
}

export function createSqliteDatabaseWriteReceipts(owner: {
  admission(this: void, database: DatabaseSync): Admission | undefined;
  pathAdmission(
    this: void,
    location: string,
    preparedIdentity?: DatabasePathIdentity,
  ): Admission | undefined;
  retain(this: void, record: Admission): void;
  release(this: void, record: Admission): void;
  writeListeners: WeakMap<Admission, Set<() => void>>;
  readRevision(this: void, database: DatabaseSync): number | undefined;
  writer(this: void, database: DatabaseSync): Admission | undefined;
  suspended(this: void, database: DatabaseSync): boolean;
  hasPendingSchemaMutation(this: void, database: DatabaseSync): boolean;
  noteWriteScopeAdvance?(this: void, record: Admission, previousRevision: number): void;
  publish(this: void, record: Admission, keys: readonly string[]): void;
}) {
  function onSqliteDatabaseWriteSettled(
    connection: EngineConnection,
    listener: () => void,
  ): (() => void) | undefined {
    const database = sqlPublicationAnchor(connection);
    const record = owner.admission(database);
    if (!record) {
      return undefined;
    }
    let listeners = owner.writeListeners.get(record);
    if (!listeners) {
      listeners = new Set();
      owner.writeListeners.set(record, listeners);
    }
    return registerListener(listeners, listener);
  }

  function settleWorker(record: Admission, worker: number): void {
    const references = worker > 0 ? record.references.get(worker) : undefined;
    if (references && Atomics.exchange(new Int32Array(references), 1, 0) > 0) {
      advanceSqliteDatabaseGeneration(record, "writeRevision");
      advanceSqliteDatabaseGeneration(record, "unscopedWriteRevision");
      advanceSqliteDatabaseGeneration(record, "unknownRowRevision");
      advanceSqliteDatabaseGeneration(record, "sessionTranscriptWriteRevision");
      Atomics.notify(new Int32Array(references), 1);
      const listeners = owner.writeListeners.get(record);
      if (listeners) {
        notifyListeners(listeners, undefined);
      }
    }
  }
  function withSqliteDatabaseWriteScope<T>(
    connection: EngineConnection,
    scope: readonly SqliteDatabaseWriteScope[],
    run: () => T,
  ): T {
    const database = sqlPublicationAnchor(connection);
    const record = owner.admission(database);
    const tracked = record
      ? readSqliteDatabaseGeneration(record, "writeScopeRevision") > 0
      : state.localScopeRevisions.has(database);
    const previousTranscriptScope = state.sessionTranscriptScope.get(database);
    state.sessionTranscriptScope.set(
      database,
      scope.some((entry) => typeof entry !== "string"),
    );
    const previous = tracked ? state.writeScopes.get(database) : undefined;
    if (tracked) {
      state.writeScopes.set(database, normalizedWriteScopes(scope));
    }
    try {
      const value = run();
      if (isPromiseLike(value)) {
        throw new Error("SQLite write scopes cannot await work");
      }
      return value;
    } finally {
      if (previousTranscriptScope !== undefined) {
        state.sessionTranscriptScope.set(database, previousTranscriptScope);
      } else {
        state.sessionTranscriptScope.delete(database);
      }
      if (tracked) {
        if (previous) {
          state.writeScopes.set(database, previous);
        } else {
          state.writeScopes.delete(database);
        }
      }
    }
  }

  function withoutSqliteDatabaseWriteScope<T>(connection: EngineConnection, run: () => T): T {
    const database = sqlPublicationAnchor(connection);
    const previous = state.writeScopes.get(database);
    const previousTranscriptScope = state.sessionTranscriptScope.get(database);
    state.writeScopes.delete(database);
    state.sessionTranscriptScope.delete(database);
    try {
      return run();
    } finally {
      if (previous) {
        state.writeScopes.set(database, previous);
      }
      if (previousTranscriptScope !== undefined) {
        state.sessionTranscriptScope.set(database, previousTranscriptScope);
      }
    }
  }

  function ensureWriteScopes(
    record: Admission,
    keys: readonly string[],
    pins?: ScopedWriteRevision[],
  ): void {
    let changed = false;
    for (const key of keys) {
      let revision = record.writeScopes.get(key);
      if (
        !revision ||
        Atomics.load(revision.state, 1) !== 0 ||
        (pins && !pinWriteScope(revision))
      ) {
        revision = createScopeRevision();
        if (pins) {
          Atomics.store(revision.state, 2, 1);
        }
        if (threadId === 0) {
          const previousRevision = advanceSqliteDatabaseGeneration(record, "writeScopeRevision");
          owner.noteWriteScopeAdvance?.(record, previousRevision);
        }
        changed = true;
      }
      if (pins) {
        pins.push(revision);
      }
      retainSqliteDatabaseWriteScope(record, key, revision, (previousRevision) =>
        owner.noteWriteScopeAdvance?.(record, previousRevision),
      );
    }
    if (changed) {
      advanceSqliteDatabaseGeneration(record, "publicationRevision");
      owner.publish(record, keys);
    }
  }

  function pinWriteScope(revision: ScopedWriteRevision): boolean {
    let pins = Atomics.load(revision.state, 2);
    while (pins >= 0) {
      const previous = Atomics.compareExchange(revision.state, 2, pins, pins + 1);
      if (previous === pins) {
        return true;
      }
      pins = previous;
    }
    return false;
  }

  let scopeStates: SharedArrayBuffer | undefined;
  let scopeStateOffset = 0;

  function createScopeRevision(): ScopedWriteRevision {
    if (!scopeStates || scopeStateOffset === scopeStates.byteLength) {
      scopeStates = new SharedArrayBuffer(16 * 3 * Int32Array.BYTES_PER_ELEMENT);
      scopeStateOffset = 0;
    }
    const scopeState = new Int32Array(scopeStates, scopeStateOffset, 3);
    scopeStateOffset += scopeState.byteLength;
    return {
      identity: randomUUID(),
      state: scopeState,
    };
  }

  function retainSqliteDatabaseWriteScopesForPath(
    location: string,
    scope: readonly SqliteDatabaseWriteScope[],
  ): (() => void) | undefined {
    const record = owner.pathAdmission(location);
    if (!record || isRetired(record)) {
      return undefined;
    }
    const pins: ScopedWriteRevision[] = [];
    let released = false;
    const release = () => {
      if (released) {
        return;
      }
      released = true;
      try {
        for (const revision of pins) {
          Atomics.sub(revision.state, 2, 1);
        }
        if (
          pins.length > 0 &&
          !isRetired(record) &&
          pruneSqliteDatabaseWriteScopes(record, (previousRevision) =>
            owner.noteWriteScopeAdvance?.(record, previousRevision),
          )
        ) {
          advanceSqliteDatabaseGeneration(record, "publicationRevision");
          owner.publish(record, []);
        }
      } finally {
        owner.release(record);
      }
    };
    try {
      owner.retain(record);
      ensureWriteScopes(record, normalizedWriteScopes(scope), pins);
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }

  function retireSqliteDatabaseWriteScopes(
    connection: EngineConnection,
    scope: readonly SqliteDatabaseWriteScope[],
  ): void {
    const database = sqlPublicationAnchor(connection);
    const keys = normalizedWriteScopes(scope);
    const record = owner.admission(database);
    const retire = () => {
      const revisions = record?.writeScopes ?? state.localScopeRevisions.get(database);
      const families = scope.flatMap((key) =>
        typeof key !== "string" && key.partition === undefined
          ? [normalizedWriteScopes([key])[0]!.slice(0, -1) + ","]
          : [],
      );
      for (const key of revisions?.keys() ?? []) {
        if (families.some((prefix) => key.startsWith(prefix))) {
          keys.push(key);
        }
      }
      if (!record) {
        const local = state.localScopeRevisions.get(database);
        for (const key of keys) {
          local?.delete(key);
        }
        return;
      }
      if (isRetired(record)) {
        return;
      }
      let changed = false;
      for (const key of keys) {
        const revision = record.writeScopes.get(key);
        if (revision && Atomics.exchange(revision.state, 1, 1) === 0) {
          changed = true;
        }
      }
      if (changed) {
        const previousRevision = advanceSqliteDatabaseGeneration(record, "writeScopeRevision");
        owner.noteWriteScopeAdvance?.(record, previousRevision);
        advanceSqliteDatabaseGeneration(record, "publicationRevision");
        owner.publish(record, keys);
      }
    };
    if (
      !stageSqliteTransactionState(database, {
        commit: retire,
      }) &&
      !connection.isTransaction
    ) {
      retire();
    }
  }

  function prepareSqliteDatabaseScopedWriteRevisionForPath(
    location: string,
    scope: readonly SqliteDatabaseWriteScope[],
  ) {
    const releaseScopes = retainSqliteDatabaseWriteScopesForPath(location, scope);
    if (!releaseScopes) {
      return undefined;
    }
    const record = owner.pathAdmission(location);
    if (!record) {
      releaseScopes();
      return undefined;
    }
    const keys = normalizedWriteScopes(scope);
    const revisions = keys.map((key) => record.writeScopes.get(key)!);
    const observed = revisions.map((revision) => Atomics.load(revision.state, 0));
    const references = new WeakMap<SharedArrayBuffer, Int32Array<SharedArrayBuffer>>();
    const generation = new Int32Array(record.generation);
    let pending = false;
    const inspectReference = (buffer: SharedArrayBuffer) => {
      let cells = references.get(buffer);
      if (!cells) {
        cells = new Int32Array(buffer);
        references.set(buffer, cells);
      }
      pending ||= Atomics.load(cells, 1) > 0;
    };
    let schema = Atomics.load(generation, SqliteDatabaseGenerationSlot.schemaRevision);
    let unscoped = Atomics.load(generation, SqliteDatabaseGenerationSlot.unscopedWriteRevision);
    let epoch = 0;
    let released = false;
    return {
      retired: () =>
        released ||
        isRetired(record, generation) ||
        revisions.some((revision) => Atomics.load(revision.state, 1) !== 0),
      read(): number | undefined {
        if (released || isRetired(record, generation)) {
          return undefined;
        }
        pending = false;
        record.references.forEach(inspectReference);
        if (pending) {
          return undefined;
        }
        const nextSchema = Atomics.load(generation, SqliteDatabaseGenerationSlot.schemaRevision);
        const nextUnscoped = Atomics.load(
          generation,
          SqliteDatabaseGenerationSlot.unscopedWriteRevision,
        );
        let changed = schema !== nextSchema || unscoped !== nextUnscoped;
        schema = nextSchema;
        unscoped = nextUnscoped;
        for (let index = 0; index < revisions.length; index++) {
          const revision = revisions[index]!;
          if (Atomics.load(revision.state, 1) !== 0) {
            return undefined;
          }
          const value = Atomics.load(revision.state, 0);
          changed ||= observed[index] !== value;
          observed[index] = value;
        }
        if (changed) {
          epoch++;
        }
        return epoch;
      },
      release() {
        if (!released) {
          released = true;
          releaseScopes();
        }
      },
    };
  }

  function scopedWriteToken(
    record: Admission,
    keys: readonly string[],
    pending?: Set<string> | null,
    schemaRevisionDelta = 0,
    wildcard: "unscopedWriteRevision" | "unknownRowRevision" = "unscopedWriteRevision",
  ): string {
    const schemaRevision =
      (readSqliteDatabaseGeneration(record, "schemaRevision") + schemaRevisionDelta) | 0;
    const scopes: Array<[string, string, number]> = [];
    for (const key of keys) {
      const revision = record.writeScopes.get(key);
      if (!revision || Atomics.load(revision.state, 1) !== 0) {
        return JSON.stringify([
          record.identity,
          record.generationId,
          schemaRevision,
          "database",
          (readSqliteDatabaseGeneration(record, "writeRevision") +
            (pending !== undefined ? 1 : 0)) |
            0,
          keys,
        ]);
      }
      scopes.push([
        key,
        revision.identity,
        (Atomics.load(revision.state, 0) + (pending?.has(key) ? 1 : 0)) | 0,
      ]);
    }
    return JSON.stringify([
      record.identity,
      record.generationId,
      schemaRevision,
      (readSqliteDatabaseGeneration(record, wildcard) + (pending === null ? 1 : 0)) | 0,
      scopes,
    ]);
  }

  function localScopedWriteToken(
    database: DatabaseSync,
    keys: readonly string[],
    pending?: Set<string> | null,
  ): string {
    return JSON.stringify([
      "memory",
      (state.localUnscopedRevisions.get(database) ?? 0) + (pending === null ? 1 : 0),
      keys.map((key) => [
        key,
        state.localScopeRevisions.get(database)!.get(key)!.identity,
        (Atomics.load(state.localScopeRevisions.get(database)!.get(key)!.state, 0) +
          (pending?.has(key) ? 1 : 0)) |
          0,
      ]),
    ]);
  }

  function normalizedWriteScopes(scope: string | readonly SqliteDatabaseWriteScope[]): string[] {
    const keys = typeof scope === "string" ? [scope] : scope;
    return [
      ...new Set(
        keys.map((key) =>
          typeof key === "string"
            ? JSON.stringify(["key", toUSVString(key)])
            : JSON.stringify([
                "session-id",
                toUSVString(key.sessionId),
                ...(key.partition === undefined ? [] : [toUSVString(key.partition)]),
              ]),
        ),
      ),
    ].toSorted();
  }

  function ensureLocalWriteScopes(database: DatabaseSync, keys: readonly string[]): void {
    const revisions =
      state.localScopeRevisions.get(database) ?? new Map<string, ScopedWriteRevision>();
    for (const key of keys) {
      if (!revisions.has(key)) {
        revisions.set(key, createScopeRevision());
      }
    }
    state.localScopeRevisions.set(database, revisions);
  }

  function readScopedWriteToken(
    database: DatabaseSync,
    scope: string | readonly SqliteDatabaseWriteScope[],
    pending?: Set<string> | null,
    schemaRevisionDelta = 0,
  ): string | undefined {
    const keys = normalizedWriteScopes(scope);
    const record = owner.admission(database);
    if (record) {
      ensureWriteScopes(record, keys);
    } else {
      ensureLocalWriteScopes(database, keys);
    }
    if (owner.readRevision(database) === undefined) {
      return undefined;
    }
    return record
      ? scopedWriteToken(record, keys, pending, schemaRevisionDelta)
      : localScopedWriteToken(database, keys, pending);
  }

  function readSqliteDatabaseScopedWriteToken(
    connection: EngineConnection,
    scope: string | readonly SqliteDatabaseWriteScope[],
  ): string | undefined {
    return readScopedWriteToken(sqlPublicationAnchor(connection), scope);
  }

  function readSqliteDatabaseScopedWriteTokenForPath(
    location: string,
    scope: string | readonly SqliteDatabaseWriteScope[],
    preparedIdentity?: DatabasePathIdentity,
  ): string | undefined {
    const keys = normalizedWriteScopes(scope);
    const record = owner.pathAdmission(location, preparedIdentity);
    if (!record || isRetired(record)) {
      return undefined;
    }
    ensureWriteScopes(record, keys);
    return scopedWriteToken(record, keys);
  }

  function readSqliteDatabaseScopedWriteTokensForPath(
    location: string,
    scopes: readonly (string | readonly SqliteDatabaseWriteScope[])[],
  ): string[] | undefined {
    const record = owner.pathAdmission(location);
    if (!record || isRetired(record)) {
      return undefined;
    }
    const groups = scopes.map(normalizedWriteScopes);
    ensureWriteScopes(record, groups.flat());
    return groups.map((keys) => scopedWriteToken(record, keys));
  }

  function readSqliteDatabasePendingScopedWriteToken(
    connection: EngineConnection,
    scope: string | readonly SqliteDatabaseWriteScope[],
  ): string | undefined {
    const database = sqlPublicationAnchor(connection);
    return readScopedWriteToken(
      database,
      scope,
      state.pendingWriteScopes.get(database),
      owner.hasPendingSchemaMutation(database) ? 1 : 0,
    );
  }

  function readSqliteDatabaseWriteTokenForPath(location: string): string | undefined {
    const record = owner.pathAdmission(location);
    if (!record || isRetired(record)) {
      return undefined;
    }
    return `${record.identity}:${record.generationId}:${readSqliteDatabaseGeneration(record, "writeRevision")}`;
  }

  function readSqliteDatabaseSessionTranscriptWriteTokenForPath(
    location: string,
  ): string | undefined {
    const record = owner.pathAdmission(location);
    if (!record || isRetired(record)) {
      return undefined;
    }
    return `${record.identity}:${record.generationId}:${readSqliteDatabaseGeneration(record, "sessionTranscriptWriteRevision")}`;
  }

  function readSqliteDatabaseSiblingSessionTranscriptWriteRevision(
    connection: EngineConnection,
  ): number | undefined {
    const database = sqlPublicationAnchor(connection);
    if (owner.readRevision(database) === undefined) {
      return undefined;
    }
    const record = owner.admission(database);
    const local = state.localSessionTranscriptWriteRevisions.get(database) ?? 0;
    if (!record) {
      return 0;
    }
    return (readSqliteDatabaseGeneration(record, "sessionTranscriptWriteRevision") - local) | 0;
  }

  function readSqliteDatabaseRowTokenForPath(
    location: string,
    rows: readonly OpenClawStateWatchedRow[],
  ): string | { wait: (timeoutMs: number) => Promise<boolean> } | undefined {
    const record = owner.pathAdmission(location);
    if (!record || isRetired(record)) {
      return undefined;
    }
    const keys = rows.map(([table, key]) => sqliteWatchedRowScope(table, key));
    ensureWriteScopes(record, keys);
    for (const references of record.references.values()) {
      const counts = new Int32Array(references);
      const pending = Atomics.load(counts, 1);
      if (pending > 0) {
        return {
          wait: async (timeoutMs) =>
            (await Atomics.waitAsync(counts, 1, pending, timeoutMs).value) !== "timed-out",
        };
      }
    }
    return scopedWriteToken(record, keys, undefined, 0, "unknownRowRevision");
  }

  function readSqliteDatabasePendingWriteToken(connection: EngineConnection): string | undefined {
    const database = sqlPublicationAnchor(connection);
    if (
      !connection.isOpen ||
      (!connection.isTransaction && !isPreparingSqliteNativeMutation(database)) ||
      !hasSqlitePostCommitScope(database) ||
      owner.suspended(database)
    ) {
      return undefined;
    }
    const record = owner.writer(database);
    if (!record || isRetired(record)) {
      return undefined;
    }
    return `${record.identity}:${record.generationId}:${(readSqliteDatabaseGeneration(record, "writeRevision") + 1) | 0}`;
  }

  return {
    cancel(database: DatabaseSync) {
      state.pendingWriteScopes.delete(database);
      state.pendingSessionTranscriptWrite.delete(database);
    },
    begin(database: DatabaseSync, unscoped: boolean) {
      const scope = unscoped ? undefined : state.writeScopes.get(database);
      const pending = state.pendingWriteScopes.get(database);
      if (!scope || pending === null) {
        state.pendingWriteScopes.set(database, null);
      } else {
        const keys = pending ?? new Set<string>();
        for (const key of scope) {
          keys.add(key);
        }
        state.pendingWriteScopes.set(database, keys);
      }
      const transcriptScope = unscoped ? undefined : state.sessionTranscriptScope.get(database);
      if (transcriptScope !== false) {
        state.pendingSessionTranscriptWrite.set(database, true);
      }
    },
    finish(database: DatabaseSync, record: Admission | undefined) {
      const keys = state.pendingWriteScopes.get(database);
      state.pendingWriteScopes.delete(database);
      const touchesTranscript = state.pendingSessionTranscriptWrite.get(database) === true;
      state.pendingSessionTranscriptWrite.delete(database);
      let unscoped = !keys;
      if (keys) {
        const local = state.localScopeRevisions.get(database);
        for (const key of keys) {
          const localRevision = local?.get(key);
          if (localRevision) {
            Atomics.add(localRevision.state, 0, 1);
          }
          const revision = record?.writeScopes.get(key);
          if (revision && Atomics.load(revision.state, 1) === 0) {
            Atomics.add(revision.state, 0, 1);
          } else if (
            record &&
            (revision ||
              record.writeScopeRevision !==
                readSqliteDatabaseGeneration(record, "writeScopeRevision"))
          ) {
            unscoped = true;
          }
        }
      }
      if (unscoped) {
        state.localUnscopedRevisions.set(
          database,
          (state.localUnscopedRevisions.get(database) ?? 0) + 1,
        );
        if (record) {
          advanceSqliteDatabaseGeneration(record, "unscopedWriteRevision");
        }
      }
      if (touchesTranscript) {
        state.localSessionTranscriptWriteRevisions.set(
          database,
          (state.localSessionTranscriptWriteRevisions.get(database) ?? 0) + 1,
        );
        if (record) {
          advanceSqliteDatabaseGeneration(record, "sessionTranscriptWriteRevision");
        }
      }
    },
    settleWorker,
    onSqliteDatabaseWriteSettled,
    retireSqliteDatabaseWriteScopes,
    retainSqliteDatabaseWriteScopesForPath,
    prepareSqliteDatabaseScopedWriteRevisionForPath,
    withSqliteDatabaseWriteScope,
    withoutSqliteDatabaseWriteScope,
    readSqliteDatabaseScopedWriteToken,
    readSqliteDatabaseScopedWriteTokenForPath,
    readSqliteDatabaseScopedWriteTokensForPath,
    readSqliteDatabasePendingScopedWriteToken,
    readSqliteDatabaseWriteTokenForPath,
    readSqliteDatabaseSessionTranscriptWriteTokenForPath,
    readSqliteDatabaseSiblingSessionTranscriptWriteRevision,
    readSqliteDatabaseRowTokenForPath,
    readSqliteDatabasePendingWriteToken,
  };
}
