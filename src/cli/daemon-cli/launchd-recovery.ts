import { assertNoSystemLaunchDaemonOwnership } from "../../daemon/launchd-system.js";
// macOS LaunchAgent recovery helper for daemon lifecycle commands.
import {
  formatLaunchAgentGuiSessionError,
  launchAgentPlistExists,
  repairLaunchAgentBootstrap,
  resolveLaunchAgentLabel,
} from "../../daemon/launchd.js";
import { withGatewayServiceOperationLock } from "../../daemon/service-operation-lock.js";
import type {
  GatewayService,
  GatewayServiceControlArgs,
  GatewayServiceEnv,
} from "../../daemon/service-types.js";

export async function repairAppGatewayInstall(json?: boolean): Promise<boolean> {
  const { createDaemonInstallActionContext, resolveDaemonInstallBlockMessage } =
    await import("./shared.js");
  if (process.env.OPENCLAW_WRAPPER?.trim() || resolveDaemonInstallBlockMessage("gateway")) {
    return false;
  }
  const { resolveGatewayService, restoreAppGatewayLauncher } =
    await import("../../daemon/service.js");
  const { stdout, warnings, emit, fail } = createDaemonInstallActionContext(json);
  try {
    if (!(await restoreAppGatewayLauncher(process.env, "install"))) {
      return false;
    }
  } catch (error) {
    fail(`Gateway launcher repair failed: ${String(error)}`);
    return true;
  }
  const service = resolveGatewayService();
  const { installDaemonServiceAndEmit } = await import("./response.js");
  await installDaemonServiceAndEmit({
    serviceNoun: "Gateway",
    service,
    warnings,
    emit,
    fail,
    install: async () => {
      await service.restart({ env: process.env, stdout, preserveDefinition: true });
    },
  });
  return true;
}

const LAUNCH_AGENT_RECOVERY_MESSAGE =
  "Gateway LaunchAgent was installed but not loaded; re-bootstrapped launchd service.";

/** Re-bootstrap an installed but unloaded LaunchAgent after a daemon start/restart command. */
export async function recoverInstalledLaunchAgent<TResult extends "started" | "restarted">(params: {
  result: TResult;
  repairMissingNode?: boolean;
  deadline?: GatewayServiceControlArgs["deadline"];
  env?: Record<string, string | undefined>;
}): Promise<{
  result: TResult;
  loaded: true;
  message: string;
} | null> {
  if (process.platform !== "darwin") {
    return null;
  }
  const env = params.env ?? process.env;
  // Check host-wide ownership even when no user plist exists. Otherwise start
  // and restart would report "not installed" for a gateway already supervised
  // by a same-label system LaunchDaemon.
  await assertNoSystemLaunchDaemonOwnership(resolveLaunchAgentLabel(env));
  const plistExists = await launchAgentPlistExists(env).catch(() => false);
  if (!plistExists) {
    return null;
  }
  const repaired = await withGatewayServiceOperationLock(env, async () => {
    const result = await repairLaunchAgentBootstrap({
      env,
      deadline: params.deadline,
      repairMissingNode: params.repairMissingNode ?? true,
    }).catch(() => ({ ok: false as const, status: "bootstrap-failed" as const }));
    if (result.ok) {
      const { clearLaunchAgentOperatorDisable } =
        await import("../../daemon/launchd-operator-disable.js");
      await clearLaunchAgentOperatorDisable(env);
    }
    return result;
  });
  if (!repaired.ok) {
    if (
      repaired.status === "system-launchdaemon-conflict" ||
      repaired.status === "system-launchdaemon-unverifiable"
    ) {
      throw new Error(repaired.detail);
    }
    if (repaired.status === "gui-session-unavailable") {
      const actionHint =
        params.result === "started" ? "openclaw gateway start" : "openclaw gateway restart";
      throw new Error(
        formatLaunchAgentGuiSessionError({
          detail: repaired.detail,
          domain: repaired.domain,
          actionHint,
        }),
      );
    }
    return null;
  }
  return {
    result: params.result,
    loaded: true,
    message: LAUNCH_AGENT_RECOVERY_MESSAGE,
  };
}

/** An explicit Gateway start also restores login startup for a held job started externally. */
export async function resumeOperatorDisabledLaunchAgent(
  target: { serviceNoun: string; service: GatewayService },
  env: GatewayServiceEnv,
  stdout: NodeJS.WritableStream,
): Promise<void> {
  if (target.serviceNoun !== "Gateway" || process.platform !== "darwin") {
    return;
  }
  const { isLaunchAgentOperatorDisabled } =
    await import("../../daemon/launchd-operator-disable.js");
  if (await isLaunchAgentOperatorDisabled(env)) {
    // Native start enables and kickstarts without replacing the running process.
    await target.service.start({ env, stdout });
  }
}
