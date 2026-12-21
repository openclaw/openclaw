import { isConfigReadFailure } from "../config/io.invalid-config.js";
import { isPluginPackagingRuntimeOutputInvalidConfigSnapshot } from "../config/recovery-policy.js";
import type { ConfigFileSnapshot } from "../config/types.js";
import { formatCliCommand } from "./command-format.js";

export function formatConfigSourceRepairHint(): string {
  return [
    "Edit the config file or check for .last-good and .bak backups beside it.",
    "If a backup has the settings you want, save the broken file separately, then copy the backup over it.",
    `Run \`${formatCliCommand("openclaw config validate")}\` to check the result.`,
  ].join(" ");
}

export function formatUnparseableConfigNextSteps(): string {
  return `${formatConfigSourceRepairHint()} To start over, move the config file aside and run ${formatCliCommand("openclaw onboard")}.`;
}

export function formatInvalidConfigRepairHint(
  snapshot: Pick<
    ConfigFileSnapshot,
    "valid" | "issues" | "warnings" | "legacyIssues" | "readError"
  >,
  doctorMessage: string,
): string {
  if (isConfigReadFailure(snapshot)) {
    return "Resolve the read error shown above, then retry.";
  }
  if (snapshot.issues.some((issue) => issue.errorCode === "CONFIG_SOURCE_INVALID")) {
    return formatConfigSourceRepairHint();
  }
  return isPluginPackagingRuntimeOutputInvalidConfigSnapshot(snapshot)
    ? formatPluginPackagingRuntimeOutputRecoveryHint()
    : `Run \`${formatCliCommand("openclaw doctor --fix")}\` ${doctorMessage}`;
}

export function formatInvalidConfigRecoveryHint(): string {
  return [
    `Run "${formatCliCommand("openclaw doctor --fix")}" to repair, then retry.`,
    "If startup is still blocked, inspect the adjacent .bak backup before restoring it manually.",
  ].join("\n");
}

export function formatPluginPackagingRuntimeOutputRecoveryHint(): string {
  return [
    "This is a plugin packaging issue, not a local config problem.",
    "Update or reinstall the plugin after the publisher ships compiled JavaScript, or disable/uninstall the plugin until then.",
  ].join("\n");
}
