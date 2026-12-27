import { AsyncLocalStorage } from "node:async_hooks";
import { isPromise } from "node:util/types";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { wrapSqliteWorkerError } from "./sqlite-worker-error.js";

type AdmissionWait = {
  readonly deadlineAtMs?: number;
  assertActive?: () => void;
  settlesCancellation?: true;
};
type AdmissionWaitScope = { wait: AdmissionWait; parent?: AdmissionWaitScope; active: boolean };
const admissionWait = resolveGlobalSingleton(
  Symbol.for("openclaw.sqliteDatabaseAdmissionWait"),
  () => new AsyncLocalStorage<AdmissionWaitScope>(),
);

export function withSqliteDatabaseAdmissionWait<T>(wait: AdmissionWait, run: () => T): T {
  const scope = { wait, parent: admissionWait.getStore(), active: true };
  const close = () => {
    scope.active = false;
  };
  let pending = false;
  try {
    const value = admissionWait.run(scope, run);
    if (isPromise(value)) {
      pending = true;
      void value.then(close, close);
    }
    return value;
  } finally {
    if (!pending) {
      close();
    }
  }
}

const SETTLEMENT_GRACE_MS = 10_000;

export function withSqliteDatabaseAdmissionSettlement<T>(run: () => T): T {
  return withSqliteDatabaseAdmissionWait(
    {
      settlesCancellation: true,
      deadlineAtMs: Date.now() + resolveTimeoutMs("infra.settlement-grace", SETTLEMENT_GRACE_MS),
    },
    run,
  );
}

export function readSqliteDatabaseAdmissionDeadline(): number | undefined {
  let deadline: number | undefined;
  for (let scope = admissionWait.getStore(); scope; scope = scope.parent) {
    if (!scope.active) {
      continue;
    }
    const value = scope.wait.deadlineAtMs;
    if (value !== undefined) {
      deadline = Math.min(deadline ?? Infinity, value);
    }
    if (scope.wait.settlesCancellation) {
      break;
    }
  }
  return deadline;
}

export function assertSqliteDatabaseAdmissionWaitActive(): void {
  try {
    for (let scope = admissionWait.getStore(); scope; scope = scope.parent) {
      if (!scope.active) {
        continue;
      }
      if (scope.wait.settlesCancellation) {
        return;
      }
      scope.wait.assertActive?.();
    }
  } catch (error) {
    throw wrapSqliteWorkerError(
      "SQLite admission facts exchange cancelled by its caller",
      "unavailable",
      error,
    );
  }
}

export function hasSqliteDatabaseAdmissionWait(): boolean {
  return admissionWait.getStore() !== undefined;
}
