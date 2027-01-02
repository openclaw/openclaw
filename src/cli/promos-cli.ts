import type { Command } from "commander";
import { defaultRuntime } from "../runtime.js";
import { runCommandWithRuntime } from "./cli-utils.js";
import { formatDocsHelp } from "./help-format.js";
import { applyParentDefaultHelpAction } from "./program/parent-default-help.js";

export function registerPromosCli(program: Command) {
  const promos = program
    .command("promos")
    .description("Discover and claim promotional model offers from ClawHub")
    .addHelpText("after", () => formatDocsHelp("/cli/promos"));
  applyParentDefaultHelpAction(promos.helpCommand(true));

  promos
    .command("list")
    .description("List active promotions")
    .option("--json", "Output JSON", false)
    .action(async (opts: { json?: boolean }) => {
      await runCommandWithRuntime(defaultRuntime, async () => {
        const { promosListCommand } = await import("../commands/promos/list.js");
        await promosListCommand(opts, defaultRuntime);
      });
    });

  promos
    .command("claim")
    .description("Claim a promotion: set up provider auth and register its models")
    .argument("<slug>", "Promotion slug from `openclaw promos list`")
    .option("--api-key <key>", "Provider API key for non-interactive setup")
    .option("--set-default", "Set the promotion's suggested model as default without asking", false)
    .option("--json", "Output JSON", false)
    .action(
      async (slug: string, opts: { apiKey?: string; setDefault?: boolean; json?: boolean }) => {
        await runCommandWithRuntime(defaultRuntime, async () => {
          const { promosClaimCommand } = await import("../commands/promos/claim.js");
          await promosClaimCommand(slug, opts, defaultRuntime);
        });
      },
    );
}
