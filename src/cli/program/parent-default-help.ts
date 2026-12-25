import type { Command } from "commander";
import { formatCliCommand } from "../command-format.js";
import { inheritOptionFromParent } from "../command-options.js";
import { getCommanderCommandPath } from "./commander-parse-facts.js";

const parentDefaultHelpCommands = new WeakSet<Command>();

export function applyParentDefaultHelpAction(parent: Command): void {
  parentDefaultHelpCommands.add(parent);
  parent.action(async () => {
    const json = inheritOptionFromParent<boolean>(parent, "json") ?? parent.getOptionValue("json");
    if (json === true) {
      const [{ defaultRuntime, writeRuntimeJson }, { formatCliJsonFailure }] = await Promise.all([
        import("../../runtime.js"),
        import("../failure-output.js"),
      ]);
      const commandPath = getCommanderCommandPath(parent).join(" ");
      const helpCmd = formatCliCommand(`openclaw ${commandPath ? `${commandPath} ` : ""}--help`);
      writeRuntimeJson(defaultRuntime, formatCliJsonFailure(`Missing subcommand. Try: ${helpCmd}`));
      process.exitCode = 1;
      return;
    }
    const previous = process.env.OPENCLAW_SUPPRESS_HELP_BANNER;
    process.env.OPENCLAW_SUPPRESS_HELP_BANNER = "1";
    try {
      parent.outputHelp();
    } finally {
      if (previous === undefined) {
        delete process.env.OPENCLAW_SUPPRESS_HELP_BANNER;
      } else {
        process.env.OPENCLAW_SUPPRESS_HELP_BANNER = previous;
      }
    }
    process.exitCode = 0;
  });
}

export function isParentDefaultHelpAction(parent: Command): boolean {
  return parentDefaultHelpCommands.has(parent);
}
