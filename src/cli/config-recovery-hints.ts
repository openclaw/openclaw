import { collectConfigRuntimeEnvVars, pickConfigEnvValues } from "../config/config-env-values.js";
import { isConfigReadFailure } from "../config/io.invalid-config.js";
import { findJsonRootSuffix } from "../config/io.recovery.js";
import { formatConfigRecoveryCommand } from "../config/recovery-command.js";
import { isPluginPackagingRuntimeOutputInvalidConfigSnapshot } from "../config/recovery-policy.js";
import type { ConfigFileSnapshot } from "../config/types.js";
import { formatCliCommand } from "./command-format.js";

export function formatSnapshotRecoveryCommand(
  snapshot: ConfigFileSnapshot,
  command: string,
): string {
  const fileProfile = pickConfigEnvValues(collectConfigRuntimeEnvVars(snapshot.sourceConfig), [
    "OPENCLAW_PROFILE",
  ]).OPENCLAW_PROFILE;
  return formatConfigRecoveryCommand(command, process.env, {
    profile: fileProfile,
    port: snapshot.sourceConfig?.gateway?.port,
  });
}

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
    return `Try ${formatSnapshotRecoveryCommand(snapshot, "openclaw doctor --fix")} to remove the extra text before the config.`;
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
  snapshot: ConfigFileSnapshot,
  doctorMessage: string,
): string {
  if (isConfigReadFailure(snapshot)) {
    return "Resolve the read error shown above, then retry.";
  }
  const sourceHint = formatConfigSourceRepairHint(snapshot);
  if (sourceHint) {
    return sourceHint;
  }
  return isPluginPackagingRuntimeOutputInvalidConfigSnapshot(snapshot)
    ? formatPluginPackagingRuntimeOutputRecoveryHint()
    : `Run \`${formatSnapshotRecoveryCommand(snapshot, "openclaw doctor --fix")}\` ${doctorMessage}`;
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
