import type { Command } from "commander";
import { hasMachineOutputOption } from "./machine-output-argv.js";
import { resolveCliParentCommandPath } from "./parent-command-path.js";

export function isSkillsMachineOutput(argv: readonly string[], command?: Command): boolean {
  return (
    resolveCliParentCommandPath(argv, "skills")?.[1] === "verify" &&
    !hasMachineOutputOption(argv, "--card", command)
  );
}
