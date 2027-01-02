import type { Command } from "commander";
import { formatDocsHelp } from "./help-format.js";
import { applyParentDefaultHelpAction } from "./program/parent-default-help.js";
import { registerQrCli } from "./qr-cli.js";

export function registerClawbotCli(program: Command) {
  const clawbot = program
    .command("clawbot")
    .description("Legacy clawbot command aliases")
    .addHelpText("after", () => formatDocsHelp("/cli/clawbot"));
  applyParentDefaultHelpAction(clawbot.helpCommand(true));
  registerQrCli(clawbot);
}
