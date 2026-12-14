import type { Command } from "commander";

const parentDefaultHelpCommands = new WeakSet<Command>();

export function applyParentDefaultHelpAction(parent: Command): void {
  parentDefaultHelpCommands.add(parent);
  parent.action(() => {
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
