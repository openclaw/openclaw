import { AsyncLocalStorage } from "node:async_hooks";
import { isProxy } from "node:util/types";
import {
  coerceErrorMessage,
  collectNestedErrorCandidates,
  extractErrorCode,
} from "@openclaw/normalization-core/error-coercion";
import { asOptionalObjectRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { StateDatabaseAccessError } from "./gateway-state-owner-errors.js";
import { POSTGRES_QUERY_CANCELED_ERROR_NAME } from "./postgres-sync/protocol.js";
import {
  hasSqliteWorkerErrorCode,
  hasSqliteWorkerOutcomeUnknown,
  isSqliteWorkerError,
} from "./sqlite-worker-error.js";

const STORAGE_ERRORS = [
  ["SQLITE_BUSY", "database is locked", 5],
  ["SQLITE_LOCKED", "database table is locked", 6],
  ["SQLITE_READONLY", "attempt to write a readonly database", 8],
  ["SQLITE_IOERR", "disk I/O error", 10],
  ["SQLITE_IOERR", "unable to open database file", 14],
  ["SQLITE_FULL", "database or disk is full", 13],
  ["transcript_writer_fenced", "session writer claim changed before transcript persistence", -1],
  [
    "session_actor_reconciliation",
    "Session actor requires reconciliation before another command",
    -2,
  ],
] as const;
export type GatewayStorageFailure =
  | (typeof STORAGE_ERRORS)[number][0]
  | "57014"
  | "storage-worker-memory"
  | "unavailable";

function readOwnErrorDataProperty(value: object, key: string): unknown {
  try {
    return Object.getOwnPropertyDescriptor(value, key)?.value;
  } catch {
    return undefined;
  }
}

export function isStateDatabaseAdmissionClosedError(error: unknown): boolean {
  return collectNestedErrorCandidates(error).some((candidate) => {
    const fields =
      typeof candidate === "string" ? { message: candidate } : isRecord(candidate) ? candidate : {};
    const code =
      readOwnErrorDataProperty(fields, "errorCode") ?? readOwnErrorDataProperty(fields, "code");
    const message =
      readOwnErrorDataProperty(fields, "errorMessage") ??
      readOwnErrorDataProperty(fields, "message");
    return (
      code === "STATE_DATABASE_READ_ADMISSION_INVALIDATED" ||
      (typeof message === "string" && message.includes("Shared-state worker is retiring"))
    );
  });
}

export function isLocalStorageOutcomeError(error: unknown): boolean {
  if (hasSqliteWorkerOutcomeUnknown(error)) {
    return true;
  }
  try {
    if (isStateDatabaseAdmissionClosedError(error)) {
      return true;
    }
    const failure = classifyGatewayStorageFailure(error);
    return failure === "session_actor_reconciliation" || failure === "57014";
  } catch {
    return false;
  }
}

function storageFailureContext(error: unknown) {
  let primaryError = error;
  let outcomeUnknown = false;
  let unavailable: GatewayStorageFailure | undefined;
  const seen = new Set<unknown>();
  for (let current = error; current instanceof Error && !seen.has(current);) {
    seen.add(current);
    outcomeUnknown ||= hasSqliteWorkerErrorCode(current, "outcome-unknown");
    if (isSqliteWorkerError(current, "unavailable")) {
      unavailable = "unavailable";
    }
    const cause = readOwnErrorDataProperty(current, "cause");
    if (current instanceof AggregateError) {
      const errors = readOwnErrorDataProperty(current, "errors");
      if (
        !(cause instanceof Error) ||
        !Array.isArray(errors) ||
        readOwnErrorDataProperty(errors, "0") !== cause
      ) {
        break;
      }
      primaryError = cause;
    }
    current = cause;
  }
  return { primaryError, outcomeUnknown, unavailable };
}

export function classifyGatewayStorageFailure(error: unknown): GatewayStorageFailure | undefined {
  const { primaryError, outcomeUnknown, unavailable } = storageFailureContext(error);
  if (outcomeUnknown || hasSqliteWorkerOutcomeUnknown(primaryError)) {
    return "session_actor_reconciliation";
  }
  if (hasStorageWorkerMemoryFailure([primaryError])) {
    return "storage-worker-memory";
  }
  let cancellation: GatewayStorageFailure | undefined;
  let workerUnavailable = unavailable;
  let reconciliation: GatewayStorageFailure | undefined;
  for (const candidate of collectNestedErrorCandidates(primaryError)) {
    const failure = classifyStorageFailure(candidate);
    if (failure === "session_actor_reconciliation") {
      reconciliation = failure;
    } else if (failure === "57014") {
      cancellation = failure;
    } else if (failure === "unavailable") {
      workerUnavailable = failure;
    } else if (failure) {
      return failure;
    }
  }
  return (
    workerUnavailable ??
    reconciliation ??
    cancellation ??
    (hasSqliteWorkerOutcomeUnknown(error) ? "session_actor_reconciliation" : undefined)
  );
}

function errorCode(value: object): unknown {
  return readOwnErrorDataProperty(value, "errorCode") ?? readOwnErrorDataProperty(value, "code");
}

function hasStorageWorkerMemoryFailure(errors: readonly unknown[]): boolean {
  const seen = new Set<object>();
  const nestedSeen = new Set<object>();
  for (const error of errors) {
    for (
      let current = error;
      isRecord(current) && !isProxy(current) && !seen.has(current);
      current = readOwnErrorDataProperty(current, "cause")
    ) {
      seen.add(current);
      const code = errorCode(current);
      if (code === "storage-worker-memory") {
        return true;
      }
      const storageWorker =
        isSqliteWorkerError(current, "closed") ||
        isSqliteWorkerError(current, "overloaded") ||
        isSqliteWorkerError(current, "unavailable") ||
        isSqliteWorkerError(current, "outcome-unknown") ||
        (readOwnErrorDataProperty(current, "errorType") === "SqliteWorkerError" &&
          typeof code === "string");
      if (!storageWorker) {
        continue;
      }
      for (
        let nested = readOwnErrorDataProperty(current, "cause");
        isRecord(nested) && !isProxy(nested) && !nestedSeen.has(nested);
        nested = readOwnErrorDataProperty(nested, "cause")
      ) {
        nestedSeen.add(nested);
        if (errorCode(nested) === "ERR_WORKER_OUT_OF_MEMORY") {
          return true;
        }
      }
    }
  }
  return false;
}

export function findMaskedStorageDiagnosis(error: unknown): GatewayStorageFailure | undefined {
  const { primaryError } = storageFailureContext(error);
  const candidates = collectNestedErrorCandidates(primaryError);
  if (hasStorageWorkerMemoryFailure(candidates)) {
    return "storage-worker-memory";
  }
  let diagnosis: GatewayStorageFailure | undefined;
  for (const candidate of candidates) {
    const failure = classifyStorageFailure(candidate);
    if (failure === "SQLITE_FULL") {
      return failure;
    }
    if (failure !== "unavailable" && failure !== "session_actor_reconciliation") {
      diagnosis ??= failure;
    }
  }
  return diagnosis;
}

function classifyStorageFailure(error: unknown): GatewayStorageFailure | undefined {
  if (isSqliteWorkerError(error, "unavailable")) {
    return "unavailable";
  }
  const fields = typeof error === "string" ? { message: error } : isRecord(error) ? error : {};
  const code =
    readOwnErrorDataProperty(fields, "errorCode") ?? readOwnErrorDataProperty(fields, "code");
  if (
    code === "unavailable" &&
    readOwnErrorDataProperty(fields, "errorType") === "SqliteWorkerError"
  ) {
    return "unavailable";
  }
  if (
    readOwnErrorDataProperty(fields, "errorType") === POSTGRES_QUERY_CANCELED_ERROR_NAME ||
    readOwnErrorDataProperty(fields, "name") === POSTGRES_QUERY_CANCELED_ERROR_NAME
  ) {
    return "57014";
  }
  if (code === "ENOSPC") {
    return "SQLITE_FULL";
  }
  if (error instanceof StateDatabaseAccessError) {
    const cause = readOwnErrorDataProperty(error, "cause");
    const causeCode = isRecord(cause) ? readOwnErrorDataProperty(cause, "code") : undefined;
    if (causeCode === "ENFILE" || causeCode === "EMFILE") {
      return "SQLITE_IOERR";
    }
  }
  if (code === "EIO") {
    return "SQLITE_IOERR";
  }
  if (
    typeof code === "string" &&
    (code === "SQLITE_CANTOPEN" || code.startsWith("SQLITE_CANTOPEN_"))
  ) {
    return "SQLITE_IOERR";
  }
  const nativeCode = readOwnErrorDataProperty(fields, "errcode");
  const primaryCode =
    typeof nativeCode === "number" && Number.isInteger(nativeCode) && nativeCode >= 0
      ? nativeCode & 0xff
      : undefined;
  const typed = STORAGE_ERRORS.find(
    ([name, , number]) =>
      primaryCode === number ||
      (typeof code === "string" &&
        (code === name || (name.startsWith("SQLITE_") && code.startsWith(`${name}_`)))),
  );
  return (typed ??
    STORAGE_ERRORS.find(([, message]) =>
      [
        readOwnErrorDataProperty(fields, "errstr"),
        readOwnErrorDataProperty(fields, "errorMessage"),
        readOwnErrorDataProperty(fields, "message"),
      ].some((value) => typeof value === "string" && value.trim() === message),
    ))?.[0];
}

const SQLITE_INSPECTION_OPERATIONS = {
  source: "opening the source database",
  snapshot: "creating its private snapshot",
} as const;
type SqliteInspectionOperation = keyof typeof SQLITE_INSPECTION_OPERATIONS;

const inspectionOperations = resolveGlobalSingleton(
  Symbol.for("openclaw.sqliteInspectionOperations"),
  () => new WeakMap<object, SqliteInspectionOperation>(),
);

const nativeOpenFailures = resolveGlobalSingleton(
  Symbol.for("openclaw.sqliteNativeOpenFailures"),
  () => new WeakSet<object>(),
);

type SqliteSnapshotFailureScope = { failure?: { error: unknown } };
const snapshotFailureScopes = resolveGlobalSingleton(
  Symbol.for("openclaw.sqliteSnapshotFailureScopes"),
  () => new AsyncLocalStorage<SqliteSnapshotFailureScope>(),
);

export async function withSqliteSnapshotFailureScope<T>(operation: () => Promise<T>): Promise<T> {
  if (snapshotFailureScopes.getStore()) {
    return operation();
  }
  const scope: SqliteSnapshotFailureScope = {};
  const result = await snapshotFailureScopes.run(scope, operation);
  if (scope.failure) {
    throw scope.failure.error;
  }
  return result;
}

export function recordSqliteSnapshotFailure(error: unknown): void {
  const scope = snapshotFailureScopes.getStore();
  if (scope) {
    scope.failure ??= { error };
  }
}

export function markSqliteNativeOpenFailure(error: unknown): void {
  if (error !== null && typeof error === "object") {
    nativeOpenFailures.add(error);
  }
}

export function withSqliteNativeOpen<T>(open: () => T): T {
  try {
    return open();
  } catch (error) {
    markSqliteNativeOpenFailure(error);
    throw error;
  }
}

export function isSqliteNativeOpenFailure(error: unknown): boolean {
  return error !== null && typeof error === "object" && nativeOpenFailures.has(error);
}

export function markSqliteInspectionOperation(
  error: unknown,
  operation: SqliteInspectionOperation,
): unknown {
  if (error !== null && typeof error === "object" && !inspectionOperations.has(error)) {
    inspectionOperations.set(error, operation);
  }
  return error;
}

export function withSqliteInspectionOperation<T>(
  operation: SqliteInspectionOperation,
  run: () => T,
): T {
  try {
    return run();
  } catch (error) {
    throw markSqliteInspectionOperation(error, operation);
  }
}

export function formatSqliteReadOnlyInspectionFailure(error: unknown): string {
  const message = coerceErrorMessage(error);
  const { suffix, operation } = readSqliteErrorDetails(error);
  const details = `${message}${suffix}`;
  return operation === undefined
    ? details
    : `failed while ${SQLITE_INSPECTION_OPERATIONS[operation]}: ${details}`;
}

export function formatSqliteErrorCodeSuffix(error: unknown): string {
  return readSqliteErrorDetails(error).suffix;
}

export function readSqliteInspectionOperation(
  error: unknown,
): SqliteInspectionOperation | undefined {
  return readSqliteErrorDetails(error).operation;
}

function readSqliteErrorDetails(error: unknown) {
  const details = new Set<string>();
  let operation: SqliteInspectionOperation | undefined;
  for (let current = error, depth = 0; depth < 8 && isRecord(current); depth += 1) {
    operation = inspectionOperations.get(current) ?? operation;
    const code = extractErrorCode(current);
    if (code && /^[A-Z0-9_]{1,64}$/u.test(code)) {
      details.add(`code=${code}`);
    }
    const { errcode } = current;
    if (
      typeof errcode === "number" &&
      Number.isInteger(errcode) &&
      errcode >= 0 &&
      errcode <= 0x7fff_ffff
    ) {
      details.add(`errcode=${errcode}`);
    }
    current = current.cause;
  }
  return { suffix: details.size > 0 ? ` (${[...details].join(", ")})` : "", operation };
}

const SQLITE_LOCK_ERROR_CODES = new Set(["SQLITE_BUSY", "SQLITE_LOCKED"]);
const SQLITE_BUSY_RESULT_CODE = 5;
const SQLITE_LOCKED_RESULT_CODE = 6;
const SQLITE_NOTADB_RESULT_CODE = 26;
const SQLITE_CORRUPTION_RESULT_CODES = new Set([11, SQLITE_NOTADB_RESULT_CODE]);
const SQLITE_PRIMARY_RESULT_CODE_MASK = 0xff;

export function sqliteErrorCode(error: unknown): string | undefined {
  const code = asOptionalObjectRecord(error)?.code;
  return typeof code === "string" ? code : undefined;
}

export function sqliteExtendedResultCode(error: unknown): number | undefined {
  const errcode = asOptionalObjectRecord(error)?.errcode;
  return typeof errcode === "number" && Number.isInteger(errcode) ? errcode : undefined;
}

export function sqlitePrimaryResultCode(error: unknown): number | undefined {
  const errcode = sqliteExtendedResultCode(error);
  return errcode === undefined ? undefined : errcode & SQLITE_PRIMARY_RESULT_CODE_MASK;
}

export function isSqliteLockError(error: unknown): boolean {
  const code = sqliteErrorCode(error);
  if (code !== undefined && SQLITE_LOCK_ERROR_CODES.has(code)) {
    return true;
  }
  const primaryCode = sqlitePrimaryResultCode(error);
  return primaryCode === SQLITE_BUSY_RESULT_CODE || primaryCode === SQLITE_LOCKED_RESULT_CODE;
}

export function isSqliteCorruptionError(error: unknown): boolean {
  return collectNestedErrorCandidates(error).some(
    (candidate) =>
      SQLITE_CORRUPTION_RESULT_CODES.has(sqlitePrimaryResultCode(candidate) ?? 0) ||
      /^SQLITE_(?:CORRUPT|NOTADB)(?:_|$)/u.test(sqliteErrorCode(candidate) ?? ""),
  );
}

export function isSqliteNotADatabaseError(error: unknown): boolean {
  return sqlitePrimaryResultCode(error) === SQLITE_NOTADB_RESULT_CODE;
}
