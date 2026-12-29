import { formatCliCommand } from "../cli/command-format.js";

export function formatFullArchiveNote(scope: string): string {
  return `${scope} With the default SQLite storage, you also need a full archive from ${formatCliCommand("openclaw backup create")} to start the Gateway on another computer with the restored shared database.`;
}
