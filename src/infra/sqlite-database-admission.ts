import type { DatabaseSync } from "node:sqlite";
import { threadId } from "node:worker_threads";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { notifyListeners } from "../shared/listeners.js";
import {
  isPostgresSqlConnection,
  sqlPublicationAnchor,
  type PostgresSqlConnection,
} from "./sql-connection.js";
import {
  exchangeSqliteDatabaseAdmission as exchange,
  sqliteDatabaseAdmissionState as state,
} from "./sqlite-database-admission-context.js";
import { createSqliteDatabaseDescriptorOwner } from "./sqlite-database-admission-descriptor.js";
import { createSqliteDatabaseAdmissionReader } from "./sqlite-database-admission-read.js";
import {
  SqliteDatabaseGenerationSlot,
  readSqliteDatabaseFactRevision,
  readSqliteDatabaseGeneration,
  advanceSqliteDatabaseGeneration,
  publishSqliteDatabaseFact,
  admitSqliteDatabaseFactValue,
  revokeSqliteDatabaseAdmissionFacts,
  isSqliteDatabaseAdmissionFactCurrent,
  isSqliteDatabaseAdmissionRetired as isRetired,
  type Admission,
  type AdmissionFactValue,
  type SqliteDatabaseAdmissionKey,
  type SqliteDatabaseFactKey,
  type StagedAdmissionFact,
} from "./sqlite-database-admission-record.js";
import {
  integrityVerificationKey,
  quickIntegrityVerificationKey,
  SqliteDatabaseCleanCloseSeals,
} from "./sqlite-database-admission-seal.js";
import { withSqliteDatabaseAdmissionSettlement } from "./sqlite-database-admission-wait.js";
import { createSqliteDatabaseWriteReceipts } from "./sqlite-database-write-receipts.js";
import { getSqliteNativeAdmissionFacts } from "./sqlite-native-admission.js";
import { hasSqlitePostCommitScope, stageSqliteTransactionState } from "./sqlite-post-commit.js";
import { settleSqliteRowWatchWrite } from "./sqlite-row-watch.js";
import { sqliteSchemaOwners } from "./sqlite-schema-scope.js";

export {
  readSqliteDatabaseAdmissions,
  createSqliteDatabaseAdmissionCursor,
  type SqliteDatabaseAdmissionCursor,
} from "./sqlite-database-admission-record.js";
export type {
  SqliteDatabaseAdmissions,
  SqliteDatabaseAdmissionKey,
  SqliteDatabaseFactKey,
} from "./sqlite-database-admission-record.js";
export { resolveSqliteDatabaseFilePath } from "./sqlite-database-admission-descriptor.js";
export { beginSqliteDatabaseAdmissionOperation } from "./sqlite-native-admission.js";

export {
  captureSqliteDatabaseAdmissions,
  installSqliteDatabaseAdmissions,
  withSqliteDatabaseAdmissionExchange,
  canShareSqliteDatabaseAdmissions,
} from "./sqlite-database-admission-context.js";

// Native admission owns restart proof; transport only needs the shared runtime facts.
const seals = resolveGlobalSingleton(
  Symbol.for("openclaw.sqliteDatabaseCleanCloseSeals"),
  () =>
    new SqliteDatabaseCleanCloseSeals(publishFact, {
      retain: (record) => state.registry.changeReferences(record, 1),
      release: releaseReference,
      publish: (record) => state.registry.publish(record),
      descriptor: (record) => state.registry.getDescriptorCustody(record.identity),
    }),
);

const descriptors = createSqliteDatabaseDescriptorOwner(seals);
export const {
  prepareOwnedSqliteDatabaseAdmission,
  prepareSqliteDatabaseAdmissionAsync,
  retainPreparedSqliteDatabaseAdmissionLocation,
  prepareSqliteDatabaseAdmission,
} = descriptors;
const { pathAdmission } = descriptors;

/** Independent readers have no writer-fact relay; retain facts only with their native readers. */
export const useConnectionScopedSqliteDatabaseAdmissionFacts = (): void =>
  state.registry.useConnectionScopedFacts();

/** Maintenance can invalidate restart proof while retaining its freshly checked runtime facts. */
export function invalidateSqliteDatabaseCleanClose(location: string): void {
  seals.invalidate(location, pathAdmission(location));
}

export function recordSqliteDatabaseIntegrity(db: DatabaseSync, verifiedAt = Date.now()): void {
  publishSqliteDatabaseAdmission(db, integrityVerificationKey, verifiedAt);
}

/** Capture admitted facts before close; publish only after successful TRUNCATE and native close. */
export function prepareSqliteDatabaseCleanClose(database: DatabaseSync) {
  return seals.prepare(
    database,
    admission(database),
    getSqliteDatabaseAdmission(database, integrityVerificationKey) ??
      getSqliteDatabaseAdmission(database, quickIntegrityVerificationKey),
  );
}

const reader = createSqliteDatabaseAdmissionReader({
  state,
  admission,
  pathAdmission,
  prepareFileIdentity: prepareSqliteDatabaseAdmission,
  integrityVerificationKey,
  exchange,
  publishFact,
  retain: retainReference,
  release: releaseReference,
});
export const {
  readSqliteDatabaseCleanClose,
  readSqliteDatabaseWriteRevision,
  readSqliteDatabaseSiblingWriteRevision,
  readSqliteDatabaseIntegrityVerification,
  readSqliteDatabaseCleanCloseRefusal,
  getSqliteDatabaseAdmission,
  getSqliteDatabaseSchemaRevision,
  getOrLoadSqliteDatabaseAdmissionForPath,
  peekSqliteDatabaseAdmissionForPath,
  prepareSqliteDatabaseAdmissionForPath,
  hasSqliteDatabaseSchemaAdmissionForPath,
  getSqliteDatabaseAdmissionIdentityForPath,
  getSqliteDatabaseAdmissionSourceForPath,
  observeSqliteDatabaseAdmissionLocation,
  hasSqliteDatabaseSchemaAdmissionForIdentity,
  retainSqliteDatabaseAdmissionForPath,
} = reader;

const scopedWrites = createSqliteDatabaseWriteReceipts({
  admission,
  pathAdmission: (location, identity) =>
    identity
      ? identity.key.startsWith("file:")
        ? state.registry.records.get(`${identity.key.slice("file:".length)}:${identity.birthtime}`)
        : undefined
      : pathAdmission(location),
  retain: retainReference,
  release: releaseReference,
  writeListeners: state.writeListeners,
  readRevision: readSqliteDatabaseWriteRevision,
  writer: (database) => state.dataWriters.get(database),
  suspended: (database) => state.suspended.has(database),
  // Native schema ownership survives a caught savepoint rollback; staged admissions do not.
  hasPendingSchemaMutation: (database) =>
    database.isTransaction && sqliteSchemaOwners.get(database)?.transactionalSchema === true,
  publish(record, keys) {
    state.registry.publish(record, keys);
    exchange(record);
  },
});
export const {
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
  readSqliteDatabaseRowTokenForPath,
  readSqliteDatabasePendingWriteToken,
} = scopedWrites;
export { sqliteSessionIdWriteScope } from "./sqlite-database-write-receipts.js";

/** Explicit readiness/readmission shares committed facts before handing off the connection. */
export function settleSqliteDatabaseAdmissionPublication(database: DatabaseSync): boolean {
  if (
    database.isTransaction ||
    getSqliteNativeAdmissionFacts(database) ||
    hasSqlitePostCommitScope(database) ||
    state.exchanging
  ) {
    return false;
  }
  const record = admission(database);
  if (record) {
    exchange(record, undefined, "changed");
  }
  return true;
}

export function bindSqliteDatabaseAdmission(database: DatabaseSync, expected?: string): void {
  state.connections.delete(database);
  state.openedIdentities.delete(database);
  state.unproven.delete(database);
  const location = database.location();
  if (!location || location === ":memory:") {
    return;
  }
  const observed = prepareSqliteDatabaseAdmission(location);
  if (expected !== undefined && observed !== expected) {
    throw new Error("SQLite database changed identity during native open");
  }
  if (!observed) {
    return;
  }
  state.openedIdentities.set(database, observed);
  if (expected === undefined) {
    // Unhosted raw workers cannot prove which file SQLite created; never lend that handle's facts.
    state.unproven.add(database);
    return;
  }
  // Restore descriptor-held facts before schema tracking initializes the new handle.
  const known = state.registry.records.get(observed);
  if ((known && !isRetired(known)) || state.registry.getDescriptorCustody(observed)?.facts.size) {
    admission(database);
  }
}

function admission(database: DatabaseSync, create = true): Admission | undefined {
  const expected = state.openedIdentities.get(database);
  if (!database.isOpen || expected === undefined || state.unproven.has(database)) {
    return undefined;
  }
  const retained = state.connections.get(database);
  if (retained) {
    // A retained descriptor cannot change its physical file when the path is replaced.
    return isRetired(retained) ? undefined : retained;
  }
  const location = database.location();
  if (!location || location === ":memory:") {
    return undefined;
  }
  const discover = create && !database.isTransaction;
  const record = discover
    ? pathAdmission(location, expected)
    : state.registry.records.get(expected);
  if (record && record.identity !== expected) {
    throw new Error("SQLite database changed identity before admission");
  }
  return record && !isRetired(record) ? retainConnection(database, record) : undefined;
}

function retainConnection(database: DatabaseSync, record: Admission): Admission {
  const expected = record.identity;
  let current = record;
  try {
    for (;;) {
      if (current.identity !== expected) {
        throw new Error("SQLite database changed identity during native open");
      }
      const publish = state.registry.changeReferences(current, 1);
      let retained = false;
      try {
        if (publish) {
          exchange(current, undefined, "references");
        }
        if (!isRetired(current)) {
          state.connections.set(database, current);
          retained = true;
          return current;
        }
        if (readSqliteDatabaseGeneration(current, "retired") !== 2) {
          throw new Error("SQLite database admission retired during native open");
        }
      } finally {
        if (!retained) {
          state.registry.changeReferences(current, -1);
        }
      }
      // The last known reader can close before the host receives this worker's
      // first reference. Bind only after the host acknowledges its live generation.
      const location = database.location();
      const replacement = database.isTransaction
        ? state.registry.records.get(expected)
        : location
          ? pathAdmission(location, prepareSqliteDatabaseAdmission(location))
          : undefined;
      if (!replacement || isRetired(replacement)) {
        throw new Error("SQLite database admission unavailable during native open");
      }
      current = replacement;
    }
  } catch (error) {
    state.openedIdentities.delete(database);
    throw error;
  }
}

/** Native close retires row receipts while descriptor custody retains opted-in physical facts. */
export function releaseSqliteDatabaseAdmission(database: DatabaseSync): void {
  const record = state.connections.get(database);
  if (state.openedIdentities.delete(database) && record) {
    state.local.delete(database);
    releaseReference(record);
  }
}

function retainReference(record: Admission): void {
  if (state.registry.changeReferences(record, 1)) {
    exchange(record, undefined, "references");
  }
}

function releaseReference(record: Admission): void {
  if (state.registry.changeReferences(record, -1)) {
    state.localSchemaRevisions.delete(record.identity);
    exchange(record, undefined, "references");
  }
}

function publishFact<T>(
  record: Admission,
  key: Pick<SqliteDatabaseAdmissionKey<T>, "name" | "schemaDependent" | "lifetime" | "writer">,
  value: AdmissionFactValue,
  revision: number,
): void {
  if (key.writer === "host" && threadId !== 0) {
    throw new Error("SQLite host-owned admission facts require the host publisher");
  }
  if (
    !publishSqliteDatabaseFact(record, key, value, revision, `${threadId}:${++state.publication}`)
  ) {
    return;
  }
  state.registry.publish(record);
  // Reconstructible physical facts ride the next custody exchange; a blocked
  // parent must not stall the connection that just captured its own catalog.
  if (key.writer !== "connection") {
    exchange(record);
  }
}

/** Publish one row-cache revision when a local native write settles. */
export function beginSqliteDatabaseWrite(database: DatabaseSync, unscoped = false): void {
  const record = admission(database);
  if (
    record &&
    Atomics.load(new Int32Array(record.generation), SqliteDatabaseGenerationSlot.sealPresent) === 1
  ) {
    // Unlink before effect. A crash/torn publication can only force revalidation;
    // changed WAL or file metadata rejects any unlink lost during power failure.
    seals.invalidate(record.location, record);
  }
  scopedWrites.begin(database, unscoped);
  if (state.dataWriters.has(database)) {
    return;
  }
  state.dataWriters.set(database, record);
  if (record) {
    Atomics.add(new Int32Array(record.references.get(threadId)!), 1, 1);
  }
}

/** Failed writes invalidate too, unless the prepared native owner certifies no effect. */
export function finishSqliteDatabaseWrite(database: DatabaseSync, noEffect = false): void {
  if (!state.dataWriters.has(database)) {
    return;
  }
  const record = state.dataWriters.get(database);
  state.dataWriters.delete(database);
  settleSqliteRowWatchWrite(database, noEffect ? undefined : record);
  if (noEffect) {
    scopedWrites.cancel(database);
    if (record) {
      Atomics.sub(new Int32Array(record.references.get(threadId)!), 1, 1);
    }
    return;
  }
  state.localWriteRevisions.set(database, (state.localWriteRevisions.get(database) ?? 0) + 1);
  scopedWrites.finish(database, record);
  if (record) {
    advanceSqliteDatabaseGeneration(record, "writeRevision");
    // Clear only after publishing both receipts; a native COMMIT can outlive its worker.
    Atomics.sub(new Int32Array(record.references.get(threadId)!), 1, 1);
    const listeners = state.writeListeners.get(record);
    if (listeners) {
      notifyListeners(listeners, undefined);
    }
  }
}

/** Settle interrupted native writes before releasing the departed worker's handles. */
export function trackSqliteDatabaseAdmissionWorker(worker: {
  readonly threadId: number;
  once(event: "exit", listener: (code: number | undefined) => void): unknown;
}): void {
  const owner = worker.threadId;
  worker.once("exit", () => {
    for (const record of state.registry.records.values()) {
      scopedWrites.settleWorker(record, owner);
    }
    state.registry.releaseWorker(owner);
  });
}

export function hasPendingSqliteDatabaseSchemaMutation(
  database: DatabaseSync | PostgresSqlConnection,
): boolean {
  const anchor = sqlPublicationAnchor(database);
  return database.isTransaction && state.schemaDirty.has(anchor);
}

export function publishSqliteDatabaseAdmission<T>(
  database: DatabaseSync | PostgresSqlConnection,
  key: SqliteDatabaseFactKey<T>,
  value: T,
  options: { schemaRevision?: number } = {},
): void {
  const anchor = sqlPublicationAnchor(database);
  const record = admission(anchor, !database.isTransaction);
  if (!record || isRetired(record) || state.suspended.has(anchor)) {
    return;
  }
  if (key.writer === "host" && threadId !== 0) {
    throw new Error("SQLite host-owned admission facts require the host publisher");
  }
  const revision =
    (key.schemaDependent ? options.schemaRevision : undefined) ??
    readSqliteDatabaseFactRevision(record, key.schemaDependent);
  const native = isPostgresSqlConnection(database)
    ? undefined
    : getSqliteNativeAdmissionFacts(database);
  const admitted = admitSqliteDatabaseFactValue(key, value);
  if (!native && !database.isTransaction && !hasSqlitePostCommitScope(database)) {
    publishFact(record, key, admitted, revision);
    return;
  }
  const staged: StagedAdmissionFact = {
    ...admitted,
    revision,
    schemaDependent: key.schemaDependent === true,
    ddlRevision: state.ddlRevisions.get(anchor) ?? 0,
  };
  if (native) {
    native.set(key.name, staged);
    return;
  }
  const local = state.local.get(anchor) ?? new Map<string, StagedAdmissionFact>();
  state.local.set(anchor, local);
  const previous = local.get(key.name);
  const restore = () => {
    if (state.local.get(anchor) !== local) {
      return;
    }
    if (previous === undefined) {
      local.delete(key.name);
    } else {
      local.set(key.name, previous);
    }
  };
  stageSqliteTransactionState(anchor, {
    stage: () => local.set(key.name, staged),
    rollback: restore,
    commit: () => {
      if (state.local.get(anchor) === local && local.get(key.name) === staged) {
        local.delete(key.name);
        if (
          staged.revision === readSqliteDatabaseFactRevision(record, staged.schemaDependent) &&
          (!staged.schemaDependent || staged.ddlRevision === (state.ddlRevisions.get(anchor) ?? 0))
        ) {
          publishFact(record, key, staged, staged.revision);
        }
      }
    },
  });
}

/** Track uncommitted DDL separately so it cannot revive a receipt validated before a later change. */
export function invalidateLocalSqliteSchemaAdmissions(
  database: DatabaseSync | PostgresSqlConnection,
): void {
  const anchor = sqlPublicationAnchor(database);
  const revision = state.ddlRevisions.get(anchor) ?? 0;
  const dirty = state.schemaDirty.has(anchor);
  const stage = () => {
    state.ddlRevisions.set(anchor, revision + 1);
    state.schemaDirty.add(anchor);
  };
  if (
    !stageSqliteTransactionState(anchor, {
      stage,
      commit: () => {},
      rollback: () => {
        state.ddlRevisions.set(anchor, revision);
        if (!dirty) {
          state.schemaDirty.delete(anchor);
        }
      },
    })
  ) {
    stage();
  }
}

/** Raw rollback cannot restore staging boundaries; require new facts in any remaining transaction. */
export function discardSqliteDatabaseTransactionAdmissions(
  database: DatabaseSync | PostgresSqlConnection,
): void {
  const anchor = sqlPublicationAnchor(database);
  const record = admission(anchor, false);
  for (const pending of [
    isPostgresSqlConnection(database) ? undefined : getSqliteNativeAdmissionFacts(database),
    state.local.get(anchor),
  ]) {
    for (const key of pending?.keys() ?? []) {
      const previous = record?.facts.get(key);
      if (previous) {
        Atomics.store(new Int32Array(previous.current), 0, 0);
      }
    }
    pending?.clear();
  }
  state.local.delete(anchor);
  state.rolledBack.add(anchor);
  if (!database.isTransaction) {
    state.schemaDirty.delete(anchor);
  }
}

/** The DDL owner advances committed format and acknowledges only its final validated receipts. */
export function publishSqliteDatabaseSchemaChange(
  database: DatabaseSync | PostgresSqlConnection,
): void {
  const anchor = sqlPublicationAnchor(database);
  const record = admission(anchor, false);
  if (record) {
    const previous = advanceSqliteDatabaseGeneration(record, "schemaRevision");
    const ddlRevision = state.ddlRevisions.get(anchor) ?? 0;
    for (const fact of state.local.get(anchor)?.values() ?? []) {
      if (fact.schemaDependent && fact.revision === previous && fact.ddlRevision === ddlRevision) {
        fact.revision = previous + 1;
      }
    }
  } else {
    const fileIdentity = state.openedIdentities.get(anchor);
    if (fileIdentity) {
      // Unhosted threads still share committed schema changes between their own handles.
      state.localSchemaRevisions.set(
        fileIdentity,
        (state.localSchemaRevisions.get(fileIdentity) ?? 0) + 1,
      );
    }
  }
  if (!database.isTransaction) {
    state.schemaDirty.delete(anchor);
  }
}

function revoke(record: Admission | undefined, location = record?.location): void {
  if (location) {
    seals.invalidate(location, record);
  }
  revokeSqliteDatabaseAdmissionFacts(record);
}

export function revokeSqliteDatabaseAdmissions(database: DatabaseSync): void {
  // A close failure can report corruption after native disposal; keep revocation on that file.
  revoke(state.connections.get(database) ?? admission(database));
  state.local.delete(database);
}

/** A transactional schema owner may keep a live full verification; it checks what it changes. */
export function revokeSqliteDatabaseAdmissionsForPath(
  location: string,
  options: { keepFullVerification?: boolean } = {},
): void {
  const record = pathAdmission(location);
  const verified = options.keepFullVerification
    ? record?.facts.get(integrityVerificationKey.name)
    : undefined;
  const verifiedAt =
    record && verified && isSqliteDatabaseAdmissionFactCurrent(record, verified)
      ? verified.value
      : undefined;
  revoke(record, location);
  if (record && verifiedAt !== undefined) {
    publishFact(
      record,
      integrityVerificationKey,
      { value: verifiedAt },
      readSqliteDatabaseFactRevision(record, false),
    );
  }
}

/** Closed connections can lose their published admission while the host still owns the file. */
export function* captureSqliteDatabaseDescriptorCustodyLocations(): Iterable<string> {
  for (const { location } of state.registry.descriptors.values()) {
    yield location;
  }
}

/** Release registered identities, including files removed or replaced since admission. */
export function retireSqliteDatabaseDescriptorCustody(): void {
  withSqliteDatabaseAdmissionSettlement(() => {
    for (const [identity, custody] of state.registry.descriptors) {
      if (!state.registry.retireDescriptor(identity, {})) {
        throw new Error(
          `OpenClaw state database descriptor custody remains held for ${custody.location}.`,
        );
      }
    }
    state.localSchemaRevisions.clear();
  });
}

/** Explicit removal or maintenance calls this only after its owner has joined native consumers. */
export function retireSqliteDatabaseAdmissionForPath(
  location: string,
  options: { requireSoleDescriptor?: boolean } = {},
): void {
  // Removing a cancelled task's private copy still publishes its retired facts.
  withSqliteDatabaseAdmissionSettlement(() => {
    const observed = prepareSqliteDatabaseAdmission(location);
    if (!observed) {
      return;
    }
    state.localSchemaRevisions.delete(observed);
    const record = threadId === 0 ? state.registry.records.get(observed) : pathAdmission(location);
    if (state.registry.retireDescriptor(observed, options) && record) {
      exchange(record);
    }
  });
}

export function suspendSqliteDatabaseAdmission(database: DatabaseSync, suspended: boolean): void {
  if (suspended) {
    state.suspended.add(database);
  } else {
    state.suspended.delete(database);
  }
}
