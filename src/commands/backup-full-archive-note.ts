import { formatCliCommand } from "../cli/command-format.js";
import type { RuntimeEnv } from "../runtime.js";
import { CLIENT_CREDENTIAL_CUTOVER_SCHEMA_VERSION } from "../state/openclaw-state-db-contract.js";

export function formatFullArchiveNote(scope: string): string {
  return `${scope} With the default SQLite storage, you also need a full archive from ${formatCliCommand("openclaw backup create")} to start the Gateway on another computer with the restored shared database.`;
}

export function logVerifiedSharedDatabaseNote(runtime: RuntimeEnv, userVersion: number): void {
  if (userVersion >= CLIENT_CREDENTIAL_CUTOVER_SCHEMA_VERSION) {
    runtime.log(formatFullArchiveNote("This check covers only the database."));
  }
}
