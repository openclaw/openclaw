import { formatCliCommand } from "../cli/command-format.js";

export function formatFullArchiveNote(
  scope: string,
  condition = "With the default SQLite storage",
): string {
  return `${scope} ${condition}, you also need a full archive from ${formatCliCommand("openclaw backup create")} to start the Gateway on another computer with the restored shared database.`;
}

export function formatVerifiedSharedDatabaseNote(): string {
  return formatFullArchiveNote(
    "This check covers only the database.",
    "If OpenClaw 2026.11.5 or later made this backup",
  );
}
