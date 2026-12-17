import { formatCliCommand } from "../cli/command-format.js";
import { isNixMode } from "../config/config.js";
import { resolveGatewayService } from "../daemon/service.js";
import { formatErrorMessage } from "../infra/errors.js";
import type { RuntimeEnv } from "../runtime.js";

export async function stopGatewayForCleanup(
  runtime: RuntimeEnv,
  operation: "reset" | "uninstall" | "uninstall-with-data",
): Promise<boolean> {
  const uninstall = operation !== "reset";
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
  if (loaded && (!uninstall || (process.platform !== "linux" && process.platform !== "darwin"))) {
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
      const result = await service.uninstall({ env: process.env, stdout: process.stdout });
      if (result === "legacy-running" && operation === "uninstall-with-data") {
        runtime.error("Stop the old service before removing your data, then retry uninstall.");
        return false;
      }
    } catch (err) {
      reportFailure("Gateway uninstall failed", err, "for the service state");
      return false;
    }
  }
  return stopped;
}
