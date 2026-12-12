// Legacy `daemon` command registration, backed by the same Gateway service commands.
import type { Command } from "commander";
import { formatDocsLink } from "../../../packages/terminal-core/src/links.js";
import { theme } from "../../../packages/terminal-core/src/theme.js";
import { isGatewayMachineOutput } from "../gateway-cli/output-mode.js";
import { setCommandJsonMode } from "../program/json-mode.js";
import { addGatewayServiceCommands } from "./register-service-commands.js";

/** Register the legacy daemon command group. */
export function registerDaemonCli(program: Command) {
  const daemon = program
    .command("daemon")
    .description("Manage the Gateway service (launchd/systemd/schtasks)")
    .option("--port <port>", "Local Gateway port")
    .option("--json", "Output JSON", false)
    .addHelpText(
      "after",
      () =>
        `\n${theme.muted("Docs:")} ${formatDocsLink("/cli/gateway", "docs.openclaw.ai/cli/gateway")}\n`,
    );

  setCommandJsonMode(daemon, "output", ({ argv }) => isGatewayMachineOutput(argv));
  addGatewayServiceCommands(daemon, {
    statusDescription: "Show service install status + check connectivity/capability",
  });
}
