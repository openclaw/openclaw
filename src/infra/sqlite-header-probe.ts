import { AsyncLocalStorage } from "node:async_hooks";
import childProcess from "node:child_process";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { shortenHomeInString, shortenHomePath } from "../utils.js";
import { hasErrnoCode } from "./errno.js";
import { runtimeProcessEntrypoints } from "./runtime-process-entrypoints.js";
import { resolveRuntimeWorkerArgv, resolveRuntimeWorkerUrl } from "./runtime-worker-url.js";

const SQLITE_HEADER_PROBE_BATCH_SIZE = 4096;
const SQLITE_HEADER_PROBE_BATCH_TIMEOUT_MS = 10_000;
// A lone path cannot be split, and a busy host can need far longer than 10 s to answer it.
const SQLITE_HEADER_PROBE_SINGLE_PATH_TIMEOUT_MS = 60_000;
const SQLITE_HEADER_PROBE_RECOVERY_BUDGET_MS = 300_000;
const leaseBoundProbe = new AsyncLocalStorage<true>();
const log = createSubsystemLogger("backup");

class SqliteHeaderProbeDeadlineError extends Error {
  constructor(
    readonly budgetExhausted: boolean,
    options?: ErrorOptions,
  ) {
    super(
      budgetExhausted ? "Header probe recovery budget exhausted" : "Header probe child timed out",
      options,
    );
  }
}

type RecoveryBudget = { deadlineAt: number | undefined };

function probeSqliteHeaderBatch(
  workerArgv: string[],
  batch: string[],
  results: Map<string, boolean>,
  budget: RecoveryBudget,
): void {
  const deadlineMs =
    batch.length > 1 || leaseBoundProbe.getStore()
      ? SQLITE_HEADER_PROBE_BATCH_TIMEOUT_MS
      : SQLITE_HEADER_PROBE_SINGLE_PATH_TIMEOUT_MS;
  const input = JSON.stringify(batch);
  const startedAt = performance.now();
  const remainingMs = budget.deadlineAt === undefined ? undefined : budget.deadlineAt - startedAt;
  if (remainingMs !== undefined && remainingMs <= 0) {
    throw new SqliteHeaderProbeDeadlineError(true);
  }
  // Closing a raw descriptor could release another connection's POSIX locks
  // on the same inode. Bound each child’s work while preserving that isolation.
  const result = childProcess.spawnSync(process.execPath, workerArgv, {
    input,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout:
      remainingMs === undefined
        ? deadlineMs
        : Math.max(1, Math.floor(Math.min(deadlineMs, remainingMs))),
  });
  const timedOut = hasErrnoCode(result.error, "ETIMEDOUT");
  if (timedOut && budget.deadlineAt === undefined && !leaseBoundProbe.getStore()) {
    budget.deadlineAt = startedAt + SQLITE_HEADER_PROBE_RECOVERY_BUDGET_MS;
  }
  if (result.error) {
    if (timedOut && batch.length > 1) {
      const middle = Math.ceil(batch.length / 2);
      probeSqliteHeaderBatch(workerArgv, batch.slice(0, middle), results, budget);
      probeSqliteHeaderBatch(workerArgv, batch.slice(middle), results, budget);
      return;
    }
    throw timedOut
      ? new SqliteHeaderProbeDeadlineError(remainingMs !== undefined && remainingMs <= deadlineMs, {
          cause: result.error,
        })
      : result.error;
  }
  if (result.status === 3) {
    const failure = asOptionalRecord(JSON.parse(result.stderr));
    throw Object.assign(new Error("Header probe could not read a source"), {
      code: failure?.code,
      errno: failure?.errno,
      path: failure?.path,
    });
  }
  if (result.status !== 0) {
    throw new Error(`Header probe exited with status ${result.status}: ${result.stderr.trim()}`);
  }
  const answers: unknown = JSON.parse(result.stdout);
  if (
    !Array.isArray(answers) ||
    answers.length !== batch.length ||
    !answers.every((answer): answer is boolean => typeof answer === "boolean")
  ) {
    throw new Error("Header probe returned an incomplete result");
  }
  if (result.stderr.trim()) {
    const warning = `SQLite header probe recovered after retrying source reads: ${result.stderr.trim()}`;
    log.warn(warning, { consoleMessage: shortenHomeInString(warning) });
  }
  for (let index = 0; index < batch.length; index++) {
    results.set(batch[index]!, answers[index]!);
  }
}

/** Keep every probe child at 10 s for a caller whose thread must renew a lease between calls. */
export function runWithLeaseBoundSqliteHeaderProbe<T>(run: () => T): T {
  return leaseBoundProbe.run(true, run);
}

/** Probe discovery batches without disturbing live SQLite file locks. */
export function probeSqliteDatabaseHeaders(pathnames: Iterable<string>): Map<string, boolean> {
  const paths = [...new Set(pathnames)];
  if (paths.length === 0) {
    return new Map();
  }
  const results = new Map<string, boolean>();
  try {
    const workerArgv = resolveRuntimeWorkerArgv(
      resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.sqliteHeaderProbe),
    );
    const budget = {
      deadlineAt: undefined,
    };
    for (let start = 0; start < paths.length; start += SQLITE_HEADER_PROBE_BATCH_SIZE) {
      probeSqliteHeaderBatch(
        workerArgv,
        paths.slice(start, start + SQLITE_HEADER_PROBE_BATCH_SIZE),
        results,
        budget,
      );
    }
    return results;
  } catch (cause) {
    const failure = asOptionalRecord(cause);
    const hint =
      typeof failure?.path === "string"
        ? ` Backup source ${shortenHomePath(failure.path)} could not be read (${typeof failure.code === "string" ? failure.code : "unknown error"}). Check read permissions or close the program using it, then retry the backup or update.`
        : " Check that the backup worker can run and the source files are readable, then retry the backup.";
    const timedOut = cause instanceof SqliteHeaderProbeDeadlineError;
    // The message can name a backup path; public reports use the fixed sentence for this code.
    throw Object.assign(
      new Error(
        timedOut
          ? `SQLite header probe timed out while checking ${paths.length} backup paths. ` +
              "For a blocked update, preserve a verified backup and follow the manual package-manager hop: " +
              "https://docs.openclaw.ai/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun"
          : `Could not determine whether backup files are SQLite databases.${hint}`,
        { cause: timedOut && !cause.budgetExhausted ? cause.cause : cause },
      ),
      { code: timedOut ? "backup-sqlite-probe-timeout" : "backup-sqlite-probe-failed" },
    );
  }
}
