import { isConfigReadFailure } from "../config/io.invalid-config.js";
import { findJsonRootSuffix } from "../config/io.recovery.js";
import { isPluginPackagingRuntimeOutputInvalidConfigSnapshot } from "../config/recovery-policy.js";
import type { ConfigFileSnapshot } from "../config/types.js";
import { formatCliCommand } from "./command-format.js";

export function formatConfigSourceRepairHint(
  snapshot: ConfigFileSnapshot,
  recoveryFailed = false,
): string | undefined {
  const issue = snapshot.issues.find((item) => item.errorCode === "CONFIG_SOURCE_INVALID");
  if (!issue) {
    return undefined;
  }
  if (issue.source !== snapshot.path) {
    return "Fix the include error shown above.";
  }
  if (!recoveryFailed && snapshot.raw && findJsonRootSuffix(snapshot.raw)) {
    return `Try ${formatCliCommand("openclaw doctor --fix")} to remove the extra text before the config.`;
  }
  return formatUnparseableConfigNextSteps(snapshot.path, recoveryFailed);
}

export function formatUnparseableConfigNextSteps(
  configPath: string,
  recoveryFailed: boolean,
): string {
  const manual = `Edit the config file or check the backups ${configPath}.last-good and ${configPath}.bak. If one has the settings you want, save the broken file separately, then copy the backup over it.`;
  return recoveryFailed
    ? `${manual} Run \`${formatCliCommand("openclaw config validate")}\` to check the result. To start over, move the config file aside and run ${formatCliCommand("openclaw onboard")}.`
    : manual;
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
    return `Edit the config file to correct the reported error, then rerun \`${formatCliCommand("openclaw config validate")}\`. To try automatic recovery first, run \`${formatCliCommand("openclaw doctor --fix")}\`.`;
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
