// Shared by Commander registration and command discovery before runtime bootstrap.
export const UPDATE_FULL_INTEGRITY_HELP =
  "Prepared updates cannot run full migration checks; after switching to dev, use openclaw doctor --fix --full-integrity-check for remaining migrations";
export const UPDATE_OPTION_SPECS: readonly [
  flags: string,
  description: string,
  defaultValue?: boolean,
][] = [
  ["--json", "Output result as JSON", false],
  ["--no-restart", "Skip updater restart (package Gateways may restart themselves)"],
  ["--dry-run", "Preview update actions without making changes", false],
  ["--full-integrity-check", UPDATE_FULL_INTEGRITY_HELP, false],
  [
    "--admission <auto|installed>",
    "Select candidate or installed admission checks (default: auto)",
  ],
  ["--channel <stable|extended-stable|beta|dev>", "Persist update channel (git + npm)"],
  [
    "--tag <dist-tag|version|spec>",
    "Select an exact Git release or a package dist-tag, version, or spec for this update",
  ],
  ["--timeout <seconds>", "Set an overall update budget in seconds"],
  ["--drain-timeout <seconds>", "Set the immutable activation drain budget before interruption"],
  [
    "--sha <commit>",
    "Prepare an exact commit from a Git checkout or adopted immutable installation",
  ],
  ["--yes", "Skip confirmation prompts (non-interactive)", false],
  [
    "--reapply-local-overrides",
    "Reapply trusted local dist edits the first time you switch a global install to a newer dev build; for other prepared updates, reapply them yourself",
    false,
  ],
  ["--accept-capabilities", "Accept widened plugin capabilities", false],
];
