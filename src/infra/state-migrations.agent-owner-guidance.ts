import fs from "node:fs";
import { formatCliCommand } from "../cli/command-format.js";
import { quoteCliArg, quotePowerShellArg } from "../cli/quote-cli-arg.js";
import { collectNestedErrorCandidates } from "./error-graph-internal.js";
import {
  formatSqliteReadOnlyInspectionFailure,
  isSqliteCorruptionError,
} from "./sqlite-error-diagnostics.js";
import { resolveSqliteDatabaseFilePaths } from "./sqlite-files.js";
import { isTerminalSqliteIntegrityError } from "./sqlite-integrity.js";
import { planSqliteRecoveryMoves } from "./sqlite-recovery-files.js";

export function formatAgentDatabaseRecoveryCommand(
  agentId: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return formatCliCommand(
    `openclaw doctor --session-sqlite recover --session-sqlite-agent ${quoteCliArg(agentId)}`,
    env,
  );
}

export function formatAgentDatabaseRecoveryHint(
  agentId: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const command = formatAgentDatabaseRecoveryCommand(agentId, env);
  return `Stop the Gateway, back up this database and its SQLite sidecars, then run "${command}" against the same state/config. Recovery repairs supported index corruption or preserves damaged files with a .corrupt-<timestamp> suffix. Restore a verified backup if you need the previous sessions, then restart the Gateway.`;
}

function hasCorruptAgentDatabaseFailure(error: unknown): boolean {
  if (formatSqliteReadOnlyInspectionFailure(error).includes("creating its private snapshot:")) {
    return false;
  }
  return (
    isSqliteCorruptionError(error) ||
    collectNestedErrorCandidates(error).some(
      (candidate) => candidate instanceof Error && isTerminalSqliteIntegrityError(candidate),
    )
  );
}

export function formatAgentDatabaseCorruptionRepairHint(
  agentId: string,
  error: unknown,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return hasCorruptAgentDatabaseFailure(error)
    ? formatAgentDatabaseRecoveryHint(agentId, env)
    : undefined;
}

export function formatAgentDatabaseRecoveryCommandHint(
  agentId: string,
  error: unknown,
  options: { env?: NodeJS.ProcessEnv; confirmedEmpty?: boolean } = {},
): string | undefined {
  if (!options.confirmedEmpty && !hasCorruptAgentDatabaseFailure(error)) {
    return undefined;
  }
  const command = formatAgentDatabaseRecoveryCommand(agentId, options.env);
  return `Stop the Gateway and back up this agent database together with its SQLite sidecars (-wal, -journal). Recover this agent database with "${command}".`;
}

export function formatAgentDatabaseOwnershipRepairHint(pathname: string): string {
  const moves = planSqliteRecoveryMoves(
    resolveSqliteDatabaseFilePaths(pathname).filter((file) =>
      fs.lstatSync(file, { throwIfNoEntry: false }),
    ),
  );
  moves.sort((a, b) => Number(a.sourcePath === pathname) - Number(b.sourcePath === pathname));
  const action = moves
    .map(({ sourcePath, destinationPath }) =>
      process.platform === "win32"
        ? `Move-Item -LiteralPath ${quotePowerShellArg(sourcePath)} -Destination ${quotePowerShellArg(destinationPath)} -ErrorAction Stop`
        : `mv -n -- ${quoteCliArg(sourcePath)} ${quoteCliArg(destinationPath)}`,
    )
    .join(process.platform === "win32" ? "; " : " && ");
  return `Preserve and inspect this database before accepting a fresh agent. With all OpenClaw processes stopped, the explicit quarantine move is${process.platform === "win32" ? " (PowerShell)" : ""}:\n${action}\nThen run openclaw doctor --fix and restart the Gateway.`;
}
