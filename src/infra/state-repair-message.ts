import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import { formatCliCommand } from "../cli/command-format.js";
import { formatErrorMessage } from "./errors.js";
import {
  classifyGatewayStorageFailure,
  isSqliteCorruptionError,
} from "./sqlite-error-diagnostics.js";
import { SqliteIntegrityError } from "./sqlite-integrity.js";

export function formatDoctorStateRepairFailure(problem: string, recovery: string): string {
  return `Doctor cannot repair this state: ${problem}. ${recovery}`;
}

export function describeUnreadableStateDatabase(
  path: string,
  reason: string,
  options?: ErrorOptions,
): { problem: string; recovery: string } {
  const corrupted =
    isSqliteCorruptionError(options?.cause) ||
    collectNestedErrorCandidates(options?.cause).some(
      (cause) => cause instanceof SqliteIntegrityError && cause.findings !== undefined,
    );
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

export function formatStartupStateDatabaseCorruption(path: string, reason: string): string {
  return `OpenClaw cannot start: ${describeStateDatabaseCorruption(path, reason)}`;
}

export async function withUpdateStateCorruptionContext<T>(
  path: string,
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (!isSqliteCorruptionError(error)) {
      throw error;
    }
    throw new Error(
      `Update refused: ${describeStateDatabaseCorruption(path, formatErrorMessage(error))}`,
      { cause: error },
    );
  }
}

function describeStateDatabaseCorruption(path: string, reason: string): string {
  return `shared state database ${path} is corrupt: ${reason}. Stop OpenClaw processes and preserve the database together with any -wal and -shm files. If only its indexes are damaged, ${formatCliCommand("openclaw doctor --fix")} rebuilds them. Otherwise restore a verified backup: ${formatCliCommand("openclaw backup restore <archive> --target <fresh-directory>")} stages it so you can move the database into place. The database was left unchanged.`;
}

export class DoctorUnreadableStateDatabaseError extends Error {
  constructor(path: string, reason: string, options?: ErrorOptions) {
    const { problem, recovery } = describeUnreadableStateDatabase(path, reason, options);
    super(formatDoctorStateRepairFailure(problem, recovery), options);
    this.name = "DoctorUnreadableStateDatabaseError";
  }
}
