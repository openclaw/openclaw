import { sql } from "kysely";
import { getPostgresPhysicalFacts } from "../../infra/database-engine/physical-facts.js";
import { registerNodeSqliteDisposeCallback } from "../../infra/kysely-sync-cache-state.js";
import {
  createSqliteQueryCache,
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
  prepareSqliteQueryTakeFirstSync,
} from "../../infra/kysely-sync.js";
import {
  isPostgresSqlConnection,
  sqlPublicationAnchor,
  type EngineConnection,
} from "../../infra/sql-connection.js";
import {
  getSqliteDatabaseAdmission,
  readSqliteDatabaseWriteRevision,
  publishSqliteDatabaseAdmission,
  revokeSqliteDatabaseAdmissions,
  type SqliteDatabaseAdmissionKey,
} from "../../infra/sqlite-database-admission.js";
import {
  hasSqlitePostCommitScope,
  stageSqliteTransactionState,
  withSqlitePostCommitPublications,
} from "../../infra/sqlite-post-commit.js";
import {
  getAdmittedSqliteSchemaFacts,
  getSqliteReadScopeRevision,
  type SqliteReadScopeRevision,
} from "../../infra/sqlite-schema-facts.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import { readSqliteUserVersion } from "../../infra/sqlite-user-version.js";
import { normalizeMainKey } from "../../routing/session-key.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import {
  hasOpenClawAgentCanonicalValidationReceiptColumn,
  loadOpenClawAgentCanonicalValidationReceipt,
} from "../../state/openclaw-agent-canonical-validation-receipt.js";
import { assertCanonicalSessionValidationSchema } from "../../state/openclaw-agent-canonical-validation-schema.js";
import { CANONICAL_SESSION_VALIDATION_SCHEMA_VERSION } from "../../state/openclaw-agent-db-contract.js";
import {
  findOpenClawAgentDatabaseIdentity,
  isOpenClawAgentDatabasePathCurrent,
  isOpenClawAgentDatabasePathCurrentAsync,
} from "../../state/openclaw-agent-db-identity.js";
import {
  adoptOpenClawAgentDatabaseValidation,
  getOpenClawAgentDatabaseValidation,
  type OpenClawAgentDatabaseValidation,
  hasOpenClawAgentCanonicalValidation,
  invalidateOpenClawAgentCanonicalValidation,
  markOpenClawAgentCanonicalValidation,
} from "../../state/openclaw-agent-db-validation-cache.js";
import type { DB as OpenClawAgentKyselyDatabase } from "../../state/openclaw-agent-db.generated.js";
import {
  hasSqliteSessionOwnerColumns,
  projectSqliteSessionOwner,
} from "./session-accessor.sqlite-owner-projection.js";
import { SessionCanonicalKeyMigrationRequiredError } from "./session-canonical-key-error.js";
import {
  assertCanonicalSessionKeyWrite,
  validateCanonicalSessionRowEntry,
} from "./session-canonical-row.js";
import { parseCanonicalSqliteSessionEntry } from "./session-entry-json.js";
import { attachSessionEntrySnapshots } from "./session-entry-snapshot-values.js";
import { sessionEntrySnapshotColumns } from "./session-entry-snapshots.js";
import { collectSessionEntryLookupKeys, normalizeStoreSessionKey } from "./store-entry.js";
import type { SessionEntry } from "./types.js";

export { canonicalSessionKeyMigrationRequiredError } from "./session-canonical-row.js";

type CanonicalSessionDatabase = Pick<
  OpenClawAgentKyselyDatabase,
  | "session_key_contract"
  | "session_nodes"
  | "session_windows"
  | "session_canonical_validation_pending"
>;
const mainKeyReader = createSqliteQueryCache((db) =>
  prepareSqliteQueryTakeFirstSync<void, { main_key: string }>(db, () =>
    getNodeSqliteKysely<CanonicalSessionDatabase>(db)
      .selectFrom("session_key_contract")
      .select("main_key")
      .where("id", "=", 1),
  ),
);
const startupContractReader = createSqliteQueryCache((db) =>
  prepareSqliteQueryTakeFirstSync<void, { main_key: string; canonical_ready: string | null }>(
    db,
    () =>
      getNodeSqliteKysely<CanonicalSessionDatabase>(db)
        .selectFrom("session_key_contract")
        .select(["main_key", "canonical_ready"])
        .where("id", "=", 1),
  ),
);
const mainKeyAdmission = {
  name: "canonical-session-main-key",
  read(value: unknown): string | undefined {
    return typeof value === "string" ? value : undefined;
  },
};
const mainKeyPublication: SqliteDatabaseAdmissionKey<string> = {
  ...mainKeyAdmission,
  name: "canonical-session-main-key-write",
  writer: "host",
};

type ReaderAdmission = {
  mainKey: string;
  canonicalReady: boolean;
  physicalValidation?: OpenClawAgentDatabaseValidation;
};
type ReaderAdmissionCell = {
  proof?: ReaderAdmission;
  policy?: { revision: SqliteReadScopeRevision; stored: string | null };
  pendingMainKey?: { mainKey: string };
  committed: boolean;
  continuations: Set<SharedArrayBuffer>;
  /** Negative read admission is quarantined by key and bounded to one write revision. */
  invalidReadRows?: {
    revision: number | undefined;
    keys: readonly string[];
    errors?: ReadonlyMap<string, SessionCanonicalKeyMigrationRequiredError>;
  };
};
const readerAdmissions = resolveGlobalSingleton(
  Symbol.for("openclaw.canonicalSessionReaderAdmissions"),
  () => new WeakMap<EngineConnection, ReaderAdmissionCell>(),
);
export type CanonicalSessionReaderContinuation = {
  agentId: string;
  identity: string;
  birthtime: string | undefined;
  mainKey: string;
  canonicalReady: boolean;
  validation: OpenClawAgentDatabaseValidation;
  live: SharedArrayBuffer;
};
type CanonicalReadScope = {
  database: EngineConnection;
  snapshotRequired?: Error;
  continuation?: CanonicalSessionReaderContinuation;
  usedContinuation?: boolean;
};
const canonicalReadScope = resolveGlobalSingleton<{ current?: CanonicalReadScope }>(
  Symbol.for("openclaw.canonicalSessionReadScope"),
  () => ({}),
);

function requireCanonicalReadSnapshot(scope: CanonicalReadScope): never {
  scope.snapshotRequired ??= new Error("Canonical session read requires an admission snapshot");
  throw scope.snapshotRequired;
}

/** Only first admission needs a shared snapshot; warm materialized reads keep their existing cost. */
export function readWithCanonicalSessionAdmission<T>(
  database: { db: EngineConnection },
  read: () => T,
): T {
  if (database.db.isTransaction) {
    return read();
  }
  const previous = canonicalReadScope.current;
  const scope: CanonicalReadScope = { database: database.db };
  canonicalReadScope.current = scope;
  try {
    return read();
  } catch (error) {
    if (scope.snapshotRequired === undefined || error !== scope.snapshotRequired) {
      throw error;
    }
  } finally {
    canonicalReadScope.current = previous;
  }
  // The actual guard requested admission before validation or publication. Retry
  // the materialized read under one snapshot, including policy/receipt changes.
  return withSqlitePostCommitPublications(sqlPublicationAnchor(database.db), () =>
    runSqliteReadSnapshotSync(database.db, read),
  );
}

function getReaderAdmissionCell(database: EngineConnection): ReaderAdmissionCell {
  let cell = readerAdmissions.get(database);
  if (!cell) {
    cell = { committed: false, continuations: new Set() };
    readerAdmissions.set(database, cell);
    const owned = cell;
    const unregister = registerNodeSqliteDisposeCallback(sqlPublicationAnchor(database), () => {
      revokeReaderContinuations(owned);
      readerAdmissions.delete(database);
      unregister();
    });
  }
  return cell;
}

function rememberReaderAdmission(database: EngineConnection, proof: ReaderAdmission): void {
  const owned = getReaderAdmissionCell(database);
  const previous = owned.proof;
  const previouslyCommitted = owned.committed;
  if (database.isTransaction) {
    const staged = stageSqliteTransactionState(sqlPublicationAnchor(database), {
      stage: () => {
        revokeReaderContinuations(owned);
        owned.proof = proof;
        owned.committed = false;
      },
      rollback: () => {
        if (readerAdmissions.get(database) === owned && owned.proof === proof) {
          revokeReaderContinuations(owned);
          owned.proof = previous;
          owned.committed = previouslyCommitted;
        }
      },
      commit: () => {
        if (readerAdmissions.get(database) === owned && owned.proof === proof) {
          owned.committed = true;
        }
      },
    });
    if (!staged) {
      // Without a transaction owner, neither commit nor rollback can retain this admission.
      revokeReaderContinuations(owned);
      owned.proof = undefined;
      owned.committed = false;
    }
  } else {
    revokeReaderContinuations(owned);
    owned.proof = proof;
    owned.committed = true;
  }
}

function revokeReaderContinuations(cell: ReaderAdmissionCell): void {
  for (const live of cell.continuations) {
    Atomics.store(new Int32Array(live), 0, 0);
  }
  cell.continuations.clear();
}

function isReaderContinuationLive(receipt: CanonicalSessionReaderContinuation): boolean {
  return (
    Atomics.load(new Int32Array(receipt.live), 0) === 1 &&
    Atomics.load(new Int32Array(receipt.validation.valid), 0) === 1 &&
    (Atomics.load(new Int32Array(receipt.validation.canonicalReady), 0) === 1) ===
      receipt.canonicalReady
  );
}

function matchesReaderContinuationIdentity(
  database: { agentId: string; db: EngineConnection; path?: string },
  receipt: CanonicalSessionReaderContinuation,
): boolean {
  const identity = findOpenClawAgentDatabaseIdentity(database);
  return (
    database.db.isOpen &&
    database.agentId === receipt.agentId &&
    identity?.identity === receipt.identity &&
    identity.birthtime === receipt.birthtime &&
    receipt.validation.agentId === receipt.agentId &&
    receipt.validation.identity === receipt.identity &&
    isReaderContinuationLive(receipt)
  );
}

function matchesReaderContinuationDatabase(
  database: { agentId: string; db: EngineConnection; path?: string },
  receipt: CanonicalSessionReaderContinuation,
): boolean {
  const identity = findOpenClawAgentDatabaseIdentity(database);
  return (
    identity !== undefined &&
    matchesReaderContinuationIdentity(database, receipt) &&
    isOpenClawAgentDatabasePathCurrent({
      db: database.db,
      path: database.path ?? identity.filename,
    })
  );
}

/** Borrow only existing committed admission; capture never opens or queries SQLite. */
function captureCanonicalSessionReaderAdmission(
  database: {
    agentId: string;
    db: EngineConnection;
    path: string;
  },
  pathCheck: "sync" | "async",
):
  | { receipt: CanonicalSessionReaderContinuation; assertCurrent: () => void; release: () => void }
  | undefined {
  const cell = readerAdmissions.get(database.db);
  const proof = cell?.proof;
  if (!database.db.isOpen || database.db.isTransaction || !cell?.committed || !proof) {
    return undefined;
  }
  const validation = getOpenClawAgentDatabaseValidation(database);
  const identity = findOpenClawAgentDatabaseIdentity(database);
  if (
    !validation ||
    validation !== proof.physicalValidation ||
    typeof identity?.identity !== "string"
  ) {
    return undefined;
  }
  const receipt: CanonicalSessionReaderContinuation = {
    agentId: database.agentId,
    identity: identity.identity,
    birthtime: identity.birthtime,
    mainKey: proof.mainKey,
    canonicalReady: proof.canonicalReady,
    validation,
    live: new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
  };
  Atomics.store(new Int32Array(receipt.live), 0, 1);
  const isCurrent = () =>
    database.db.isOpen &&
    !database.db.isTransaction &&
    readerAdmissions.get(database.db) === cell &&
    cell.proof === proof &&
    cell.committed &&
    getOpenClawAgentDatabaseValidation(database) === validation &&
    matchesReaderContinuationIdentity(database, receipt) &&
    (pathCheck === "async" || isOpenClawAgentDatabasePathCurrent(database));
  if (!isCurrent()) {
    return undefined;
  }
  cell.continuations.add(receipt.live);
  return {
    receipt,
    assertCurrent: () => {
      if (!isCurrent()) {
        throw new Error("Canonical session reader continuation is no longer current");
      }
    },
    release: () => {
      Atomics.store(new Int32Array(receipt.live), 0, 0);
      cell.continuations.delete(receipt.live);
    },
  };
}

/** Synchronous native consumers keep the physical comparison at their immediate boundary. */
export function captureCanonicalSessionReaderContinuation(
  database: Parameters<typeof captureCanonicalSessionReaderAdmission>[0],
) {
  return captureCanonicalSessionReaderAdmission(database, "sync");
}

/** Capture admission before yielding; recheck the same logical owner after each physical lookup. */
export async function prepareCanonicalSessionReaderContinuation(
  database: Parameters<typeof captureCanonicalSessionReaderAdmission>[0],
) {
  const owner = captureCanonicalSessionReaderAdmission(database, "async");
  if (!owner) {
    return undefined;
  }
  const prepareCurrent = async () => {
    owner.assertCurrent();
    if (!(await isOpenClawAgentDatabasePathCurrentAsync(database))) {
      throw new Error("Canonical session reader continuation is no longer current");
    }
    owner.assertCurrent();
  };
  try {
    if (!(await isOpenClawAgentDatabasePathCurrentAsync(database))) {
      owner.release();
      return undefined;
    }
    owner.assertCurrent();
    return { ...owner, prepareCurrent };
  } catch (error) {
    owner.release();
    throw error;
  }
}

/** Continue one retained reader without admitting unrelated reads on a pooled handle. */
export function readWithCanonicalSessionReaderContinuation<T>(
  database: { agentId: string; db: EngineConnection; path?: string },
  receipt: CanonicalSessionReaderContinuation | undefined,
  read: () => T,
): T {
  const identity = findOpenClawAgentDatabaseIdentity(database);
  if (
    !receipt ||
    database.db.isTransaction ||
    !identity ||
    !matchesReaderContinuationDatabase(database, receipt) ||
    !adoptOpenClawAgentDatabaseValidation(
      { ...database, path: database.path ?? identity.filename },
      receipt.validation,
    )
  ) {
    return readWithCanonicalSessionAdmission(database, read);
  }
  const scope: CanonicalReadScope = { database: database.db, continuation: receipt };
  const assertCurrent = () => {
    if (scope.usedContinuation && !matchesReaderContinuationDatabase(database, receipt)) {
      throw new Error("Canonical session reader continuation is no longer current");
    }
  };
  const value = withSqlitePostCommitPublications(sqlPublicationAnchor(database.db), () =>
    runSqliteReadSnapshotSync(database.db, () => {
      const previous = canonicalReadScope.current;
      canonicalReadScope.current = scope;
      try {
        const result = read();
        assertCurrent();
        return result;
      } finally {
        canonicalReadScope.current = previous;
      }
    }),
  );
  assertCurrent();
  return value;
}

type CanonicalSessionMetadata = {
  entries: Map<string, SessionEntry>;
  keys: string[];
};

export type ValidatedSessionMetadata = CanonicalSessionMetadata & {
  writeRevision: number | undefined;
};

export function readCanonicalSessionMainKey(database: { db: EngineConnection }): string {
  return normalizeMainKey(readStoredCanonicalSessionMainKey(database) ?? undefined);
}

/** Startup also loads canonical proof; historical readers keep the main-key projection. */
export function readStoredCanonicalSessionMainKey(
  database: { db: EngineConnection },
  startupAgentId?: string,
): string | null {
  const pending = readerAdmissions.get(database.db)?.pendingMainKey;
  if (database.db.isTransaction && pending !== undefined) {
    return pending.mainKey;
  }
  const published = getSqliteDatabaseAdmission(database.db, mainKeyPublication);
  if (published !== undefined) {
    return published;
  }
  const admitted = getSqliteDatabaseAdmission(database.db, mainKeyAdmission);
  if (admitted !== undefined) {
    return getSqliteDatabaseAdmission(database.db, mainKeyPublication) ?? admitted;
  }
  const revision = getSqliteReadScopeRevision(database.db);
  const admission = revision
    ? getReaderAdmissionCell(database.db)
    : readerAdmissions.get(database.db);
  const policy = admission?.policy;
  if (revision && policy?.revision === revision) {
    return policy.stored;
  }
  let stored: string | null;
  if (
    startupAgentId !== undefined &&
    hasOpenClawAgentCanonicalValidationReceiptColumn(database.db)
  ) {
    const contract = startupContractReader(database.db)();
    loadOpenClawAgentCanonicalValidationReceipt(
      { db: database.db, agentId: startupAgentId },
      { canonicalReady: contract?.canonical_ready ?? null },
    );
    stored = contract?.main_key ?? null;
  } else {
    stored = mainKeyReader(database.db)()?.main_key ?? null;
  }
  // Schema repair can seed a missing row; only existing policy survives unrelated DDL.
  if (stored !== null) {
    publishSqliteDatabaseAdmission(database.db, mainKeyAdmission, stored);
  }
  // A reader that finished after a config commit cannot replace its postimage.
  const committed = getSqliteDatabaseAdmission(database.db, mainKeyPublication);
  if (committed !== undefined) {
    return committed;
  }
  if (admission) {
    admission.policy =
      revision && getSqliteReadScopeRevision(database.db) === revision
        ? { revision, stored }
        : undefined;
  }
  return stored;
}

/** Query shape shared by complete inventories and bounded canonical validation. */
export function canonicalSessionValidationQuery(
  database: { db: EngineConnection },
  options: { metadata?: boolean } = {},
) {
  return getNodeSqliteKysely<CanonicalSessionDatabase>(database.db)
    .selectFrom("session_nodes")
    .leftJoin("session_windows as retained_window", (join) =>
      join
        .onRef("retained_window.session_id", "=", "session_nodes.current_session_id")
        .onRef("retained_window.session_key", "=", "session_nodes.session_key"),
    )
    .select([
      "session_nodes.session_key",
      "session_nodes.current_session_id",
      "session_nodes.entry_valid",
      "session_nodes.entry_json",
      "session_nodes.fork_source_session_key",
      "session_nodes.parent_session_key",
      "session_nodes.spawned_by",
      "retained_window.session_id as retained_window_id",
    ])
    .$if(Boolean(options.metadata), (query) => query.select("session_nodes.updated_at"))
    .$if(Boolean(options.metadata) && hasSqliteSessionOwnerColumns(database.db), (query) =>
      query.select([
        "session_nodes.owner_actor_type",
        "session_nodes.owner_actor_id",
        "session_nodes.owner_assigned_by_type",
        "session_nodes.owner_assigned_by_id",
        "session_nodes.owner_assigned_at",
      ]),
    )
    .orderBy("session_nodes.session_key");
}

/** Older supported maintenance readers keep their existing full-validation path. */
export function hasCanonicalSessionValidationProjection(database: {
  db: EngineConnection;
}): boolean {
  if (isPostgresSqlConnection(database.db)) {
    return (
      (getPostgresPhysicalFacts(database.db)?.version ?? 0) >=
      CANONICAL_SESSION_VALIDATION_SCHEMA_VERSION
    );
  }
  const version =
    getAdmittedSqliteSchemaFacts(database.db)?.userVersion ?? readSqliteUserVersion(database.db);
  if (version < CANONICAL_SESSION_VALIDATION_SCHEMA_VERSION) {
    return false;
  }
  assertCanonicalSessionValidationSchema(database.db);
  return true;
}

export type CanonicalSessionScanOptions = {
  /**
   * Admission mode stays strict unless a read caller explicitly owns quarantine of
   * malformed rows. When provided, the callback receives each invalid row and the scan
   * continues; otherwise the first invalid row refuses the inventory as before.
   */
  onInvalidRow?: (sessionKey: string, error: SessionCanonicalKeyMigrationRequiredError) => void;
  /** Valid but not yet certified rows prevent the scan from publishing canonical readiness. */
  onUncertifiedRow?: (sessionKey: string) => void;
  /** Read admission accepts parseable uncertified rows; certification keeps admission mode. */
  validationMode?: "admission" | "read";
};

export type CanonicalSessionReadAdmission = {
  invalidSessionKeys: readonly string[];
  invalidSessionErrors?: ReadonlyMap<string, SessionCanonicalKeyMigrationRequiredError>;
  metadata?: ValidatedSessionMetadata;
};

/**
 * A malformed row only blocks reads whose logical key it can impersonate.
 * Normalized equality preserves the duplicate/alias refusal while unrelated keys proceed.
 */
export function canonicalSessionInvalidSiblingError(
  invalidSessionKeys: readonly string[],
  requestedSessionKeys: readonly string[],
  errors?: ReadonlyMap<string, SessionCanonicalKeyMigrationRequiredError>,
): SessionCanonicalKeyMigrationRequiredError | undefined {
  if (invalidSessionKeys.length === 0 || requestedSessionKeys.length === 0) {
    return undefined;
  }
  const requested = new Set(
    requestedSessionKeys.flatMap(collectSessionEntryLookupKeys).map(normalizeStoreSessionKey),
  );
  for (const invalidKey of invalidSessionKeys) {
    if (!requested.has(normalizeStoreSessionKey(invalidKey))) {
      continue;
    }
    return (
      errors?.get(invalidKey) ??
      new SessionCanonicalKeyMigrationRequiredError(
        `invalid persisted session row requires repair for ${invalidKey}`,
      )
    );
  }
  return undefined;
}

export function scanCanonicalSqliteSessionEntries(
  database: { agentId: string; db: EngineConnection; path?: string },
  visit?: (summary: { entry: SessionEntry; sessionKey: string }) => void,
  metadata?: CanonicalSessionMetadata,
  options: CanonicalSessionScanOptions = {},
): number {
  // Doctor visitors and full inventories retain complete validation and source JSON semantics.
  let count = 0;
  for (const row of iterateSqliteQuerySync(
    database.db,
    canonicalSessionValidationQuery(database, {
      metadata: Boolean(metadata),
    })
      .$if(!metadata, (query) => query.select("session_nodes.updated_at"))
      .$if(Boolean(visit), (query) => query.select(sessionEntrySnapshotColumns)),
  )) {
    let entry: SessionEntry | undefined;
    try {
      const validationMode = options.validationMode ?? "admission";
      const readUncertified = validationMode === "read" && row.entry_valid === 0;
      const decodable = row.entry_valid === 1 || readUncertified;
      entry = validateCanonicalSessionRowEntry(
        row,
        decodable
          ? parseCanonicalSqliteSessionEntry({
              entry_json: row.entry_json,
              current_session_id: row.current_session_id,
              ...(readUncertified ? { updated_at: row.updated_at } : {}),
            })
          : null,
        validationMode,
      );
    } catch (error) {
      if (!(error instanceof SessionCanonicalKeyMigrationRequiredError) || !options.onInvalidRow) {
        throw error;
      }
      options.onInvalidRow(row.session_key, error);
      continue;
    }
    // Retained windows have no entry, but their keys remain part of a listing snapshot.
    metadata?.keys.push(row.session_key);
    if (
      options.onUncertifiedRow &&
      row.entry_valid !== 1 &&
      !(
        row.entry_json === "{}" &&
        row.entry_valid === -1 &&
        row.retained_window_id === row.current_session_id
      )
    ) {
      options.onUncertifiedRow(row.session_key);
    }
    if (!entry) {
      continue;
    }
    if (metadata && entry.updatedAt === row.updated_at) {
      // Raw repair rows can retain unsplit snapshots; metadata views still omit them.
      const {
        sessionDiffBaseline: _baseline,
        skillsSnapshot: _skills,
        systemPromptReport: _report,
        ...listEntry
      } = entry;
      metadata.entries.set(row.session_key, projectSqliteSessionOwner(listEntry, row));
    }
    if (visit) {
      visit({ entry: attachSessionEntrySnapshots(entry, row), sessionKey: row.session_key });
    }
    count += 1;
  }
  return count;
}

/** Validate the root's database and key together within its synchronous writer transaction. */
export function assertCanonicalSqliteSessionRootWrite(
  database: { agentId: string; db: EngineConnection },
  sessionKey: string,
): void {
  assertCanonicalSqliteSessionKeysCurrent(database);
  assertCanonicalSessionKeyWrite(sessionKey);
}

/**
 * Read admission quarantines malformed rows instead of refusing an entire store.
 *
 * Canonical writers still call the strict admission below. Read callers that need a
 * specific row validate that row through `validateCanonicalSessionRowEntry(..., "read")`,
 * so the failure stays scoped to requests that actually read the malformed key.
 */
export function admitCanonicalSqliteSessionRead(
  database: { agentId: string; db: EngineConnection; path?: string },
  options: { collectMetadata?: boolean } = {},
): CanonicalSessionReadAdmission {
  const readScope = canonicalReadScope.current;
  const storedMainKey = readCanonicalSessionMainKey(database);
  const identity = findOpenClawAgentDatabaseIdentity(database);
  const pathname = database.path ?? identity?.filename;
  const physicalValidation = pathname
    ? getOpenClawAgentDatabaseValidation({ ...database, path: pathname })
    : undefined;
  const canonicalReady = hasOpenClawAgentCanonicalValidation(database);
  const continuation = readScope?.database === database.db ? readScope.continuation : undefined;
  if (
    readScope &&
    continuation &&
    physicalValidation &&
    continuation.mainKey === storedMainKey &&
    continuation.canonicalReady === canonicalReady &&
    matchesReaderContinuationDatabase(database, continuation)
  ) {
    readScope.usedContinuation = true;
    if (canonicalReady) {
      return { invalidSessionKeys: [] };
    }
  }
  const remember = () =>
    rememberReaderAdmission(database.db, {
      mainKey: storedMainKey,
      physicalValidation,
      canonicalReady: hasOpenClawAgentCanonicalValidation(database),
    });
  if (canonicalReady) {
    remember();
    return { invalidSessionKeys: [] };
  }
  const writeRevision = readSqliteDatabaseWriteRevision(database.db);
  const cached = readerAdmissions.get(database.db)?.invalidReadRows;
  if (cached && cached.revision === writeRevision) {
    return {
      invalidSessionKeys: cached.keys,
      ...(cached.errors ? { invalidSessionErrors: cached.errors } : {}),
    };
  }
  const invalidSessionKeys: string[] = [];
  const invalidSessionErrors = new Map<string, SessionCanonicalKeyMigrationRequiredError>();
  let uncertifiedRows = 0;
  const metadata: ValidatedSessionMetadata | undefined = options.collectMetadata
    ? { writeRevision: readSqliteDatabaseWriteRevision(database.db), entries: new Map(), keys: [] }
    : undefined;
  scanCanonicalSqliteSessionEntries(database, undefined, metadata, {
    validationMode: "read",
    onInvalidRow: (sessionKey, error) => {
      invalidSessionKeys.push(sessionKey);
      invalidSessionErrors.set(sessionKey, error);
    },
    onUncertifiedRow: () => {
      uncertifiedRows += 1;
    },
  });
  if (invalidSessionKeys.length === 0 && uncertifiedRows === 0) {
    markOpenClawAgentCanonicalValidation(database);
    remember();
  } else if (invalidSessionKeys.length > 0 && writeRevision !== undefined) {
    const cell = getReaderAdmissionCell(database.db);
    cell.invalidReadRows = {
      revision: writeRevision,
      keys: invalidSessionKeys,
      ...(invalidSessionErrors.size > 0 ? { errors: invalidSessionErrors } : {}),
    };
  }
  return {
    invalidSessionKeys,
    ...(invalidSessionErrors.size > 0 ? { invalidSessionErrors } : {}),
    ...(metadata ? { metadata } : {}),
  };
}

export function assertCanonicalSqliteSessionKeysCurrent(
  database: { agentId: string; db: EngineConnection; path?: string },
  collectMetadata = false,
): ValidatedSessionMetadata | undefined {
  const readScope = canonicalReadScope.current;
  const identity = findOpenClawAgentDatabaseIdentity(database);
  const pathname = database.path ?? identity?.filename;
  const physicalValidation = pathname
    ? getOpenClawAgentDatabaseValidation({ ...database, path: pathname })
    : undefined;
  if (
    physicalValidation &&
    readScope?.database === database.db &&
    !database.db.isTransaction &&
    !readerAdmissions.get(database.db)?.proof
  ) {
    requireCanonicalReadSnapshot(readScope);
  }
  const incremental = hasCanonicalSessionValidationProjection(database);
  const storedMainKey = readCanonicalSessionMainKey(database);
  const canonicalReady = hasOpenClawAgentCanonicalValidation(database);
  const continuation = readScope?.database === database.db ? readScope.continuation : undefined;
  if (
    readScope &&
    continuation &&
    physicalValidation &&
    continuation.mainKey === storedMainKey &&
    continuation.canonicalReady === canonicalReady &&
    matchesReaderContinuationDatabase(database, continuation)
  ) {
    readScope.usedContinuation = true;
    return undefined;
  }
  const admitted = readerAdmissions.get(database.db)?.proof;
  // Preserve admitted-reader parsing for raw metadata edits; new handles and
  // policy/owner changes must cross canonical admission again. Rows are never cached here.
  if (
    admitted?.mainKey === storedMainKey &&
    admitted.physicalValidation === physicalValidation &&
    admitted.canonicalReady === canonicalReady
  ) {
    return undefined;
  }
  if (readScope?.database === database.db && !database.db.isTransaction) {
    requireCanonicalReadSnapshot(readScope);
  }
  const remember = () =>
    rememberReaderAdmission(database.db, {
      mainKey: storedMainKey,
      physicalValidation,
      canonicalReady: hasOpenClawAgentCanonicalValidation(database),
    });
  if (incremental) {
    // Canonical writers preserve readiness; offline imports revoke the shared proof.
    if (canonicalReady) {
      remember();
      return undefined;
    }
  }
  // A list already needs the whole inventory; hand its parsed rows through once.
  const metadata: ValidatedSessionMetadata | undefined = collectMetadata
    ? { writeRevision: readSqliteDatabaseWriteRevision(database.db), entries: new Map(), keys: [] }
    : undefined;
  scanCanonicalSqliteSessionEntries(database, undefined, metadata);
  if (incremental) {
    markOpenClawAgentCanonicalValidation(database);
  }
  remember();
  return metadata;
}

/** Offline imports and repairs queue unvalidated rows before releasing their custody. */
export function markCanonicalSessionValidationPending(
  database: { agentId: string; db: EngineConnection },
  sessionKeys?: readonly string[],
): void {
  const db = getNodeSqliteKysely<CanonicalSessionDatabase>(database.db);
  const insert = db.insertInto("session_canonical_validation_pending").columns(["session_key"]);
  const pending = sessionKeys
    ? insert.values(sessionKeys.map((session_key) => ({ session_key })))
    : insert.expression(db.selectFrom("session_nodes").select("session_key").where(sql.lit(true)));
  executeSqliteQuerySync(
    database.db,
    pending.onConflict((conflict) => conflict.column("session_key").doNothing()),
  );
  invalidateOpenClawAgentCanonicalValidation(database);
}

export function setCanonicalSqliteSessionMainKey(
  database: { agentId: string; db: EngineConnection },
  mainKey: string | undefined,
): void {
  if (database.db.isTransaction && !hasSqlitePostCommitScope(sqlPublicationAnchor(database.db))) {
    throw new Error("Canonical main-key changes require managed transaction publication");
  }
  const canonicalMainKey = normalizeMainKey(mainKey);
  if (readStoredCanonicalSessionMainKey(database) === canonicalMainKey) {
    return;
  }
  const db = getNodeSqliteKysely<CanonicalSessionDatabase>(database.db);
  markCanonicalSessionValidationPending(database);
  executeSqliteQuerySync(
    database.db,
    db
      .insertInto("session_key_contract")
      .values({ id: 1, main_key: canonicalMainKey, updated_at: Date.now() })
      .onConflict((conflict) =>
        conflict.column("id").doUpdateSet({
          main_key: canonicalMainKey,
          updated_at: Date.now(),
        }),
      ),
  );
  const admission = getReaderAdmissionCell(database.db);
  revokeReaderContinuations(admission);
  admission.proof = undefined;
  admission.committed = false;
  const previous = admission.pendingMainKey;
  const pending = { mainKey: canonicalMainKey };
  const publish = () =>
    publishSqliteDatabaseAdmission(database.db, mainKeyPublication, canonicalMainKey);
  const invalidate = () => {
    admission.pendingMainKey = undefined;
    admission.policy = undefined;
    revokeReaderContinuations(admission);
    admission.proof = undefined;
    admission.committed = false;
    revokeSqliteDatabaseAdmissions(sqlPublicationAnchor(database.db));
  };
  if (
    !database.db.isTransaction ||
    !stageSqliteTransactionState(sqlPublicationAnchor(database.db), {
      stage: () => {
        admission.pendingMainKey = pending;
      },
      rollback: () => {
        admission.pendingMainKey = previous;
      },
      commit: () => {
        if (admission.pendingMainKey === pending) {
          publish();
          admission.pendingMainKey = undefined;
        }
      },
      invalidate,
    })
  ) {
    try {
      publish();
    } catch (error) {
      invalidate();
      throw error;
    }
  }
}
