import { readStringValue } from "@openclaw/normalization-core/string-coerce";
import { Option, type Command } from "commander";
import { formatDocsLink } from "../../../packages/terminal-core/src/links.js";
import { theme } from "../../../packages/terminal-core/src/theme.js";
import type { RuntimeEnv } from "../../runtime.js";
import { runCommandWithRuntime } from "../cli-utils.js";
import { hasExplicitOptions, listExplicitOptionFlagsExcept } from "../command-options.js";
import { shouldStartLocalOnboarding } from "../fresh-install-config.js";
import {
  registerOnboardAuthOptions,
  registerOnboardFlowOptions,
  registerOnboardGatewayOptions,
  registerOnboardRemoteOptions,
  registerOnboardRuntimeOptions,
  runOnboardCommand,
} from "./register.onboard.js";

const ASK_OPTION_NAMES = new Set(["message", "yes", "json"]);
const BASELINE_OPTION_NAMES = new Set(["baseline", "workspace", "skipBootstrap", "json"]);

async function runAskOpenClawEntry(
  options: Record<string, unknown>,
  runtime: RuntimeEnv,
): Promise<void> {
  const { runAskOpenClaw } = await import("../../commands/ask-openclaw.js");
  await runAskOpenClaw(
    { message: readStringValue(options.message), json: Boolean(options.json) },
    runtime,
  );
}

function addAskOptions(command: Command): Command {
  return (
    command
      .option("-m, --message <text>", "Ask OpenClaw one request")
      // Accepted for scripts written before 2026.12; changes now use normal approvals.
      .addOption(new Option("--yes").hideHelp().default(false))
      .option("--json", "Output status, or the --message reply, as JSON", false)
  );
}

export function registerSetupCommand(program: Command): void {
  const command = program
    .command("setup")
    .description("Chat with OpenClaw; onboard when setup is incomplete")
    .option("--explain-error <text>", "Explain a redacted error locally without a model")
    .addHelpText(
      "after",
      () =>
        `\n${theme.heading("Examples:")}\n` +
        `  ${theme.command("openclaw setup")}\n` +
        `    ${theme.muted("Chat with OpenClaw, or onboard when setup is incomplete.")}\n` +
        `  ${theme.command('openclaw setup -m "status"')}\n` +
        `    ${theme.muted("Ask OpenClaw one request.")}\n` +
        `  ${theme.command("openclaw setup --wizard")}\n` +
        `    ${theme.muted("Run full onboarding.")}\n\n` +
        `${theme.muted("Docs:")} ${formatDocsLink("/cli/setup", "docs.openclaw.ai/cli/setup")}\n`,
    )
    .option(
      "--workspace <dir>",
      "Workspace proposal for guided setup; persisted by baseline/classic/non-interactive setup",
    )
    .option("--agent-name <name>", "Name for the first agent (or team coordinator)")
    .option("--team", "Create a coordinator with researcher, writer, and reviewer specialists")
    .option("--wizard", "Run interactive onboarding", false)
    .option(
      "--terminal-path <launcher>",
      "Expose an app-managed CLI in new terminals; do not run setup",
    )
    .option(
      "--baseline",
      "Create baseline config/workspace/session folders without onboarding",
      false,
    )
    .option(
      "--reset",
      "Reset config + credentials + sessions before running onboarding (workspace only with --reset-scope full)",
    )
    .option("--reset-scope <scope>", "Reset scope: config|config+creds+sessions|full")
    .option("--non-interactive", "Run onboarding without prompts", false);
  registerOnboardFlowOptions(command);

  registerOnboardAuthOptions(command);
  registerOnboardGatewayOptions(command);
  registerOnboardRuntimeOptions(command, "setup");
  registerOnboardRemoteOptions(command);

  addAskOptions(command).action(async (rawOptions, commandRuntime: Command) => {
    const { defaultRuntime, writeRuntimeJson } = await import("../../runtime.js");
    await runCommandWithRuntime(defaultRuntime, async () => {
      const options = rawOptions as Record<string, unknown>;
      if (typeof options.explainError === "string") {
        const unsupported = listExplicitOptionFlagsExcept(
          commandRuntime,
          new Set(["explainError", "json"]),
        );
        if (unsupported.length > 0) {
          throw new Error(
            "--explain-error cannot be combined with: " + unsupported.join(", ") + ".",
          );
        }
        const { explainSystemAgentError } = await import("../explain-error.js");
        const reply = explainSystemAgentError(options.explainError);
        if (options.json) {
          writeRuntimeJson(defaultRuntime, { reply });
        } else {
          defaultRuntime.log(reply);
        }
        return;
      }
      if (options.terminalPath !== undefined) {
        if (typeof options.terminalPath !== "string") {
          throw new Error("--terminal-path requires an app-managed launcher path.");
        }
        const unsupported = listExplicitOptionFlagsExcept(
          commandRuntime,
          new Set(["terminalPath"]),
        );
        if (unsupported.length > 0) {
          throw new Error(
            "--terminal-path cannot be combined with: " + unsupported.join(", ") + ".",
          );
        }
        const { installDesktopTerminalPath } = await import("../../daemon/terminal-cli.js");
        defaultRuntime.log(await installDesktopTerminalPath(options.terminalPath, process.env));
        return;
      }
      const hasOnboardingFlag =
        listExplicitOptionFlagsExcept(commandRuntime, ASK_OPTION_NAMES).length > 0;
      const hasAskRequest = hasExplicitOptions(commandRuntime, ["message", "yes"]);
      let configured = false;
      if (!hasOnboardingFlag && !hasAskRequest) {
        const { readConfigFileSnapshot } = await import("../../config/config.js");
        configured = !(await shouldStartLocalOnboarding(await readConfigFileSnapshot()));
      }
      if (
        !hasOnboardingFlag &&
        (hasAskRequest ||
          (configured && ((process.stdin.isTTY && process.stdout.isTTY) || Boolean(options.json))))
      ) {
        await runAskOpenClawEntry(options, defaultRuntime);
        return;
      }
      if (options.baseline) {
        const unsupportedOptions = listExplicitOptionFlagsExcept(
          commandRuntime,
          BASELINE_OPTION_NAMES,
        );
        if (unsupportedOptions.length > 0) {
          const { rejectOnboardingOption } = await import("../../commands/onboard-options.js");
          const message = `--baseline cannot be combined with: ${unsupportedOptions.join(", ")}.`;
          rejectOnboardingOption({ json: options.json === true }, defaultRuntime, message);
          return;
        }
        const { setupCommand } = await import("../../commands/setup.js");
        await setupCommand(
          {
            workspace: readStringValue(options.workspace),
            skipBootstrap: options.skipBootstrap === true,
            json: Boolean(options.json),
          },
          defaultRuntime,
        );
        return;
      }
      await runOnboardCommand(options, commandRuntime, defaultRuntime);
    });
  });

  addAskOptions(
    program.command("crestodian", { hidden: true }).description("Deprecated: use openclaw setup"),
  ).action(async (options) => {
    const { defaultRuntime } = await import("../../runtime.js");
    await runCommandWithRuntime(defaultRuntime, async () => {
      await runAskOpenClawEntry(options as Record<string, unknown>, defaultRuntime);
    });
  });
}
