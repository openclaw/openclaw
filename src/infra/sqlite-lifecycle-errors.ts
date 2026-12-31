import { extractErrorCode } from "@openclaw/normalization-core/error-coercion";
import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export class SqliteSnapshotCleanupError extends Error {}

export const SQLITE_SNAPSHOT_CLEANUP_MESSAGE_CHARS = 2_000;

export class SqliteSnapshotPreparationCleanupError extends AggregateError {
  readonly cleanupDetail: string;

  constructor(errors: unknown[], message: string, detail: string) {
    const cleanupDetail = sliceUtf16Safe(detail, 0, SQLITE_SNAPSHOT_CLEANUP_MESSAGE_CHARS);
    super(errors, `${message}; ${cleanupDetail}`, { cause: errors[0] });
    this.cleanupDetail = cleanupDetail;
  }
}

export class SqliteSnapshotDirectoryBusyError extends SqliteSnapshotCleanupError {
  override name = "SqliteSnapshotDirectoryBusyError";
}

export function classifyRetiredSqliteSnapshotRemovalError(
  directory: string,
  error: unknown,
): unknown {
  const code = extractErrorCode(error);
  if (
    error instanceof Error &&
    "syscall" in error &&
    (error.syscall === "rmdir" || error.syscall === "unlink") &&
    (code === "EBUSY" || code === "ENOTEMPTY")
  ) {
    return new SqliteSnapshotDirectoryBusyError(
      `SQLite retired snapshot directory removal is busy: ${directory}`,
      { cause: error },
    );
  }
  return error;
}

export class OpenClawStateOwnershipError extends Error {}

export class OpenClawStateOwnershipMetadataError extends OpenClawStateOwnershipError {
  constructor(
    readonly databasePath: string,
    message: string,
  ) {
    super(
      `OpenClaw shared state ownership metadata is invalid at ${databasePath}: ${message}. ` +
        "Repair it with OPENCLAW_SUPERVISOR_MODE=external openclaw database ownership claim --manager <manager-id>.",
    );
    this.name = "OpenClawStateOwnershipMetadataError";
  }
}

export class OpenClawStateExternalOwnershipError extends OpenClawStateOwnershipError {
  constructor(
    readonly databasePath: string,
    readonly managerId: string,
  ) {
    super(
      `OpenClaw shared state database ${databasePath} is externally supervised by ${managerId}. ` +
        "Use that external supervisor with OPENCLAW_SUPERVISOR_MODE=external for writable operations.",
    );
    this.name = "OpenClawStateExternalOwnershipError";
  }
}

export const SqliteCoordinatorError = resolveGlobalSingleton(
  Symbol.for("openclaw.sqliteCoordinatorError"),
  () =>
    class CoordinatorError extends Error {
      constructor(
        message: string,
        public override readonly cause?: unknown,
      ) {
        super(message);
        this.name = "SqliteCoordinatorError";
      }
    },
);
export type SqliteCoordinatorError = InstanceType<typeof SqliteCoordinatorError>;

export function createSqliteLifecycleAggregateError(
  errors: unknown[],
  message: string,
  cause: unknown,
): AggregateError {
  return new AggregateError(errors, message, { cause });
}

export function throwSqliteLifecycleErrors(errors: unknown[], message: string): void {
  if (errors.length === 1) {
    throw errors[0];
  }
  if (errors.length > 1) {
    throw createSqliteLifecycleAggregateError(errors, message, errors[0]);
  }
}

export function runWithSqliteCleanup<T>(
  resource: { release: () => void },
  operationLabel: string,
  operation: () => T,
): T {
  let result: T;
  try {
    result = operation();
    if (isPromiseLike(result)) {
      throw new SqliteCoordinatorError(`${operationLabel} must remain synchronous`);
    }
  } catch (operationError) {
    try {
      resource.release();
    } catch (releaseError) {
      throw createSqliteLifecycleAggregateError(
        [operationError, releaseError],
        `${operationLabel} and resource release both failed`,
        operationError,
      );
    }
    throw operationError;
  }
  try {
    resource.release();
  } catch (releaseError) {
    throw new SqliteCoordinatorError(
      `${operationLabel} completed, but releasing its resource failed`,
      releaseError,
    );
  }
  return result;
}
