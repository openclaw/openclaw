import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { inspectDarwinAcl } from "@openclaw/fs-safe/permissions";
import { resolveStateDir } from "../config/paths.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { openRootFileSync } from "./boundary-file-read.js";
import {
  performClientCredentialOperation,
  type ClientCredentialOperation,
  type ClientCredentialResult,
} from "./client-credential-operations.js";
import { resolveClientCredentialStorePath } from "./client-credential-paths.js";
import {
  admitClientCredentialStore,
  assertMissingClientCredentialStoreReady,
  readClientCredentialAdmission,
} from "./client-credential-readiness.js";
import {
  CLIENT_CREDENTIAL_SCHEMA_SQL,
  CLIENT_CREDENTIAL_SCHEMA_VERSION,
} from "./client-credential-schema.js";
import { hasErrnoCode } from "./errno.js";
import {
  openNodeSqliteDatabase,
  resolveExistingSqliteFileUri,
  resolveReadOnlyShmSqliteFileUri,
} from "./node-sqlite.js";
import { preparePrivateStoreFileSync } from "./private-store-file.js";
import {
  publishSqliteDatabaseAdmission,
  type SqliteDatabaseAdmissionKey,
} from "./sqlite-database-admission.js";
import { isSqliteLockError, sqliteExtendedResultCode } from "./sqlite-error-diagnostics.js";
import { resolveSqliteInspectionSignal } from "./sqlite-readonly-worker-context.js";
import { assertSqliteSchemaContains } from "./sqlite-schema-contract.js";
import {
  runSqliteDeferredTransactionSync,
  runSqliteImmediateTransactionSync,
} from "./sqlite-transaction.js";
import { readSqliteUserVersion, writeSqliteUserVersion } from "./sqlite-user-version.js";
import { readDatabaseIdentityBirthtime, resolveDatabasePathKey } from "./sqlite-worker-identity.js";
import {
  runUpdateSqliteMigration,
  runUpdateSqliteMigrationAsync,
} from "./update-doctor-migration-context.js";
export type {
  ClientTokenRecord,
  ClientSocketRecord,
  ClientTokenKey,
  ClientCredentialOperation,
  ClientCredentialResult,
} from "./client-credential-operations.js";

const retainedPaths = resolveGlobalSingleton(
  Symbol.for("openclaw.clientCredentialCustody"),
  () => new Set<string>(),
);
const admittedFiles = resolveGlobalSingleton(
  Symbol.for("openclaw.clientCredentialAdmittedFiles"),
  () => new Map<string, { identity: string; version: number }>(),
  (files) => files.clear(),
);
export class ClientCredentialBusyError extends Error {
  constructor(message = "Client credential owner is busy.") {
    super(message);
    this.name = "ClientCredentialBusyError";
  }
}
export function isClientCredentialBusyError(error: unknown): boolean {
  return error instanceof ClientCredentialBusyError || isSqliteLockError(error);
}

const schemaAdmission: SqliteDatabaseAdmissionKey<true> = {
  name: "client.credentials.schema-v1",
  schemaDependent: true,
  read: (value) => (value === true ? true : undefined),
};

function assertPrivateAcl(pathname: string): void {
  if (process.platform !== "darwin") {
    return;
  }
  const acl = inspectDarwinAcl(pathname);
  if (acl.kind === "unknown") {
    throw new Error(
      acl.reason === "helper-unavailable"
        ? "Client credential ACL inspection is unavailable. Check that the Node runtime starting the Gateway can load the native ACL helper."
        : "Client credential ACL inspection failed. Check that the user running the Gateway can read the credential directory and file.",
    );
  }
  if (acl.kind !== "none") {
    throw new Error("Client credentials require a private directory and file without ACL entries.");
  }
}

export function hasClientCredentialStoreMigrationWork(
  env: NodeJS.ProcessEnv,
  inspect: (database: DatabaseSync) => boolean,
): boolean {
  const pathname = resolveClientCredentialStorePath(env);
  const directory = path.dirname(pathname);
  const unsafe = (stat: fs.Stats) =>
    (process.getuid !== undefined && stat.uid !== process.getuid()) ||
    (process.platform !== "win32" && (stat.mode & 0o077) !== 0);
  const parent = fs.lstatSync(directory, { throwIfNoEntry: false });
  const file = fs.lstatSync(pathname, { throwIfNoEntry: false });
  if (!parent?.isDirectory() || unsafe(parent) || !file?.isFile() || unsafe(file)) {
    return true;
  }
  try {
    assertPrivateAcl(directory);
    assertPrivateAcl(pathname);
  } catch {
    return true;
  }
  using database = openNodeSqliteDatabase(pathname, { readOnly: true });
  if (
    // sqlite-allow-raw -- Read native journal policy, as custody admission does.
    database.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete" ||
    readSqliteUserVersion(database) !== CLIENT_CREDENTIAL_SCHEMA_VERSION
  ) {
    return true;
  }
  try {
    assertSqliteSchemaContains(database, "Client credentials", CLIENT_CREDENTIAL_SCHEMA_SQL);
  } catch {
    return true;
  }
  return inspect(database);
}

export type ClientCredentialCustody = {
  database: DatabaseSync;
  path: string;
  created: boolean;
  needsMetadataUpgrade: boolean;
  transaction<T>(operation: () => T): T;
  run(operation: ClientCredentialOperation, beforeCommit?: () => void): ClientCredentialResult;
  close(): void;
  [Symbol.dispose](): void;
};

type CredentialAdmissionStep = {
  database: DatabaseSync;
  path: string;
  created: boolean;
  admit(this: void): void;
};

export function openClientCredentialCustody(
  ...args: Parameters<typeof openClientCredentialCustodySteps>
): ClientCredentialCustody | undefined {
  const operation = openClientCredentialCustodySteps(...args);
  let step = operation.next();
  while (!step.done) {
    try {
      step.value.admit();
      step = operation.next();
    } catch (error) {
      step = operation.throw(error);
    }
  }
  return step.value;
}

export async function openClientCredentialCustodyAsync(
  ...args: Parameters<typeof openClientCredentialCustodySteps>
): Promise<ClientCredentialCustody | undefined> {
  resolveSqliteInspectionSignal(getAsyncWorkSignal())?.throwIfAborted();
  const operation = openClientCredentialCustodySteps(...args);
  let step = operation.next();
  while (!step.done) {
    try {
      const admission = step.value;
      await runUpdateSqliteMigrationAsync(admission.database, admission.path, admission.admit, {
        created: admission.created,
        retainExclusive: true,
      });
      step = operation.next();
    } catch (error) {
      step = operation.throw(error);
    }
  }
  return step.value;
}

export function runClientCredentialTransactionAsync<T>(
  owner: ClientCredentialCustody,
  operation: () => T,
): Promise<T> {
  return runUpdateSqliteMigrationAsync(
    owner.database,
    owner.path,
    () => owner.transaction(operation),
    {
      retainExclusive: true,
    },
  );
}

type ClientTransactionKind =
  | ClientCredentialOperation["kind"]
  | "open"
  | "migration"
  | "transaction";

// Only fixed operation names belong in diagnostics, even for malformed worker input.
function transactionLabel(kind: ClientTransactionKind): string {
  switch (kind) {
    case "identity.read":
    case "identity.create":
    case "identity.repair":
    case "token.list":
    case "native.tokens.clear":
    case "native.token.claim":
    case "token.read":
    case "token.replace":
    case "token.remove":
    case "socket.read":
    case "socket.ensure":
    case "open":
    case "migration":
    case "transaction":
      return `client.credentials.${kind}`;
    default:
      return "client.credentials.unknown";
  }
}

function* openClientCredentialCustodySteps(
  env: NodeJS.ProcessEnv,
  options: {
    createIfMissing?: boolean;
    readOnly?: boolean;
    inspect?: boolean;
    migration?: boolean;
    operationKind?: ClientCredentialOperation["kind"];
    timeoutMs?: number;
  } = {},
  execute?: (database: DatabaseSync) => void,
): Generator<CredentialAdmissionStep, ClientCredentialCustody | undefined, void> {
  const readOnly = options.readOnly === true || options.inspect === true;
  const createIfMissing = (options.createIfMissing ?? false) && !readOnly;
  const pathname = resolveClientCredentialStorePath(env);
  const inspect = options.inspect === true;
  const directory = path.dirname(pathname);
  const custodyKey = resolveDatabasePathKey(pathname);
  if (retainedPaths.has(custodyKey)) {
    throw new ClientCredentialBusyError();
  }
  if (options.migration) {
    admittedFiles.delete(custodyKey);
  }
  if (!options.migration && !fs.existsSync(pathname)) {
    assertMissingClientCredentialStoreReady(env);
  }
  const parent = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (
    parent &&
    (!parent.isDirectory() ||
      (process.getuid && parent.uid !== process.getuid()) ||
      (process.platform !== "win32" && (parent.mode & 0o077) !== 0))
  ) {
    throw new Error("Client credential directory is unsafe.");
  }
  if (!parent && !createIfMissing) {
    return undefined;
  }
  if (parent) {
    assertPrivateAcl(directory);
  }
  let created = false;
  if (createIfMissing) {
    created = preparePrivateStoreFileSync(pathname, Boolean(parent));
  }
  const opened = openRootFileSync({
    absolutePath: pathname,
    rootPath: directory,
    boundaryLabel: "client credential store",
    rejectSymlinks: true,
  });
  if (!opened.ok) {
    if (hasErrnoCode(opened.error, "ENOENT") && !createIfMissing) {
      return undefined;
    }
    throw new Error("Client credential store cannot be safely opened.", { cause: opened.error });
  }
  retainedPaths.add(custodyKey);
  let db: DatabaseSync | undefined;
  let closed = false;
  let physicalClose: (() => void) | undefined;
  try {
    const stat = fs.fstatSync(opened.fd, { bigint: true });
    if (
      (process.getuid && stat.uid !== BigInt(process.getuid())) ||
      (process.platform !== "win32" && (stat.mode & 0o077n) !== 0n)
    ) {
      throw new Error("Client credential store owner is unsafe.");
    }
    const identity = `${stat.dev}:${stat.ino}:${readDatabaseIdentityBirthtime(stat)}`;
    assertPrivateAcl(pathname);
    db = inspect
      ? openNodeSqliteDatabase(resolveReadOnlyShmSqliteFileUri(pathname), {
          readOnly: true,
          timeout: options.timeoutMs ?? 5000,
        })
      : openNodeSqliteDatabase(resolveExistingSqliteFileUri(pathname), {
          timeout: options.timeoutMs ?? 5000,
        });
    const database = db;
    if (
      // sqlite-allow-raw -- Read native journal policy before admission.
      db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete"
    ) {
      throw new Error(
        "Client credentials require DELETE journal mode for exclusive owner custody.",
      );
    }
    physicalClose = () => {
      if (!closed) {
        closed = true;
        try {
          database.close();
        } finally {
          fs.closeSync(opened.fd);
          retainedPaths.delete(custodyKey);
        }
      }
    };
    const transaction = <T>(kind: ClientTransactionKind, operation: () => T): T => {
      if (closed) {
        throw new Error("Client credential custody is closed.");
      }
      const diagnostics = {
        databaseLabel: "client-credentials",
        operationLabel: transactionLabel(kind),
      };
      if (inspect) {
        return runSqliteDeferredTransactionSync(database, operation, diagnostics);
      }
      if (readOnly) {
        return runSqliteImmediateTransactionSync(database, operation, diagnostics);
      }
      return runUpdateSqliteMigration(
        database,
        pathname,
        () => runSqliteImmediateTransactionSync(database, operation, diagnostics),
        { retainExclusive: true },
      );
    };
    const openingKind = options.migration
      ? "migration"
      : created
        ? "open"
        : (options.operationKind ?? "open");
    const cached = admittedFiles.get(custodyKey);
    let initialized = false;
    let needsMetadataUpgrade = false;
    yield {
      database,
      path: pathname,
      created,
      admit: () =>
        transaction(openingKind, () => {
          if (!inspect) {
            database.exec("PRAGMA locking_mode=EXCLUSIVE"); // sqlite-allow-raw -- Retain owner custody across operation commits.
          }
          if (
            options.migration ||
            cached?.identity !== identity ||
            cached.version !== CLIENT_CREDENTIAL_SCHEMA_VERSION
          ) {
            const version = readSqliteUserVersion(database);
            if (
              version === 0 &&
              !database.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").get() // sqlite-allow-raw -- Bootstrap only an empty native catalog.
            ) {
              if (!createIfMissing) {
                throw new Error("Client credential store is empty; run openclaw doctor --fix.");
              }
              database.exec(CLIENT_CREDENTIAL_SCHEMA_SQL); // sqlite-allow-raw -- Canonical first-use schema DDL.
              initialized = true;
              writeSqliteUserVersion(database, CLIENT_CREDENTIAL_SCHEMA_VERSION);
            } else {
              if (version !== CLIENT_CREDENTIAL_SCHEMA_VERSION) {
                throw new Error(
                  `Client credentials have unsupported schema version ${String(version)}. Use a compatible OpenClaw version.`,
                );
              }
              assertSqliteSchemaContains(
                database,
                "Client credentials",
                CLIENT_CREDENTIAL_SCHEMA_SQL,
              );
            }
            publishSqliteDatabaseAdmission(database, schemaAdmission, true);
          }
          if (!options.migration) {
            const admission = readClientCredentialAdmission(database);
            const receipt = admitClientCredentialStore(database, env, {
              initialize: initialized,
              readOnly,
              stored: admission.stored,
            });
            needsMetadataUpgrade = receipt.sharedFile !== null && receipt.source === null;
          }
          if (!initialized) {
            execute?.(database);
          }
        }),
    };
    if (initialized && execute) {
      yield {
        database,
        path: pathname,
        created,
        admit: () => transaction(options.operationKind ?? "open", () => execute(database)),
      };
    }
    if (!options.migration) {
      admittedFiles.set(custodyKey, { identity, version: CLIENT_CREDENTIAL_SCHEMA_VERSION });
    }
    return {
      database,
      path: pathname,
      created,
      needsMetadataUpgrade,
      transaction: (operation) => transaction("transaction", operation),
      run(operation, beforeCommit) {
        if (closed) {
          throw new Error("Client credential custody is closed.");
        }
        if (readOnly && isClientCredentialMutation(operation)) {
          throw new Error("Client credential custody is read-only.");
        }
        const run = () => {
          const result = performClientCredentialOperation(
            database,
            operation,
            resolveStateDir(env),
          );
          beforeCommit?.();
          return result;
        };
        return transaction(operation.kind, run);
      },
      close: physicalClose,
      [Symbol.dispose]: physicalClose,
    };
  } catch (error) {
    admittedFiles.delete(custodyKey);
    if (physicalClose) {
      physicalClose();
    } else {
      db?.close();
      fs.closeSync(opened.fd);
      retainedPaths.delete(custodyKey);
    }
    throw error;
  }
}

function clientCredentialOperationCreatesStore(operation: ClientCredentialOperation): boolean {
  return ["identity.create", "identity.repair", "token.replace", "socket.ensure"].includes(
    operation.kind,
  );
}

export function isClientCredentialMutation(operation: ClientCredentialOperation): boolean {
  return !["identity.read", "token.read", "token.list", "socket.read"].includes(operation.kind);
}

export function runClientCredentialOperation(
  env: NodeJS.ProcessEnv,
  operation: ClientCredentialOperation,
  options: { beforeCommit?: () => void; readOnly?: boolean; inspect?: boolean } = {},
): ClientCredentialResult {
  if ((options.readOnly || options.inspect) && isClientCredentialMutation(operation)) {
    throw new Error("Client credential custody is read-only.");
  }
  let result!: ClientCredentialResult;
  try {
    using owner = openClientCredentialCustody(
      env,
      {
        createIfMissing: clientCredentialOperationCreatesStore(operation),
        operationKind: operation.kind,
        readOnly: options.readOnly,
        inspect: options.inspect,
      },
      (database) => {
        result = performClientCredentialOperation(database, operation, resolveStateDir(env));
        options.beforeCommit?.();
      },
    );
    return owner ? result : missingClientCredentialResult(env, operation);
  } catch (error) {
    if (options.inspect && sqliteExtendedResultCode(error) === 776) {
      return runClientCredentialOperation(env, operation, {
        beforeCommit: options.beforeCommit,
        readOnly: true,
      });
    }
    throw error;
  }
}

export async function runClientCredentialOperationForDoctor(
  env: NodeJS.ProcessEnv,
  operation: ClientCredentialOperation,
  options: { beforeCommit?: () => void; readOnly?: boolean } = {},
): Promise<ClientCredentialResult> {
  if (options.readOnly && isClientCredentialMutation(operation)) {
    throw new Error("Client credential custody is read-only.");
  }
  let result!: ClientCredentialResult;
  using owner = await openClientCredentialCustodyAsync(
    env,
    {
      createIfMissing: clientCredentialOperationCreatesStore(operation),
      operationKind: operation.kind,
      readOnly: options.readOnly,
    },
    (database) => {
      result = performClientCredentialOperation(database, operation, resolveStateDir(env));
      options.beforeCommit?.();
    },
  );
  return owner ? result : missingClientCredentialResult(env, operation);
}

function missingClientCredentialResult(
  env: NodeJS.ProcessEnv,
  operation: ClientCredentialOperation,
): ClientCredentialResult {
  assertMissingClientCredentialStoreReady(env);
  switch (operation.kind) {
    case "identity.read":
      return { kind: "identity", identity: null };
    case "token.read":
      return { kind: "token", token: null };
    case "token.list":
      return { kind: "tokens", tokens: [], nextRole: null };
    case "socket.read":
      return { kind: "socket", socket: null };
    case "native.tokens.clear":
      return { kind: "cleared", count: 0 };
    default:
      return { kind: "changed", changed: false };
  }
}
