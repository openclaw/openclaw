import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { resolveGatewayService } from "../../../daemon/service.js";
import { isSystemdUserServiceAvailable } from "../../../daemon/systemd.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import type { RuntimeEnv } from "../../../runtime.js";
import { closeOpenClawAgentDatabasesAsync } from "../../../state/openclaw-agent-db-lifecycle.js";
import { gatewayInstallErrorHint } from "../../daemon-install-helpers.js";
import { resolveGatewayInstallToken } from "../../gateway-install-token.js";
import { prepareGatewayServiceInstall } from "../../gateway-service-setup.js";
import { resolveGatewaySetupRuntime } from "../../gateway-setup-runtime.js";
import type { OnboardOptions } from "../../onboard-types.js";
import { ensureSystemdUserLingerNonInteractive } from "../../systemd-linger.js";

export async function installGatewayDaemonNonInteractive(params: {
  nextConfig: OpenClawConfig;
  opts: OnboardOptions;
  runtime: RuntimeEnv;
  port: number;
}): Promise<
  | {
      installed: true;
    }
  | {
      installed: false;
      skippedReason?: "systemd-user-unavailable";
      message?: string;
      hints?: string[];
    }
> {
  const { opts, port } = params;
  const runtime = opts.json ? { ...params.runtime, log: params.runtime.error } : params.runtime;
  const systemdAvailable =
    process.platform === "linux" ? await isSystemdUserServiceAvailable() : true;
  if (process.platform === "linux" && !systemdAvailable) {
    runtime.log(
      "Systemd user services are unavailable; skipping service install. Use a direct shell run (`openclaw gateway run`) or rerun without --install-daemon on this session.",
    );
    return { installed: false, skippedReason: "systemd-user-unavailable" };
  }

  const service = resolveGatewayService();
  const tokenResolution = await resolveGatewayInstallToken({
    config: params.nextConfig,
    env: process.env,
  });
  for (const warning of tokenResolution.warnings) {
    runtime.log(warning);
  }
  if (tokenResolution.unavailableReason) {
    const message = `Gateway install blocked: ${tokenResolution.unavailableReason}`;
    const hint = "Fix gateway auth config/token input and rerun setup.";
    if (opts.json) {
      return { installed: false, message, hints: [hint] };
    }
    runtime.error(`${message} ${hint}`);
    runtime.exit(1);
    return { installed: false };
  }
  const existingCommand = await service.readCommand(process.env);
  const selection = await resolveGatewaySetupRuntime({
    env: process.env,
    existingCommand,
    runtime: opts.daemonRuntime,
  });
  const installation = await prepareGatewayServiceInstall({
    service,
    selection,
    port,
    existingCommand,
    stdout: opts.json ? process.stderr : process.stdout,
    warn: (message) => runtime.log(message),
    config: params.nextConfig,
  });
  try {
    await closeOpenClawAgentDatabasesAsync();
    await installation.install();
  } catch (err) {
    runtime.error(`Gateway service install failed: ${formatErrorMessage(err)}`);
    runtime.log(gatewayInstallErrorHint());
    return { installed: false };
  }
  await ensureSystemdUserLingerNonInteractive({ runtime });
  return { installed: true };
}
