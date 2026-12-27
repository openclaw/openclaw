import { spawnSync } from "node:child_process";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { runtimeProcessEntrypoints } from "../infra/runtime-process-entrypoints.js";
import { resolveRuntimeWorkerArgv, resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { assertSqliteIntegrityInWorker } from "../infra/sqlite-integrity-worker.js";
import { readSqliteInspectionBudget } from "../infra/sqlite-readonly-worker.js";
import { createSqliteTerminalOpenLatch } from "../infra/sqlite-terminal-open-latch.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { agentDatabaseMaintenanceAuthority } from "./openclaw-agent-db-maintenance-authority.js";
import { OPENCLAW_SQLITE_BUSY_TIMEOUT_MS } from "./openclaw-state-db-contract.js";

export const agentDatabaseTerminalOpens = resolveGlobalSingleton(
  Symbol.for("openclaw.agentDatabaseTerminalOpens"),
  () => {
    const hooks: { close?: (pathname: string, error: Error) => void } = {};
    const latch = createSqliteTerminalOpenLatch({
      closeByPath: (pathname, error) => hooks.close?.(pathname, error),
    });
    return Object.assign(latch, { hooks });
  },
);

export function assertAgentDatabaseTerminalOpenAllowed(pathname: string): void {
  const failure = agentDatabaseTerminalOpens.get(pathname);
  if (
    failure &&
    !(
      failure.name === "AgentDatabaseAdmissionError" &&
      agentDatabaseMaintenanceAuthority.getStore() !== undefined
    )
  ) {
    throw failure;
  }
}

export function revalidateAgentDatabaseTerminalOpen(pathname: string): void {
  const failure = agentDatabaseTerminalOpens.peek(pathname);
  if (failure?.name === "SqliteIntegrityError") {
    const workerUrl = resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.databaseVerify);
    const child = spawnSync(
      process.execPath,
      [...resolveRuntimeWorkerArgv(workerUrl), "--openclaw-database-verify-sync", pathname],
      {
        timeout: readSqliteInspectionBudget("integrity check", pathname).timeoutMs,
        killSignal: "SIGKILL",
        stdio: "ignore",
      },
    );
    if (child.error || child.status !== 0) {
      throw failure;
    }
    agentDatabaseTerminalOpens.clear(pathname);
  }
  assertAgentDatabaseTerminalOpenAllowed(pathname);
}

export async function revalidateAgentDatabaseTerminalOpenAsync(
  pathname: string,
  assertCurrent?: () => void,
  signal: AbortSignal = new AbortController().signal,
): Promise<void> {
  const failure = agentDatabaseTerminalOpens.peek(pathname);
  if (failure?.name === "SqliteIntegrityError") {
    await assertSqliteIntegrityInWorker(
      pathname,
      resolveTimeoutMs("database.sqlite.busy", OPENCLAW_SQLITE_BUSY_TIMEOUT_MS),
      signal,
    );
    assertCurrent?.();
    if (agentDatabaseTerminalOpens.peek(pathname) === failure) {
      agentDatabaseTerminalOpens.clear(pathname);
    }
  }
  assertCurrent?.();
  assertAgentDatabaseTerminalOpenAllowed(pathname);
}
