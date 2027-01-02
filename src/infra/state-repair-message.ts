import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import { formatCliCommand } from "../cli/command-format.js";
import { OPENCLAW_DATABASE_SCHEMA_DOCS_URL } from "../state/openclaw-state-db-contract.js";
import { formatErrorMessage } from "./errors.js";
import {
  classifyGatewayStorageFailure,
  isSqliteCorruptionError,
} from "./sqlite-error-diagnostics.js";
import { SqliteIntegrityError } from "./sqlite-integrity.js";
import { UnsafeTempDirectoryError } from "./tmp-openclaw-dir.js";

export function formatDoctorStateRepairFailure(problem: string, recovery: string): string {
  return `Doctor cannot repair this state: ${problem}. ${recovery}`;
}

export function describeUnreadableStateDatabase(
  path: string,
  reason: string,
  options?: ErrorOptions,
): { problem: string; recovery: string } {
  const causes = collectNestedErrorCandidates(options?.cause);
  const unsafeTempDirectory = causes.find(
    (cause): cause is UnsafeTempDirectoryError => cause instanceof UnsafeTempDirectoryError,
  );
  if (unsafeTempDirectory) {
    return {
      problem: `shared state database inspection found no safe temp directory for ${path}`,
      recovery: `${unsafeTempDirectory.message} Then rerun the command. The database was left unchanged.`,
    };
  }
  const corrupted =
    isSqliteCorruptionError(options?.cause) ||
    causes.some((cause) => cause instanceof SqliteIntegrityError && cause.findings !== undefined);
  if (!corrupted) {
    const ioFailure = classifyGatewayStorageFailure(options?.cause) === "SQLITE_IOERR";
    return {
      problem: `shared state database inspection ${ioFailure ? "did not complete" : "was interrupted"} at ${path}: ${reason}`,
      recovery: ioFailure
        ? "Check disk health and available disk space or quota, then rerun the command. The database was left unchanged."
        : "Please rerun the command; if it repeats, check host load and available disk space or quota. The database was left unchanged.",
    };
  }
  return {
    problem: `shared state database is unreadable at ${path}: ${reason}`,
    recovery:
      "Stop OpenClaw processes, then restore this file from a verified backup; the unreadable database was left unchanged.",
  };
}

export function formatStartupStateDatabaseCorruption(
  path: string,
  reason: string,
  refusal = "OpenClaw cannot start",
): string {
  return `${refusal}: shared state database ${path} is corrupt: ${reason}. Stop OpenClaw processes and preserve the database together with any -wal and -shm files. If only its indexes are damaged, ${formatCliCommand("openclaw doctor --fix")} rebuilds them. Otherwise restore a verified backup: ${formatCliCommand("openclaw backup restore <archive> --target <fresh-directory>")} stages it so you can move the database into place. The database was left unchanged.`;
}

/** Keeps the original message and adds which file failed, because native SQLite errors carry no path. */
export class GatewayServiceDatabaseCorruptionError extends Error {
  constructor(
    readonly databasePath: string,
    cause: unknown,
  ) {
    super(formatErrorMessage(cause), { cause });
  }
}

/** Doctor and Gateway startup share this text; the recovery steps live in the linked docs section. */
export function formatDamagedServiceDatabase(error: unknown, path: string): string {
  const reason =
    error instanceof GatewayServiceDatabaseCorruptionError
      ? error.message
      : formatErrorMessage(error);
  return [
    'control/services.sqlite is damaged. Before you stop the Gateway or move this file, follow "Damaged service database" in the database layout docs.',
    `Docs: ${OPENCLAW_DATABASE_SCHEMA_DOCS_URL}/layout#damaged-service-database`,
    `The damaged file was left unchanged (${reason}): ${path}`,
  ].join("\n");
}

export async function withUpdateStateCorruptionContext<T>(
  path: string,
  read: () => Promise<T>,
): Promise<T> {
  return await read().catch((error: unknown) => {
    throw isSqliteCorruptionError(error)
      ? new Error(
          formatStartupStateDatabaseCorruption(path, formatErrorMessage(error), "Update refused"),
          { cause: error },
        )
      : error;
  });
}

export class DoctorUnreadableStateDatabaseError extends Error {
  constructor(path: string, reason: string, options?: ErrorOptions) {
    const { problem, recovery } = describeUnreadableStateDatabase(path, reason, options);
    super(formatDoctorStateRepairFailure(problem, recovery), options);
    this.name = "DoctorUnreadableStateDatabaseError";
  }
}
