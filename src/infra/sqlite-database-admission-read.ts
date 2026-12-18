import type { DatabaseSync } from "node:sqlite";
import { threadId } from "node:worker_threads";
import {
  isPostgresSqlConnection,
  sqlPublicationAnchor,
  type EngineConnection,
  type PostgresSqlConnection,
} from "./sql-connection.js";
import {
  isSqliteDatabaseAdmissionFactCurrent as valid,
  isSqliteDatabaseAdmissionRetired as isRetired,
  hasSqliteDatabaseSchemaAdmission,
  readSqliteDatabaseFactRevision,
  readSqliteDatabaseGeneration,
  readSqliteDatabaseAdmissionFact,
  SqliteDatabaseGenerationSlot,
  admitSqliteDatabaseFactValue,
  type Admission,
  type AdmissionFactValue,
  type SqliteDatabaseFactKey,
  type StagedAdmissionFact,
  type SqliteDatabaseAdmissionRegistry,
} from "./sqlite-database-admission-record.js";
import { getSqliteNativeAdmissionFacts } from "./sqlite-native-admission.js";
import type { DatabaseFileIdentity, DatabasePathIdentity } from "./sqlite-worker-identity.js";

export function createSqliteDatabaseAdmissionReader(owner: {
  state: {
    registry: SqliteDatabaseAdmissionRegistry;
    suspended: WeakSet<DatabaseSync>;
    connections: WeakMap<DatabaseSync, Admission>;
    local: WeakMap<DatabaseSync, Map<string, StagedAdmissionFact>>;
    ddlRevisions: WeakMap<DatabaseSync, number>;
    schemaDirty: WeakSet<DatabaseSync>;
    rolledBack: WeakSet<DatabaseSync>;
    misses: WeakMap<Admission, Map<string, number>>;
    openedIdentities: WeakMap<DatabaseSync, string>;
    localSchemaRevisions: Map<string, number>;
    localWriteRevisions: WeakMap<DatabaseSync, number>;
  };
  admission: (database: DatabaseSync, create?: boolean) => Admission | undefined;
  pathAdmission: (location: string) => Admission | undefined;
  prepareFileIdentity: (location: string) => string | undefined;
  integrityVerificationKey: SqliteDatabaseFactKey<number>;
  exchange: (record: Admission) => void;
  retain: (record: Admission) => void;
  release: (record: Admission) => void;
  publishFact: <T>(
    record: Admission,
    key: SqliteDatabaseFactKey<T>,
    value: AdmissionFactValue,
    revision: number,
  ) => void;
}) {
  const { state, admission, pathAdmission, exchange, retain, release, publishFact } = owner;

  function readSqliteDatabaseWriteRevision(
    connection: EngineConnection,
    options?: { requireSettled?: boolean },
  ): number | undefined {
    const database = sqlPublicationAnchor(connection);
    if (!database.isOpen || state.suspended.has(database)) {
      return undefined;
    }
    const record = admission(database);
    if (!record) {
      const location = database.location();
      return !location || location === ":memory:"
        ? (state.localWriteRevisions.get(database) ?? 0)
        : undefined;
    }
    const revision = readSqliteDatabaseGeneration(record, "writeRevision");
    if (options?.requireSettled) {
      // Writers publish scoped receipts before advancing the database revision.
      for (const references of record.references.values()) {
        if (Atomics.load(new Int32Array(references), 1) > 0) {
          return undefined;
        }
      }
      if (revision !== readSqliteDatabaseGeneration(record, "writeRevision")) {
        return undefined;
      }
    }
    return revision;
  }

  function readSqliteDatabaseSiblingWriteRevision(
    connection: EngineConnection,
  ): number | undefined {
    const database = sqlPublicationAnchor(connection);
    const revision = readSqliteDatabaseWriteRevision(database);
    return revision === undefined
      ? undefined
      : (revision - (state.localWriteRevisions.get(database) ?? 0)) | 0;
  }

  function readSqliteDatabaseCleanClose(location: string): boolean {
    const currentIdentity = owner.prepareFileIdentity(location);
    const record = pathAdmission(location);
    return (
      record !== undefined &&
      record.identity === currentIdentity &&
      Atomics.load(new Int32Array(record.generation), SqliteDatabaseGenerationSlot.sealPresent) ===
        1
    );
  }

  function readSqliteDatabaseIntegrityVerification(
    source: string | DatabaseSync,
  ): { verifiedAt: number } | undefined {
    const verifiedAt =
      typeof source === "string"
        ? getOrLoadSqliteDatabaseAdmissionForPath(
            source,
            owner.integrityVerificationKey,
            () => undefined,
          )
        : getSqliteDatabaseAdmission(source, owner.integrityVerificationKey);
    return verifiedAt === undefined ? undefined : { verifiedAt };
  }

  function readSqliteDatabaseCleanCloseRefusal(database: EngineConnection) {
    return admission(sqlPublicationAnchor(database))?.cleanCloseRefusal;
  }

  function retainSqliteDatabaseAdmissionForPath(location: string) {
    const record = pathAdmission(location);
    if (!record) {
      return undefined;
    }
    try {
      retain(record);
    } catch (error) {
      release(record);
      throw error;
    }
    let released = false;
    const current = state.registry.prepareLocation(location);
    return {
      location,
      identity: { ...record.physicalIdentity, canonicalPath: record.location },
      isCurrent: () => !released && current() === record,
      release(this: void) {
        if (!released) {
          released = true;
          release(record);
        }
      },
    };
  }

  function withPathAdmission<T>(
    location: string,
    operation: (record: Admission | undefined) => T,
  ): T {
    const record = pathAdmission(location);
    if (!record) {
      return operation(undefined);
    }
    try {
      retain(record);
      return operation(record);
    } finally {
      release(record);
    }
  }
  function getSqliteDatabaseAdmission<T>(
    database: DatabaseSync | PostgresSqlConnection,
    key: SqliteDatabaseFactKey<T>,
    options: { existingOnly?: boolean; refresh?: boolean; retainedOnly?: boolean } = {},
  ): T | undefined {
    const anchor = sqlPublicationAnchor(database);
    if (!anchor.isOpen || state.suspended.has(anchor)) {
      return undefined;
    }
    // Write listeners must not acquire a reference or wait on a worker exchange.
    if (options.retainedOnly) {
      const retained = state.connections.get(anchor);
      const fact = retained?.facts.get(key.name);
      return retained && fact && !isRetired(retained) && valid(retained, fact)
        ? readSqliteDatabaseAdmissionFact(fact, key)
        : undefined;
    }
    const record = admission(anchor, options.existingOnly !== true && !database.isTransaction);
    if (!record) {
      return undefined;
    }
    const local =
      (isPostgresSqlConnection(database)
        ? undefined
        : getSqliteNativeAdmissionFacts(database)
      )?.get(key.name) ?? state.local.get(anchor)?.get(key.name);
    if (
      local &&
      local.revision === readSqliteDatabaseFactRevision(record, local.schemaDependent) &&
      (!local.schemaDependent || local.ddlRevision === (state.ddlRevisions.get(anchor) ?? 0))
    ) {
      return readSqliteDatabaseAdmissionFact(local, key);
    }
    if (key.schemaDependent && state.schemaDirty.has(anchor)) {
      return undefined;
    }
    if (state.rolledBack.has(anchor)) {
      if (database.isTransaction) {
        return undefined;
      }
      state.rolledBack.delete(anchor);
    }
    let fact = record.facts.get(key.name);
    if (!fact || !valid(record, fact) || (options.refresh && key.writer !== "host")) {
      if (key.writer === "host") {
        if (
          database.isTransaction ||
          threadId === 0 ||
          record.hostRevision === readSqliteDatabaseGeneration(record, "hostRevision")
        ) {
          return undefined;
        }
        exchange(record);
        fact = record.facts.get(key.name);
        return fact && valid(record, fact) ? readSqliteDatabaseAdmissionFact(fact, key) : undefined;
      }
      const revision = readSqliteDatabaseGeneration(record, "publicationRevision");
      const misses = state.misses.get(record) ?? new Map<string, number>();
      state.misses.set(record, misses);
      if (
        key.writer !== "connection" &&
        !database.isTransaction &&
        (options.refresh || misses.get(key.name) !== revision)
      ) {
        exchange(record);
        fact = record.facts.get(key.name);
        misses.set(key.name, readSqliteDatabaseGeneration(record, "publicationRevision"));
      }
    }
    return fact && valid(record, fact) ? readSqliteDatabaseAdmissionFact(fact, key) : undefined;
  }

  function getOrLoadSqliteDatabaseAdmissionForPath<T>(
    location: string,
    key: SqliteDatabaseFactKey<T>,
    load: () => T | undefined,
  ): T | undefined {
    const read = (record: Admission | undefined): T | undefined => {
      if (!record) {
        return load();
      }
      const fact = record.facts.get(key.name);
      const cached =
        fact && valid(record, fact) ? readSqliteDatabaseAdmissionFact(fact, key) : undefined;
      if (cached !== undefined) {
        return cached;
      }
      const generation = readSqliteDatabaseFactRevision(record, key.schemaDependent);
      const value = load();
      if (value !== undefined) {
        publishFact(record, key, admitSqliteDatabaseFactValue(key, value), generation);
      }
      return value;
    };
    return key.lifetime === "process"
      ? withPathAdmission(location, read)
      : read(pathAdmission(location));
  }

  function peekSqliteDatabaseAdmissionForPath<T>(
    location: string,
    key: SqliteDatabaseFactKey<T>,
  ): T | undefined {
    const record = state.registry.forLocation(location);
    const fact = record?.facts.get(key.name);
    return record && fact && valid(record, fact)
      ? readSqliteDatabaseAdmissionFact(fact, key)
      : undefined;
  }

  function prepareSqliteDatabaseAdmissionForPath<T>(
    location: string,
    key: SqliteDatabaseFactKey<T>,
  ): () => T | undefined {
    const record = pathAdmission(location);
    if (!record) {
      return () => undefined;
    }
    const generation = new Int32Array(record.generation);
    const revisionSlot = key.schemaDependent
      ? SqliteDatabaseGenerationSlot.schemaRevision
      : SqliteDatabaseGenerationSlot.factRevision;
    let fact = record.facts.get(key.name);
    let current = fact && new Int32Array(fact.current);
    return () => {
      if (isRetired(record, generation)) {
        return undefined;
      }
      const published = record.facts.get(key.name);
      if (published !== fact) {
        fact = published;
        current = fact && new Int32Array(fact.current);
      }
      return fact &&
        current &&
        Atomics.load(current, 0) === 1 &&
        fact.revision === Atomics.load(generation, revisionSlot)
        ? readSqliteDatabaseAdmissionFact(fact, key)
        : undefined;
    };
  }

  function getSqliteDatabaseSchemaRevision(
    connection: EngineConnection,
    options: { existingOnly?: boolean } = {},
  ): number | undefined {
    const database = sqlPublicationAnchor(connection);
    const record = admission(database, options.existingOnly !== true);
    if (record) {
      return readSqliteDatabaseGeneration(record, "schemaRevision");
    }
    const fileIdentity = state.openedIdentities.get(database);
    return fileIdentity ? (state.localSchemaRevisions.get(fileIdentity) ?? 0) : undefined;
  }

  function hasSqliteDatabaseSchemaAdmissionForPath(location: string): boolean {
    return hasSqliteDatabaseSchemaAdmission(state.registry.forLocation(location));
  }

  function getSqliteDatabaseAdmissionIdentityForPath(
    location: string,
  ): DatabaseFileIdentity | undefined {
    return state.registry.forLocation(location)?.physicalIdentity;
  }

  function getSqliteDatabaseAdmissionSourceForPath(location: string) {
    const record = state.registry.forLocation(location);
    return record && { identity: record.physicalIdentity, canonicalPath: record.location };
  }

  function observeSqliteDatabaseAdmissionLocation(
    location: string,
    preparedIdentity: DatabasePathIdentity,
  ): void {
    const record = state.registry.forLocation(preparedIdentity.canonicalPath);
    if (
      record?.physicalIdentity.key === preparedIdentity.key &&
      record.physicalIdentity.birthtime === preparedIdentity.birthtime
    ) {
      state.registry.observeLocation(location, record.identity);
    }
  }

  function hasSqliteDatabaseSchemaAdmissionForIdentity(
    physicalIdentity: DatabaseFileIdentity,
  ): boolean {
    if (!physicalIdentity.key.startsWith("file:") || physicalIdentity.birthtime === undefined) {
      return false;
    }
    const key = `${physicalIdentity.key.slice("file:".length)}:${physicalIdentity.birthtime}`;
    return hasSqliteDatabaseSchemaAdmission(state.registry.records.get(key));
  }

  return {
    readSqliteDatabaseWriteRevision,
    readSqliteDatabaseSiblingWriteRevision,
    readSqliteDatabaseCleanClose,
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
  };
}
