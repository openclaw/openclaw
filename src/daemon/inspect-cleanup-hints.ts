import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { quoteCliArg } from "../cli/quote-cli-arg.js";
import type { ExtraGatewayService } from "./inspect-files.js";

export function renderGatewayServiceCleanupHints(
  services: readonly ExtraGatewayService[] = [],
): string[] {
  const hints: string[] = [];

  for (const service of services) {
    switch (service.platform) {
      case "darwin": {
        const plistPath = service.sourcePath;
        const domain =
          service.scope === "system" && plistPath?.startsWith("/Library/LaunchDaemons/")
            ? "system"
            : "gui/$UID";
        const launchctlCommand = domain === "system" ? "sudo launchctl" : "launchctl";
        if (service.marker === "clawdbot" && !service.legacy) {
          hints.push(
            terminalText`${launchctlCommand} print ${domain}/${quoteCliArg(service.label)}`,
          );
          break;
        }
        hints.push(
          terminalText`${launchctlCommand} bootout ${domain}/${quoteCliArg(service.label)}`,
        );
        if (plistPath) {
          const removeCommand = service.scope === "system" ? "sudo rm" : "rm";
          hints.push(terminalText`${removeCommand} ${quoteCliArg(plistPath)}`);
        }
        break;
      }
      case "linux": {
        const systemctlCommand = `systemctl --${service.scope}`;
        const unit = quoteCliArg(service.label);
        hints.push(
          terminalText`${systemctlCommand} status -- ${unit}`,
          terminalText`${systemctlCommand} cat -- ${unit}`,
        );
        break;
      }
      case "win32":
        if (service.windowsStartupEntry) {
          hints.push(
            terminalText`Get-Item -LiteralPath '${service.windowsStartupEntry.replaceAll("'", "''")}'`,
          );
          break;
        }
        if (/^[A-Za-z0-9_. ()\\/-]+$/.test(service.label)) {
          hints.push(terminalText`schtasks /Query /TN "${service.label}" /V /FO LIST`);
        }
        break;
    }
  }

  return hints;
}
