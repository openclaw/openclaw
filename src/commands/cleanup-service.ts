import { formatCliCommand } from "../cli/command-format.js";
import { isNixMode } from "../config/config.js";
import { resolveGatewayService } from "../daemon/service.js";
import { shouldCleanupLegacySystemdGateway } from "../daemon/systemd-service-files.js";
import { formatErrorMessage } from "../infra/errors.js";
import type { RuntimeEnv } from "../runtime.js";

export async function stopGatewayForCleanup(
  runtime: RuntimeEnv,
  operation: "reset" | "uninstall",
): Promise<boolean> {
  const uninstall = operation === "uninstall";
  if (isNixMode) {
    if (uninstall) {
      runtime.error(
        `Nix mode detected; service uninstall is disabled. Manage the service through your Nix profile instead, then run ${formatCliCommand("openclaw status")} to verify.`,
      );
    }
    return !uninstall;
  }
  const reportFailure = (label: string, error: unknown, nextStep: string) => {
    runtime.error(
      uninstall
        ? `${label}: ${formatErrorMessage(error)}. Run ${formatCliCommand("openclaw gateway status --deep")} ${nextStep}.`
        : `${label}: ${String(error)}`,
    );
  };
  const service = resolveGatewayService();
  let loaded;
  try {
    if (uninstall && (await service.isAbsent?.({ env: process.env }))) {
      runtime.error("No Gateway service to remove. Continuing uninstall.");
      return true;
    }
    loaded = await service.isLoaded({ env: process.env });
  } catch (err) {
    reportFailure("Gateway service check failed", err, "for service diagnostics");
    return false;
  }
  let stopped = true;
  if (
    loaded &&
    !(uninstall && process.platform === "linux" && shouldCleanupLegacySystemdGateway(process.env))
  ) {
    try {
      await service.stop({ env: process.env, stdout: process.stdout });
    } catch (err) {
      stopped = false;
      reportFailure("Gateway stop failed", err, "before retrying uninstall");
    }
  } else if (uninstall && !loaded) {
    runtime.log(`Gateway service ${service.notLoadedText}.`);
  }
  if (uninstall) {
    try {
      await service.uninstall({ env: process.env, stdout: process.stdout });
    } catch (err) {
      reportFailure("Gateway uninstall failed", err, "for the service state");
      return false;
    }
  }
  return stopped;
}
