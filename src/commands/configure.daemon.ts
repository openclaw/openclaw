import { isDeepStrictEqual } from "node:util";
import { note } from "../../packages/terminal-core/src/note.js";
import { formatCliCommand } from "../cli/command-format.js";
import { withProgress } from "../cli/progress.js";
import { captureRuntimeConfigAsyncReader } from "../config/config.js";
import { sanitizeServiceInspectionError } from "../daemon/service-inspection-error.js";
import { isGatewayServiceInstalled } from "../daemon/service-load-state.js";
import { describeGatewayServiceRestart, resolveGatewayService } from "../daemon/service.js";
import { isNonFatalSystemdInstallProbeError } from "../daemon/systemd.js";
import { formatErrorMessage } from "../infra/errors.js";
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
  /** Called after an install if the service command reads back exactly as installed. */
  savePort?: () => Promise<void>;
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
    let installedArguments: string[] | undefined;
    const existingCommand = await service.readCommand(process.env);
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
          installedArguments = installation.programArguments;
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
    if (params.savePort) {
      // A systemd drop-in or a preserved Windows task can run another command or executable.
      let executable: string | undefined;
      let inspectionError = "";
      const command = await service
        .readCommand(process.env, {
          requireEffective: true,
          onEffectiveExecutable: (value) => {
            executable = value;
          },
          requireLoaded: process.platform === "win32",
        })
        .catch((error: unknown) => {
          inspectionError = ` ${sanitizeServiceInspectionError(error).message}`;
          return null;
        });
      if (
        installedArguments &&
        executable === installedArguments[0] &&
        isDeepStrictEqual(command?.programArguments, installedArguments)
      ) {
        await params.savePort();
      } else {
        note(
          `gateway.port was not changed because the service could not be confirmed to use port ${params.port}.${inspectionError} Check the service with ${formatCliCommand("openclaw gateway status --deep")}.`,
          "Gateway",
        );
      }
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
