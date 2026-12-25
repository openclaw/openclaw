import { note } from "../../packages/terminal-core/src/note.js";
import { formatRecoveryCommand } from "../cli/command-format.js";
import { withProgress } from "../cli/progress.js";
import { captureRuntimeConfigAsyncReader } from "../config/config.js";
import { resolveGatewayPort } from "../config/paths.js";
import { isGatewayServiceInstalled } from "../daemon/service-load-state.js";
import { hasGatewayServiceLauncherOverride } from "../daemon/service-types.js";
import { describeGatewayServiceRestart, resolveGatewayService } from "../daemon/service.js";
import { isNonFatalSystemdInstallProbeError } from "../daemon/systemd.js";
import { formatErrorMessage } from "../infra/errors.js";
import { parseTcpPortFromArgs } from "../infra/tcp-port.js";
import { defaultRuntime } from "../runtime.js";
import { configurePrompts as prompts } from "./configure.prompts.js";
import { gatewayInstallErrorHint } from "./daemon-install-helpers.js";
import { GATEWAY_DAEMON_RUNTIME_OPTIONS, type GatewayDaemonRuntime } from "./daemon-runtime.js";
import { resolveGatewayInstallToken } from "./gateway-install-token.js";
import { prepareGatewayServiceInstall } from "./gateway-service-setup.js";
import { resolveGatewaySetupRuntime } from "./gateway-setup-runtime.js";
import { ensureSystemdUserLingerInteractive } from "./systemd-linger.js";

export type DaemonSetupOutcome = "succeeded" | "failed" | "skipped";

export async function maybeInstallDaemon(params: {
  port: number;
  unsavedPort?: { initialPort: number; onKept: () => void };
}): Promise<DaemonSetupOutcome> {
  const service = resolveGatewayService();
  let installed;
  try {
    installed = await isGatewayServiceInstalled(service, { env: process.env });
  } catch (error) {
    if (!isNonFatalSystemdInstallProbeError(error)) {
      throw error;
    }
    installed = false;
  }
  const action = installed
    ? await prompts.select({
        message: "Gateway service already installed",
        options: [
          { value: "restart", label: "Restart" },
          { value: "reinstall", label: "Reinstall" },
          { value: "skip", label: "Skip" },
        ],
      })
    : "reinstall";
  if (action === "skip") {
    return "skipped";
  }
  if (action === "restart") {
    await withProgress(
      { label: "Gateway service", indeterminate: true, delayMs: 0 },
      async (progress) => {
        progress.setLabel("Restarting Gateway service…");
        const restartResult = await service.restart({
          env: process.env,
          stdout: process.stdout,
        });
        progress.setLabel(describeGatewayServiceRestart("Gateway", restartResult).progressMessage);
      },
    );
  } else {
    let installError: string | null = null;
    const existingCommand = await service.readCommand(process.env);
    const { port, unsavedPort } = params;
    const commandPort = unsavedPort && parseTcpPortFromArgs(existingCommand?.programArguments);
    if (unsavedPort && (existingCommand ? commandPort === unsavedPort.initialPort : !installed)) {
      const activePort = resolveGatewayPort({ gateway: { port } });
      const lines = [
        `Port ${port} is not saved in the config, so the Gateway service was not installed or changed.`,
        `To use it, exit configure and make sure port ${port} is free. Run these steps in the same environment, including any OPENCLAW_* variables you set for configure.`,
        ...(hasGatewayServiceLauncherOverride(existingCommand, { includeWorkingDirectory: false })
          ? [
              `A launcher override may set the service command, and reinstalling does not replace it. Run ${formatRecoveryCommand("openclaw gateway status --deep")} first, then set port ${port} in the override. On systemd, inspect it with systemctl cat (--user for user services) and reload the manager after editing.`,
            ]
          : []),
        `Install the service on that port:\n${formatRecoveryCommand(`openclaw gateway install --force --port ${port}`)}`,
        `When ${formatRecoveryCommand("openclaw gateway status")} shows port=${port} and "Connectivity check: ok", run the next command.\n${formatRecoveryCommand(`openclaw config set gateway.port ${port}`)}`,
      ];
      if (activePort !== port) {
        lines.push(
          `OPENCLAW_GATEWAY_PORT currently selects port ${activePort}; after saving the port, set it to ${port} for the CLI and Gateway, inside any target container.`,
        );
      }
      note(lines.join("\n"), "Gateway");
      unsavedPort.onKept();
      return "skipped";
    }
    const selection = await resolveGatewaySetupRuntime({
      env: process.env,
      existingCommand,
      selectRuntime: async (suggested) => {
        if (GATEWAY_DAEMON_RUNTIME_OPTIONS.length === 1) {
          return GATEWAY_DAEMON_RUNTIME_OPTIONS[0]?.value ?? suggested;
        }
        return await prompts.select<GatewayDaemonRuntime>({
          message: "Gateway service runtime",
          options: GATEWAY_DAEMON_RUNTIME_OPTIONS,
          initialValue: suggested,
        });
      },
    });
    await withProgress(
      { label: "Gateway service", indeterminate: true, delayMs: 0 },
      async (progress) => {
        progress.setLabel("Preparing Gateway service…");

        const cfg = await captureRuntimeConfigAsyncReader()();
        const tokenResolution = await resolveGatewayInstallToken({
          config: cfg,
          env: process.env,
        });
        for (const warning of tokenResolution.warnings) {
          note(warning, "Gateway");
        }
        if (tokenResolution.unavailableReason) {
          installError = [
            "Gateway install blocked:",
            tokenResolution.unavailableReason,
            "Fix gateway auth config/token input and rerun configure.",
          ].join(" ");
          progress.setLabel("Gateway service install blocked.");
          return;
        }
        const installation = await prepareGatewayServiceInstall({
          service,
          selection,
          port: params.port,
          existingCommand,
          warn: (message, title) => note(message, title),
          config: cfg,
        });
        progress.setLabel("Installing Gateway service…");
        try {
          await installation.install();
          progress.setLabel("Gateway service installed.");
        } catch (err) {
          installError = formatErrorMessage(err);
          progress.setLabel("Gateway service install failed.");
        }
      },
    );
    if (installError) {
      note("Gateway service install failed: ".concat(installError), "Gateway");
      note(gatewayInstallErrorHint(), "Gateway");
      return "failed";
    }
  }

  await ensureSystemdUserLingerInteractive({
    runtime: defaultRuntime,
    prompter: {
      confirm: prompts.confirm,
      note,
    },
    reason:
      "Linux installs use a systemd user service. Without lingering, systemd stops the user session on logout/idle and kills the Gateway.",
    requireConfirm: true,
  });
  return "succeeded";
}
