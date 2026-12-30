import path from "node:path";
import { toUSVString } from "node:util";
import {
  coerceErrorMessage,
  collectNestedErrorCandidates,
} from "@openclaw/normalization-core/error-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { PreservedOrphanTaskDelivery } from "../state/openclaw-state-db-task-delivery-recovery-preservation.js";
import type { BackupEngine } from "./database-engine/types.js";
import { markPrivateDirectoryCreationRefused } from "./private-directory-creation.js";
import { SqliteSnapshotCleanupError } from "./sqlite-lifecycle-errors.js";
import type { SqlitePrivateSnapshotFamily } from "./sqlite-readonly-location.types.js";
import type {
  SqliteReadOnlyOperationCommand,
  SqliteReadOnlyOperationResult,
} from "./sqlite-readonly-operation-types.js";
import { SqliteSnapshotCapacityError } from "./sqlite-snapshot-capacity-error.js";
import { readDatabaseFileIdentity, type DatabaseFileIdentity } from "./sqlite-worker-identity.js";

export type SqliteSnapshotReclamation = { removed: number; bytes: number; skipped: number };

export const SQLITE_READONLY_WORKER_MAX_BUFFER = 1024 * 1024;

export const SQLITE_READONLY_TYPED_FAILURES_ENV = "OPENCLAW_SQLITE_READONLY_TYPED_FAILURES";

export const SQLITE_READONLY_SESSION_READY_ARG = "--openclaw-sqlite-readonly-ready";

export type SqliteReadOnlyWorkerMode =
  | "sync"
  | "backup-engine"
  | "backup-engine-preserving"
  | "state-sqlite-populated"
  | "private-fork"
  | "content-version"
  | "file-generation"
  | "update-generation"
  | "async"
  | "staged-sync"
  | "staged-async"
  | "metadata"
  | "consolidated"
  | "task-delivery-recovery"
  | "auth-profile-rows"
  | "operation"
  | "staging-create"
  | "staging-create-legacy"
  | "staging-reconcile"
  | "staging-sweep"
  | "staging-retire";
export function isSqliteSnapshotStagingMode(mode: unknown): boolean {
  return (
    mode === "staging-create" ||
    mode === "staging-create-legacy" ||
    mode === "staging-reconcile" ||
    mode === "staging-retire"
  );
}

export type SqliteReadOnlyWorkerResult =
  | { ok: true; engine: BackupEngine }
  | { ok: true; hasExistingData: boolean }
  | { ok: true; reclamation: SqliteSnapshotReclamation }
  | { ok: true; location: string }
  | { ok: true; contentVersion: string }
  | { ok: true; generation: string }
  | { ok: true; taskDeliveryRecovery: PreservedOrphanTaskDelivery }
  | {
      ok: false;
      message: string;
      errcode?: number;
      cleanup?: { messages: string[] };
      diagnostic?: true;
      capacity?: true;
      contention?: true;
      allocationRefused?: true;
    };

const capacityPrefix = "SQLite snapshot capacity unavailable: ";
const contentionPrefix = "Retryable SQLite inspection contention: ";
const refusalPrefix = "SQLite snapshot directory creation refused: ";

export function projectSqliteReadOnlyWorkerResult(
  result: SqliteReadOnlyWorkerResult,
  typedFailures: boolean,
): SqliteReadOnlyWorkerResult {
  if (result.ok || result.cleanup) {
    return result;
  }
  const { capacity, contention, allocationRefused, ...failure } = result;
  if (typedFailures) {
    return capacity || contention || allocationRefused ? result : { ...failure, diagnostic: true };
  }
  const prefix =
    (capacity ? capacityPrefix : "") +
    (contention ? contentionPrefix : "") +
    (allocationRefused ? refusalPrefix : "");
  return { ...failure, message: prefix + failure.message };
}

export class SqliteReadOnlyInspectionContentionError extends Error {}

export type SqliteAuthProfileRows = { store: unknown; state: unknown; cacheable: boolean };
export type SqliteAuthProfileReadOptions = {
  mode: "auth-profile-rows";
  source: "canonical" | "snapshot";
  expectedIdentity: string;
  expectedBirthtime?: string;
  artifactPreserving?: true;
  immutable?: true;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  stagingRoot?: never;
};
export type SqliteReadOnlyOperationOptions = Omit<
  SqliteAuthProfileReadOptions,
  "mode" | "immutable"
> & {
  mode: "operation";
  command: SqliteReadOnlyOperationCommand;
};
export type SqliteReadOnlyWorkerOptions =
  | SqliteAuthProfileReadOptions
  | SqliteReadOnlyOperationOptions
  | {
      mode: "task-delivery-recovery";
      recoveryDirectory: string;
      sourcePath: string;
      signal?: AbortSignal;
      stagingRoot?: never;
      expectedSourceIdentity?: never;
    }
  | {
      mode: "private-fork";
      family: SqlitePrivateSnapshotFamily;
      stagingRoot: string;
      signal?: AbortSignal;
    }
  | {
      mode: "staged-sync" | "staged-async";
      stagingRoot: string;
      signal?: AbortSignal;
      expectedSourceIdentity?: DatabaseFileIdentity;
    }
  | {
      mode: Exclude<
        SqliteReadOnlyWorkerMode,
        | "auth-profile-rows"
        | "operation"
        | "private-fork"
        | "staged-sync"
        | "staged-async"
        | "task-delivery-recovery"
        | "staging-sweep"
      >;
      stagingRoot?: string;
      signal?: AbortSignal;
      expectedSourceIdentity?: DatabaseFileIdentity;
    };
export function sqliteReadOnlyWorkerRequestArgs(
  pathname: string,
  options: SqliteReadOnlyWorkerOptions,
): string[] {
  const args = [options.mode, path.resolve(pathname)];
  if (options.mode === "task-delivery-recovery") {
    return [...args, path.resolve(options.recoveryDirectory), path.resolve(options.sourcePath)];
  }
  const stagingRoot = options.stagingRoot && path.resolve(options.stagingRoot);
  if (options.mode === "private-fork") {
    return [...args, stagingRoot ?? "", JSON.stringify(options.family)];
  }
  const expected =
    options.mode === "auth-profile-rows" || options.mode === "operation"
      ? undefined
      : options.expectedSourceIdentity;
  if (expected !== undefined) {
    if (options.mode !== "sync" && options.mode !== "staged-sync" && options.mode !== "metadata") {
      throw new Error("SQLite source identity is supported only for sync or metadata snapshots");
    }
    args.push(stagingRoot ?? "", JSON.stringify(readDatabaseFileIdentity(expected)));
  } else if (stagingRoot) {
    args.push(stagingRoot);
  }
  return args;
}

export type SqliteReadOnlyWorkerOutput =
  | {
      kind: "launched";
      stdout: string;
      stderr: string;
      status: number | null;
      failure?: string;
      cause?: Error;
    }
  | { kind: "launch-failed"; error: Error };
export type SqliteReadOnlyWorkerValue =
  | BackupEngine
  | boolean
  | SqliteSnapshotReclamation
  | string
  | SqliteAuthProfileRows
  | PreservedOrphanTaskDelivery
  | SqliteReadOnlyOperationResult;
export const SQLITE_READONLY_STDERR_TAIL_CHARS = 4_000;

const CLEANUP_MESSAGE_LIMIT = 8;
const CLEANUP_MESSAGE_CHARS = 2_000;

export function createSqliteReadOnlyWorkerFailure(
  error: unknown,
  message: string,
): Extract<SqliteReadOnlyWorkerResult, { ok: false }> {
  const failures = collectNestedErrorCandidates(error);
  const cleanup = failures.find((failure) => failure instanceof SqliteSnapshotCleanupError);
  if (!cleanup) {
    return { ok: false, message };
  }
  const messages: string[] = [];
  const append = (failure: unknown) => {
    const detail = sliceUtf16Safe(coerceErrorMessage(failure), 0, CLEANUP_MESSAGE_CHARS);
    if (messages.length < CLEANUP_MESSAGE_LIMIT && !messages.includes(detail)) {
      messages.push(detail);
    }
  };
  append(error);
  append(cleanup);
  for (const failure of failures) {
    if (messages.length === CLEANUP_MESSAGE_LIMIT) {
      break;
    }
    if (failure instanceof Error) {
      append(failure);
    }
  }
  return { ok: false, message, cleanup: { messages } };
}

function isCleanupFailure(value: unknown): value is { messages: string[] } {
  return (
    isRecord(value) &&
    Object.keys(value).length === 1 &&
    Array.isArray(value.messages) &&
    value.messages.length > 0 &&
    value.messages.length <= CLEANUP_MESSAGE_LIMIT &&
    value.messages.every(
      (message) => typeof message === "string" && message.length <= CLEANUP_MESSAGE_CHARS,
    )
  );
}

export function isSqliteReadOnlyWorkerResult(value: unknown): value is SqliteReadOnlyWorkerResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  if (
    "ok" in value &&
    value.ok === false &&
    "message" in value &&
    typeof value.message === "string"
  ) {
    return (
      Object.hasOwn(value, "ok") &&
      Object.hasOwn(value, "message") &&
      Object.keys(value).every((key) =>
        [
          "ok",
          "message",
          "errcode",
          "cleanup",
          "diagnostic",
          "capacity",
          "contention",
          "allocationRefused",
        ].includes(key),
      ) &&
      (!("errcode" in value) ||
        (typeof value.errcode === "number" &&
          Number.isInteger(value.errcode) &&
          value.errcode >= 0 &&
          value.errcode <= 0x7fff_ffff)) &&
      (!("cleanup" in value) || isCleanupFailure(value.cleanup)) &&
      (!("diagnostic" in value) || value.diagnostic === true) &&
      (!("capacity" in value) || value.capacity === true) &&
      (!("contention" in value) || value.contention === true) &&
      (!("allocationRefused" in value) || value.allocationRefused === true)
    );
  }
  if (Object.keys(value).length !== 2 || !("ok" in value)) {
    return false;
  }
  return (
    (value.ok === true &&
      "engine" in value &&
      isRecord(value.engine) &&
      (value.engine.engine === "sqlite" ||
        (value.engine.engine === "postgres" &&
          typeof value.engine.storeId === "string" &&
          typeof value.engine.namespace === "string"))) ||
    (value.ok === true &&
      "reclamation" in value &&
      isRecord(value.reclamation) &&
      [value.reclamation.removed, value.reclamation.bytes, value.reclamation.skipped].every(
        (count) => typeof count === "number" && Number.isFinite(count) && count >= 0,
      )) ||
    (value.ok === true &&
      "hasExistingData" in value &&
      typeof value.hasExistingData === "boolean") ||
    (value.ok === true && "location" in value && typeof value.location === "string") ||
    (value.ok === true &&
      "contentVersion" in value &&
      typeof value.contentVersion === "string" &&
      /^(?:[a-f0-9]{64})?$/.test(value.contentVersion)) ||
    (value.ok === true && "generation" in value && typeof value.generation === "string") ||
    (value.ok === true &&
      "taskDeliveryRecovery" in value &&
      isRecord(value.taskDeliveryRecovery) &&
      Object.keys(value.taskDeliveryRecovery).length === 2 &&
      typeof value.taskDeliveryRecovery.count === "number" &&
      Number.isSafeInteger(value.taskDeliveryRecovery.count) &&
      value.taskDeliveryRecovery.count > 0 &&
      typeof value.taskDeliveryRecovery.payloadSha256 === "string" &&
      /^[a-f0-9]{64}$/u.test(value.taskDeliveryRecovery.payloadSha256))
  );
}

export function createSqliteReadOnlyWorkerError(
  message: string,
  stderr: string,
  options?: ErrorOptions,
): Error {
  const stderrTail = toUSVString(sliceUtf16Safe(stderr.trim(), -SQLITE_READONLY_STDERR_TAIL_CHARS));
  return new Error(
    `SQLite read-only worker ${message}${stderrTail ? `\nstderr (tail): ${stderrTail}` : ""}`,
    options,
  );
}

function parseSqliteReadOnlyWorkerResult(
  stdout: string,
  stderr: string,
): SqliteReadOnlyWorkerResult {
  if (!stdout.trim()) {
    throw createSqliteReadOnlyWorkerError("returned no JSON result", stderr);
  }
  let message: unknown;
  try {
    message = JSON.parse(stdout);
  } catch {
    throw createSqliteReadOnlyWorkerError("returned invalid JSON", stderr);
  }
  if (!isSqliteReadOnlyWorkerResult(message)) {
    throw createSqliteReadOnlyWorkerError("returned an invalid result", stderr);
  }
  // Released workers without structured failure fields used ordered prefixes.
  if (
    !message.ok &&
    !message.diagnostic &&
    !message.cleanup &&
    !message.capacity &&
    !message.contention &&
    !message.allocationRefused
  ) {
    for (const [field, prefix] of [
      ["capacity", capacityPrefix],
      ["contention", contentionPrefix],
      ["allocationRefused", refusalPrefix],
    ] as const) {
      if (message.message.startsWith(prefix)) {
        message[field] = true;
        message.message = message.message.slice(prefix.length);
      }
    }
  }
  return message;
}

export function readSqliteReadOnlyWorkerValue(
  params: SqliteReadOnlyWorkerOutput,
  mode: "staging-sweep",
): SqliteSnapshotReclamation;
export function readSqliteReadOnlyWorkerValue(
  params: SqliteReadOnlyWorkerOutput,
  mode: "state-sqlite-populated",
): boolean;
export function readSqliteReadOnlyWorkerValue(
  params: SqliteReadOnlyWorkerOutput,
  mode: "backup-engine" | "backup-engine-preserving",
): BackupEngine;
export function readSqliteReadOnlyWorkerValue(
  params: SqliteReadOnlyWorkerOutput,
  mode: "task-delivery-recovery",
): PreservedOrphanTaskDelivery;
export function readSqliteReadOnlyWorkerValue(
  params: SqliteReadOnlyWorkerOutput,
  mode:
    | "sync"
    | "private-fork"
    | "async"
    | "staged-sync"
    | "staged-async"
    | "metadata"
    | "consolidated"
    | "content-version"
    | "file-generation"
    | "update-generation",
): string;
export function readSqliteReadOnlyWorkerValue(
  params: SqliteReadOnlyWorkerOutput,
  mode: SqliteReadOnlyWorkerMode,
): SqliteReadOnlyWorkerValue;
export function readSqliteReadOnlyWorkerValue(
  params: SqliteReadOnlyWorkerOutput,
  mode: SqliteReadOnlyWorkerMode,
): SqliteReadOnlyWorkerValue {
  if (params.kind === "launch-failed") {
    throw params.error;
  }
  let result: SqliteReadOnlyWorkerResult;
  try {
    result = parseSqliteReadOnlyWorkerResult(params.stdout, params.stderr);
  } catch (error) {
    if (params.failure) {
      throw createSqliteReadOnlyWorkerError(params.failure, params.stderr, { cause: params.cause });
    }
    throw error;
  }
  if (params.status !== 0 || params.failure || !result.ok) {
    const capacity =
      !result.ok && (params.status === 0 || params.status === 1) && result.capacity === true;
    const message = !result.ok
      ? result.message
      : (params.failure ?? `exited with code ${params.status}`);
    const contention = !result.ok && result.contention === true && (!result.capacity || capacity);
    const allocationRefused =
      params.failure === undefined &&
      !result.ok &&
      (mode === "staging-create" || mode === "staging-create-legacy") &&
      result.allocationRefused === true;
    const error = createSqliteReadOnlyWorkerError(message, params.stderr, { cause: params.cause });
    if (
      !result.ok &&
      result.errcode !== undefined &&
      (mode === "backup-engine" ||
        mode === "backup-engine-preserving" ||
        mode === "state-sqlite-populated") &&
      (params.status === 0 || params.status === 1)
    ) {
      Object.assign(error, { errcode: result.errcode });
    }
    if (!result.ok && result.cleanup && (params.status === 0 || params.status === 1)) {
      const details = result.cleanup.messages.map((detail) => new Error(detail));
      throw new SqliteSnapshotCleanupError(error.message, {
        cause: new AggregateError(
          params.cause ? [params.cause, ...details] : details,
          "SQLite operation and cleanup failure details",
        ),
      });
    }
    if (capacity) {
      throw new SqliteSnapshotCapacityError(error.message, { cause: params.cause });
    }
    if (contention) {
      const failure = new SqliteReadOnlyInspectionContentionError(error.message);
      throw allocationRefused ? markPrivateDirectoryCreationRefused(failure) : failure;
    }
    throw error;
  }
  if (
    (mode === "sync" ||
      mode === "private-fork" ||
      mode === "async" ||
      mode === "staged-sync" ||
      mode === "staged-async" ||
      mode === "metadata" ||
      mode === "consolidated" ||
      isSqliteSnapshotStagingMode(mode)) &&
    "location" in result
  ) {
    return result.location;
  }
  if (mode === "staging-sweep" && "reclamation" in result) {
    return result.reclamation;
  }
  if ((mode === "backup-engine" || mode === "backup-engine-preserving") && "engine" in result) {
    return result.engine;
  }
  if (mode === "state-sqlite-populated" && "hasExistingData" in result) {
    return result.hasExistingData;
  }
  if (mode === "content-version" && "contentVersion" in result) {
    return result.contentVersion;
  }
  if ((mode === "file-generation" || mode === "update-generation") && "generation" in result) {
    return result.generation;
  }
  if (mode === "task-delivery-recovery" && "taskDeliveryRecovery" in result) {
    return result.taskDeliveryRecovery;
  }
  throw createSqliteReadOnlyWorkerError(
    "returned a result for a different operation",
    params.stderr,
  );
}
