import { resolveCliParentCommandPath } from "./parent-command-path.js";

export function isConfigMachineOutput(argv: readonly string[]): boolean {
  const subcommand = resolveCliParentCommandPath(argv, "config")?.[1];
  return subcommand === "get" || subcommand === "file" || subcommand === "schema";
}

export function isConfigSetJsonParseOnly(argv: readonly string[]): boolean {
  const terminator = argv.indexOf("--", 2);
  const options = new Set(argv.slice(2, terminator < 0 ? undefined : terminator));
  return options.has("--json") && !options.has("--dry-run");
}
