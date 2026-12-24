import type { SubsystemLogger } from "../logging/subsystem.js";

export type SqliteTransactionOptions = {
  postgresSessionKey?: string | readonly string[];
  beginDeadlineNs?: bigint;
  beginLockFailureReporting?: "suppress";
  busyTimeoutMs?: number;
  databaseLabel?: string;
  diagnosticContext?: Readonly<Record<string, string | number | boolean | null | undefined>>;
  logger?: Pick<SubsystemLogger, "warn">;
  operationLabel?: string;
  slowTransactionHoldMs?: number;
  withCommit?: (commit: () => void) => void;
};

export type SyncReturnGuard<Result> = [Extract<Result, PromiseLike<unknown>>] extends [never]
  ? unknown
  : never;

export type SynchronousSqliteCallback<Result> = () => Result & NoInfer<SyncReturnGuard<Result>>;

export type SqliteWorkerTransactionOptions<CommitResult = void> = Omit<
  SqliteTransactionOptions,
  "withCommit"
> & {
  withCommit?: ((commit: () => void) => CommitResult) & NoInfer<SyncReturnGuard<CommitResult>>;
};
