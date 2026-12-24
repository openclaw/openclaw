import fs from "node:fs/promises";
import path from "node:path";
import { restoreTerminalState } from "../../packages/terminal-core/src/restore.js";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { resolveDefaultAgentDir } from "../agents/agent-scope-config.js";
import { describeCodexNativeWebSearch } from "../agents/codex-native-web-search.shared.js";
import { PreparedModelCatalogConfigReplacedError } from "../agents/prepared-model-catalog.errors.js";
import { DEFAULT_BOOTSTRAP_FILENAME } from "../agents/workspace.js";
import { formatCliCommand } from "../cli/command-format.js";
import {
  resolveControlUiHandoffTarget,
  waitForControlUiDocument,
} from "../commands/control-ui-handoff.js";
import { gatewayInstallErrorHint } from "../commands/daemon-install-helpers.js";
import { resolveGatewayInstallToken } from "../commands/gateway-install-token.js";
import { prepareGatewayServiceInstall } from "../commands/gateway-service-setup.js";
import { resolveGatewaySetupRuntime } from "../commands/gateway-setup-runtime.js";
import { resolveGatewayStartupTiming } from "../commands/gateway-startup-timing.js";
import { formatHealthCheckFailure } from "../commands/health-format.js";
import { healthCommandNonExiting } from "../commands/health.js";
import {
  startOnboardingGatewayProcess,
  type OnboardingGatewayProcess,
} from "../commands/onboard-gateway-process.js";
import {
  probeGatewayReachable,
  waitForGatewayReachable,
  resolveAdvertisedControlUiLinks,
  resolveLocalControlUiProbeLinks,
} from "../commands/onboard-helpers.js";
import type { OnboardOptions } from "../commands/onboard-types.js";
import type { requestOnboardingWelcome } from "../commands/onboard-welcome.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  assertInspectionFallbackAllowed,
  CONTAINER_SERVICE_DOCS_URL,
  detectServiceContainer,
} from "../daemon/container-host.js";
import { hasOrphanedGatewayLauncher } from "../daemon/schtasks-layout.js";
import { isGatewayServiceInstalled } from "../daemon/service-load-state.js";
import {
  describeGatewayServiceRestart,
  formatGatewayServiceStartRepairIssues,
  resolveGatewayService,
  startGatewayService,
} from "../daemon/service.js";
import { isSystemdUserServiceAvailable } from "../daemon/systemd.js";
import { isContainerEnvironment } from "../infra/container-environment.js";
import { formatErrorMessage } from "../infra/errors.js";
import {
  formatExternalSupervisorActionRequired,
  isGatewayExternallySupervised,
} from "../infra/gateway-supervision.js";
import { formatWindowsGatewayFirewallGuidance } from "../infra/windows-gateway-firewall-diagnostics.js";
import { ExitError, type RuntimeEnv } from "../runtime.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { runTui } from "../tui/tui.js";
import { resolveUserPath } from "../utils.js";
import { listWebSearchProviders } from "../web-search/runtime.js";
import { t } from "./i18n/index.js";
import type { WizardPrompter } from "./prompts.js";
import { setupWizardShellCompletion } from "./setup.completion.js";
import {
  gatewayAuthUsesLocalPassword,
  resolveGatewayLocalPassword,
} from "./setup.finalize-gateway-auth.js";
import { resolveWebSearchCredentialSummary } from "./setup.finalize-search.js";
import { resolveOnboardingContainerBlock } from "./setup.gateway-service-offer.js";
import { getLocalizedGatewayDaemonRuntimeOptions } from "./setup.service-runtime.js";
import type { GatewayWizardSettings, WizardFlow } from "./setup.types.js";

type FinalizeOnboardingOptions = {
  flow: WizardFlow;
  opts: OnboardOptions;
  baseConfig: OpenClawConfig;
  hadExistingConfig?: boolean;
  requestWelcome?: typeof requestOnboardingWelcome;
  nextConfig: OpenClawConfig;
  workspaceDir: string;
  settings: GatewayWizardSettings;
  prompter: WizardPrompter;
  runtime: RuntimeEnv;
};

const HATCH_TUI_TIMEOUT_MS = 5 * 60 * 1000;
const SKIP_HEALTH_STARTUP_DEADLINE_MS = 45_000;

async function startSessionGatewayForOnboarding(params: {
  port: number;
  prompter: WizardPrompter;
}): Promise<OnboardingGatewayProcess | undefined> {
  const progress = params.prompter.progress(t("wizard.finalize.sessionGatewayStarting"));
  try {
    const server = await startOnboardingGatewayProcess({ port: params.port });
    progress.stop(t("wizard.finalize.sessionGatewayStarted"));
    return server;
  } catch (error) {
    progress.stop(t("wizard.finalize.sessionGatewayStartFailed"));
    await params.prompter.note(
      [
        t("wizard.finalize.sessionGatewayStartFailed"),
        formatErrorMessage(error),
        t("wizard.finalize.startGatewayNow", {
          command: formatCliCommand("openclaw gateway run"),
        }),
      ].join("\n"),
      "Gateway",
    );
    return undefined;
  }
}

async function closeSessionGatewayForOnboarding(params: {
  sessionGateway: OnboardingGatewayProcess;
  runtime: RuntimeEnv;
}): Promise<void> {
  await params.sessionGateway.close().catch((error: unknown) => {
    params.runtime.error(formatErrorMessage(error));
  });
}

export type GatewayServiceSetupOutcome =
  | {
      status: "ready";
      action: "installed" | "started" | "reused" | "restarted" | "restart-scheduled";
    }
  | {
      status: "skipped";
      reason: "explicit" | "systemd-unavailable" | "external" | "container-host";
    }
  | { status: "failed"; error: string; reason?: "container-host" };

function buildGatewayRecoveryProjection(params: {
  gateway: GatewayServiceSetupOutcome;
  reachable: boolean;
  serviceLabel?: string;
}): {
  detail: string;
  summary: string;
} {
  const { gateway } = params;
  const notDetected = t("wizard.finalize.gatewayNotDetected");
  if (params.reachable && gateway.status !== "failed") {
    return { detail: t("wizard.finalize.gatewayReachable"), summary: t("wizard.guided.complete") };
  }
  if (gateway.status !== "ready" && gateway.reason === "container-host") {
    const lines = [
      ...(params.reachable ? [] : [notDetected]),
      ...(gateway.status === "failed" ? [gateway.error] : []),
      t("wizard.finalize.startGatewayNow", { command: formatCliCommand("openclaw gateway run") }),
    ];
    return { detail: lines.join("\n"), summary: lines.join(" ") };
  }
  if (gateway.status === "ready") {
    const service = params.serviceLabel ?? t("wizard.finalize.gatewayService");
    const detail = t("wizard.finalize.managedGatewayUnreachable", {
      service,
      statusCommand: formatCliCommand("openclaw gateway status --deep"),
      recoveryCommand: formatCliCommand("openclaw gateway restart"),
    });
    return { detail, summary: `${notDetected} ${detail.replaceAll("\n", " ")}` };
  }
  if (gateway.status === "failed") {
    const service = params.serviceLabel ?? t("wizard.finalize.gatewayService");
    const detail = t("wizard.finalize.managedGatewaySetupFailed", {
      service,
      error: gateway.error,
      statusCommand: formatCliCommand("openclaw gateway status --deep"),
      recoveryCommand: formatCliCommand("openclaw gateway install --force"),
    });
    return {
      detail,
      summary: `${params.reachable ? "" : `${notDetected} `}${detail.replaceAll("\n", " ")}`,
    };
  }

  const startGuidance =
    gateway.reason === "external"
      ? formatExternalSupervisorActionRequired("start the gateway")
      : t("wizard.finalize.startGatewayNow", {
          command: formatCliCommand("openclaw gateway run"),
        });
  const summary = [notDetected, startGuidance].join(" ");
  if (gateway.reason === "external") {
    return { detail: [notDetected, startGuidance].join("\n"), summary };
  }
  const serviceRetry =
    gateway.reason === "systemd-unavailable"
      ? []
      : [
          t("wizard.finalize.rerunInstallDaemon", {
            command: formatCliCommand("openclaw onboard --install-daemon"),
          }),
          ...(detectServiceContainer(process.env)
            ? [t("wizard.finalize.containerInstallDaemonNote", { url: CONTAINER_SERVICE_DOCS_URL })]
            : []),
        ];
  return {
    detail: [
      notDetected,
      t("wizard.finalize.noBackgroundGatewayExpected"),
      startGuidance,
      ...serviceRetry,
      t("wizard.finalize.skipHealthNextTime", {
        command: formatCliCommand("openclaw onboard --skip-health"),
      }),
    ].join("\n"),
    summary,
  };
}

async function ensureLingerForGatewayService(params: {
  runtime: RuntimeEnv;
  prompter: WizardPrompter;
}): Promise<void> {
  if (process.platform !== "linux") {
    return;
  }
  const { ensureSystemdUserLingerInteractive } = await import("../commands/systemd-linger.js");
  await ensureSystemdUserLingerInteractive({
    runtime: params.runtime,
    prompter: {
      confirm: params.prompter.confirm,
      note: params.prompter.note,
    },
    reason: t("wizard.finalize.systemdLingerReason"),
    requireConfirm: false,
  });
}

export async function ensureGatewayServiceForOnboarding(params: {
  flow: WizardFlow;
  opts: Pick<OnboardOptions, "installDaemon" | "daemonRuntime">;
  nextConfig: OpenClawConfig;
  settings: Pick<GatewayWizardSettings, "port">;
  prompter: WizardPrompter;
  runtime: RuntimeEnv;
  loadedAction?: "restart" | "resume";
}): Promise<{ gateway: GatewayServiceSetupOutcome; containerWithoutUserSystemd: boolean }> {
  const { flow, opts, nextConfig, settings, prompter, runtime } = params;

  if (isGatewayExternallySupervised()) {
    await prompter.note(
      formatExternalSupervisorActionRequired("manage the gateway service"),
      "Gateway",
    );
    return {
      gateway: { status: "skipped", reason: "external" },
      containerWithoutUserSystemd: false,
    };
  }

  const systemdAvailable =
    process.platform === "linux" ? await isSystemdUserServiceAvailable() : true;
  const linuxWithoutUserSystemd = process.platform === "linux" && !systemdAvailable;
  const containerWithoutUserSystemd = linuxWithoutUserSystemd && isContainerEnvironment();
  if (linuxWithoutUserSystemd) {
    await prompter.note(
      t(
        containerWithoutUserSystemd
          ? "wizard.finalize.containerSystemdUnavailable"
          : "wizard.finalize.systemdUnavailable",
      ),
      containerWithoutUserSystemd ? t("wizard.finalize.containerRuntimeTitle") : "Systemd",
    );
  }

  const containerBlock =
    linuxWithoutUserSystemd || opts.installDaemon === false
      ? undefined
      : await resolveOnboardingContainerBlock();
  if (containerBlock) {
    await prompter.note(
      [containerBlock.message, ...containerBlock.hints].join("\n"),
      t("wizard.finalize.gatewayService"),
    );
    return {
      gateway:
        opts.installDaemon === true
          ? { status: "failed", error: containerBlock.message, reason: "container-host" }
          : { status: "skipped", reason: "container-host" },
      containerWithoutUserSystemd,
    };
  }

  const explicitInstallDaemon = opts.installDaemon;
  let installDaemon: boolean;
  if (explicitInstallDaemon !== undefined) {
    installDaemon = explicitInstallDaemon;
  } else if (linuxWithoutUserSystemd) {
    installDaemon = false;
  } else if (flow === "quickstart") {
    installDaemon = true;
  } else {
    installDaemon = await prompter.confirm({
      message: t("wizard.finalize.installGateway"),
      initialValue: true,
    });
  }

  if (linuxWithoutUserSystemd && installDaemon) {
    await prompter.note(
      t("wizard.finalize.systemdInstallSkipped"),
      t("wizard.finalize.gatewayService"),
    );
    installDaemon = false;
  }

  if (!installDaemon) {
    return {
      gateway: {
        status: "skipped",
        reason: linuxWithoutUserSystemd ? "systemd-unavailable" : "explicit",
      },
      containerWithoutUserSystemd,
    };
  }

  let lingerSetup: Promise<void> | undefined;
  const ensureLinger = () => (lingerSetup ??= ensureLingerForGatewayService({ runtime, prompter }));

  let gateway: GatewayServiceSetupOutcome = { status: "ready", action: "reused" };
  const service = resolveGatewayService();
  const rebuildLeftover =
    process.platform === "win32" &&
    (await hasOrphanedGatewayLauncher(process.env).catch(() => false));
  if (params.loadedAction === "resume" && !rebuildLeftover) {
    await ensureLinger();
    try {
      const started = await startGatewayService(
        service,
        { env: process.env, stdout: process.stdout },
        settings.port,
      );
      if (started.outcome === "already-running" || started.outcome === "started") {
        return {
          gateway: {
            status: "ready",
            action: started.outcome === "already-running" ? "reused" : "started",
          },
          containerWithoutUserSystemd,
        };
      }
      if (started.outcome === "repair-required") {
        return {
          gateway: {
            status: "failed",
            error: formatGatewayServiceStartRepairIssues(started.issues),
          },
          containerWithoutUserSystemd,
        };
      }
    } catch (error) {
      return {
        gateway: { status: "failed", error: formatErrorMessage(error) },
        containerWithoutUserSystemd,
      };
    }
  }
  let installed: boolean;
  try {
    installed =
      !rebuildLeftover && (await isGatewayServiceInstalled(service, { env: process.env }));
  } catch (error) {
    getAsyncWorkSignal()?.throwIfAborted();
    if (process.platform !== "linux") {
      throw error;
    }
    assertInspectionFallbackAllowed(error);
    const inspectionError = formatErrorMessage(error);
    await prompter.note(
      t("wizard.finalize.gatewayServiceInstallFailedWithError", { error: inspectionError }),
      "Gateway",
    );
    await prompter.note(gatewayInstallErrorHint(), "Gateway");
    return { gateway: { status: "failed", error: inspectionError }, containerWithoutUserSystemd };
  }
  await ensureLinger();
  let shouldInstall = !installed;
  if (!shouldInstall) {
    const action =
      (params.loadedAction === "restart" ? params.loadedAction : undefined) ??
      (await prompter.select({
        message: t("wizard.finalize.alreadyInstalled"),
        options: [
          { value: "restart", label: t("wizard.finalize.restart") },
          { value: "reinstall", label: t("wizard.finalize.reinstall") },
          { value: "skip", label: t("common.skip") },
        ],
      }));
    if (action === "restart") {
      let restartDoneMessage = t("wizard.finalize.gatewayService");
      const progress = prompter.progress(t("wizard.finalize.gatewayService"));
      try {
        progress.update(t("wizard.finalize.gatewayServiceRestarting"));
        const restartResult = await service.restart({ env: process.env, stdout: process.stdout });
        const restartStatus = describeGatewayServiceRestart("Gateway", restartResult);
        restartDoneMessage = restartStatus.scheduled
          ? t("wizard.finalize.gatewayServiceRestartScheduled")
          : t("wizard.finalize.gatewayServiceRestarted");
        gateway = {
          status: "ready",
          action: restartStatus.scheduled ? "restart-scheduled" : "restarted",
        };
      } catch (error) {
        gateway = { status: "failed", error: formatErrorMessage(error) };
      } finally {
        progress.stop(restartDoneMessage);
      }
    } else if (action !== "skip") {
      shouldInstall = true;
    }
  }

  if (shouldInstall) {
    const progress = prompter.progress(t("wizard.finalize.gatewayService"));
    let installError: string | null = null;
    const installWarnings: Array<{ message: string; title?: string }> = [];
    const flushInstallWarnings = async () => {
      let warning: (typeof installWarnings)[number] | undefined;
      while ((warning = installWarnings.shift()) !== undefined) {
        await prompter.note(warning.message, warning.title);
      }
    };
    try {
      progress.update(t("wizard.finalize.gatewayServicePreparing"));
      const tokenResolution = await resolveGatewayInstallToken({
        config: nextConfig,
        env: process.env,
      });
      for (const warning of tokenResolution.warnings) {
        await prompter.note(warning, "Gateway service");
      }
      if (tokenResolution.unavailableReason) {
        installError = [
          t("wizard.finalize.gatewayInstallBlocked"),
          tokenResolution.unavailableReason,
          t("wizard.finalize.gatewayInstallFixAuth"),
        ].join(" ");
      } else {
        const existingCommand = await service.readCommand(process.env);
        const selection = await resolveGatewaySetupRuntime({
          env: process.env,
          existingCommand,
          runtime: opts.daemonRuntime,
          selectRuntime:
            flow === "quickstart"
              ? undefined
              : (suggested) =>
                  prompter.select({
                    message: t("wizard.finalize.daemonRuntime"),
                    options: getLocalizedGatewayDaemonRuntimeOptions(),
                    initialValue: suggested,
                  }),
        });
        const installation = await prepareGatewayServiceInstall({
          service,
          selection,
          port: settings.port,
          existingCommand,
          warn: (message, title) => {
            installWarnings.push({ message, title });
          },
          config: nextConfig,
        });
        await flushInstallWarnings();
        if (flow === "quickstart" && !selection.pinnedRuntimePath) {
          await prompter.note(
            t(
              installation.runtime === "bun"
                ? "wizard.finalize.quickstartBunRuntime"
                : "wizard.finalize.quickstartNodeRuntime",
            ),
            t("wizard.finalize.daemonRuntime"),
          );
        }
        progress.update(t("wizard.finalize.gatewayServiceInstalling"));
        await installation.install();
        gateway = { status: "ready", action: "installed" };
      }
    } catch (err) {
      await flushInstallWarnings();
      installError = formatErrorMessage(err);
    } finally {
      progress.stop(
        installError
          ? t("wizard.finalize.gatewayServiceInstallFailed")
          : t("wizard.finalize.gatewayServiceInstalled"),
      );
    }
    await flushInstallWarnings();
    if (installError) {
      await prompter.note(
        t("wizard.finalize.gatewayServiceInstallFailedWithError", { error: installError }),
        "Gateway",
      );
      await prompter.note(gatewayInstallErrorHint(), "Gateway");
      gateway = { status: "failed", error: installError };
    }
  }

  return { gateway, containerWithoutUserSystemd };
}

export async function finalizeSetupWizard(
  options: FinalizeOnboardingOptions,
): Promise<{ launchedTui: boolean; requestedServiceFailed?: true }> {
  const { flow, opts, baseConfig, nextConfig, settings, prompter, runtime } = options;
  let gatewayProbe: { ok: boolean; detail?: string } = { ok: false };
  let gatewayHealthCheckFailed = false;
  let resolvedGatewayPassword = "";
  let sessionGateway: OnboardingGatewayProcess | undefined;
  const readinessAbort = new AbortController();

  const { gateway, containerWithoutUserSystemd } = await ensureGatewayServiceForOnboarding({
    flow,
    opts,
    nextConfig,
    settings,
    prompter,
    runtime,
  });

  const usesLocalPassword = gatewayAuthUsesLocalPassword(settings.authMode);
  if (usesLocalPassword) {
    try {
      resolvedGatewayPassword = await resolveGatewayLocalPassword({
        nextConfig,
        env: process.env,
      });
    } catch (error) {
      await prompter.note(
        [
          t("wizard.finalize.secretRefAuthFailed", { field: "gateway.auth.password" }),
          formatErrorMessage(error),
        ].join("\n"),
        t("wizard.gateway.auth"),
      );
    }
  }

  const probePassword = usesLocalPassword ? resolvedGatewayPassword : undefined;

  if (containerWithoutUserSystemd && !opts.skipUi) {
    sessionGateway = await startSessionGatewayForOnboarding({
      port: settings.port,
      prompter,
    });
  }

  const requestedServiceFailed = opts.installDaemon === true && gateway.status === "failed";
  const startedService = gateway.status === "ready" && gateway.action !== "reused";
  const skipHealth = opts.skipHealth && !sessionGateway;
  const skipGatewayCheck = skipHealth && opts.skipUi === true && gateway.status === "skipped";
  const setupSignal = getAsyncWorkSignal();
  try {
    if (!skipHealth) {
      const showHealthCheckHelp = () =>
        prompter.note(
          [
            t("common.docs"),
            "https://docs.openclaw.ai/gateway/health",
            "https://docs.openclaw.ai/gateway/troubleshooting",
          ].join("\n"),
          t("wizard.finalize.healthCheckHelp"),
        );
      const probeLinks = resolveLocalControlUiProbeLinks({
        bind: nextConfig.gateway?.bind ?? "loopback",
        port: settings.port,
        customBindHost: nextConfig.gateway?.customBindHost,
        basePath: undefined,
        tlsEnabled: nextConfig.gateway?.tls?.enabled === true,
      });
      const probeOptions = {
        signal: setupSignal
          ? AbortSignal.any([setupSignal, readinessAbort.signal])
          : readinessAbort.signal,
        url: probeLinks.wsUrl,
        token: settings.authMode === "token" ? settings.gatewayToken : undefined,
        password: probePassword,
      };
      const readiness =
        gateway.status === "failed" || (gateway.status === "skipped" && !sessionGateway)
          ? probeGatewayReachable(probeOptions)
          : waitForGatewayReachable({
              ...probeOptions,
              ...(sessionGateway || startedService
                ? resolveGatewayStartupTiming()
                : { deadlineMs: 15_000 }),
            });
      gatewayProbe = await (sessionGateway
        ? Promise.race([
            readiness,
            sessionGateway.wait.then(() => {
              throw new Error("Temporary Gateway exited before becoming reachable");
            }),
          ])
        : readiness);
      setupSignal?.throwIfAborted();
      if (gatewayProbe.ok && !opts.skipHealth) {
        try {
          const healthConfig: OpenClawConfig =
            settings.authMode === "token" && settings.gatewayToken
              ? {
                  ...nextConfig,
                  gateway: {
                    ...nextConfig.gateway,
                    auth: {
                      ...nextConfig.gateway?.auth,
                      mode: "token",
                      token: settings.gatewayToken,
                    },
                  },
                }
              : nextConfig;
          await healthCommandNonExiting(
            {
              json: false,
              timeoutMs: 10_000,
              config: healthConfig,
              localPortOverride: settings.port,
              token: settings.authMode === "token" ? settings.gatewayToken : undefined,
              password: probePassword,
            },
            runtime,
          );
        } catch (err) {
          gatewayHealthCheckFailed = true;
          if (!(err instanceof ExitError)) {
            runtime.error(formatHealthCheckFailure(err));
          }
          await showHealthCheckHelp();
        }
      } else if (!gatewayProbe.ok && gateway.status !== "skipped") {
        runtime.error(
          formatHealthCheckFailure(
            new Error(
              gatewayProbe.detail ?? `gateway did not become reachable at ${probeLinks.wsUrl}`,
            ),
          ),
        );
        await showHealthCheckHelp();
        await prompter.note(
          buildGatewayRecoveryProjection({
            gateway,
            reachable: false,
            serviceLabel: resolveGatewayService().label,
          }).detail,
          "Gateway",
        );
      } else if (!gatewayProbe.ok) {
        await prompter.note(
          buildGatewayRecoveryProjection({ gateway, reachable: false }).detail,
          "Gateway",
        );
      }
    }

    await prompter.note(
      [
        t("wizard.finalize.addNodes"),
        `- ${t("wizard.finalize.nodeMac")}`,
        `- ${t("wizard.finalize.nodeIos")}`,
        `- ${t("wizard.finalize.nodeAndroid")}`,
      ].join("\n"),
      t("wizard.finalize.optionalApps"),
    );

    const controlUiBasePath =
      nextConfig.gateway?.controlUi?.basePath ?? baseConfig.gateway?.controlUi?.basePath;
    const controlUiLinkOptions = {
      bind: settings.bind,
      port: settings.port,
      customBindHost: settings.customBindHost,
      basePath: controlUiBasePath,
      tlsEnabled: nextConfig.gateway?.tls?.enabled === true,
    };
    const displayLinks = await resolveAdvertisedControlUiLinks(controlUiLinkOptions);
    const probeLinks = resolveLocalControlUiProbeLinks(controlUiLinkOptions);
    if (!skipGatewayCheck && (skipHealth || (!gatewayProbe.ok && gateway.status !== "failed"))) {
      const probeOptions = {
        url: probeLinks.wsUrl,
        token: settings.authMode === "token" ? settings.gatewayToken : undefined,
        password: probePassword,
        signal: setupSignal,
      };
      gatewayProbe =
        skipHealth && startedService
          ? await waitForGatewayReachable({
              ...probeOptions,
              deadlineMs: SKIP_HEALTH_STARTUP_DEADLINE_MS,
            })
          : await probeGatewayReachable(probeOptions);
      setupSignal?.throwIfAborted();
    }
    const controlUiEnabled =
      nextConfig.gateway?.controlUi?.enabled ?? baseConfig.gateway?.controlUi?.enabled ?? true;
    let dashboardReady = controlUiEnabled && opts.skipUi === true;
    // A failed reinstall can leave the old Gateway reachable. Waiting for its
    // dashboard delays recovery and cancellation can discard the failure.
    const shouldLaunchTui = !opts.skipUi && !requestedServiceFailed;
    if (shouldLaunchTui && controlUiEnabled && gatewayProbe.ok) {
      let progress: ReturnType<WizardPrompter["progress"]> | undefined;
      try {
        const target = await resolveControlUiHandoffTarget({
          config: {
            ...nextConfig,
            gateway: {
              ...nextConfig.gateway,
              port: settings.port,
              bind: settings.bind,
              ...(settings.customBindHost ? { customBindHost: settings.customBindHost } : {}),
              ...(controlUiBasePath
                ? { controlUi: { ...nextConfig.gateway?.controlUi, basePath: controlUiBasePath } }
                : {}),
            },
          },
          env: { ...process.env, OPENCLAW_GATEWAY_PORT: String(settings.port) },
        });
        const document = await waitForControlUiDocument({
          url: target.documentUrl,
          tlsConfig: target.tlsConfig,
          signal: getAsyncWorkSignal(),
          onPending: () => {
            progress = prompter.progress(t("wizard.guided.controlUiPreparing"));
          },
        });
        if (getAsyncWorkSignal()?.aborted) {
          return { launchedTui: false };
        }
        dashboardReady = document.ready;
        if (!document.ready) {
          runtime.error(document.reason);
        }
      } catch (error) {
        dashboardReady = false;
        runtime.error(formatErrorMessage(error));
      } finally {
        progress?.stop();
      }
    }
    const gatewayStatusLine = skipGatewayCheck
      ? undefined
      : gatewayProbe.ok
        ? t("wizard.finalize.gatewayReachable")
        : t("wizard.finalize.gatewayNotDetectedStatus", {
            detail: gatewayProbe.detail ? ` (${gatewayProbe.detail})` : "",
          });
    const windowsFirewallLines = formatWindowsGatewayFirewallGuidance({
      bind: settings.bind,
    });
    const bootstrapPath = path.join(
      resolveUserPath(options.workspaceDir),
      DEFAULT_BOOTSTRAP_FILENAME,
    );
    const hasBootstrap = await fs
      .access(bootstrapPath)
      .then(() => true)
      .catch(() => false);
    const agentDir = resolveDefaultAgentDir(nextConfig);
    const [
      { resolveDefaultModelAuthStatus, resolveDefaultModelCatalogFacts },
      { loadPreparedModelCatalogSnapshot },
    ] = await Promise.all([
      import("../commands/auth-choice.model-check.js"),
      import("../agents/prepared-model-catalog.js"),
    ]);
    const modelCatalog = await loadPreparedModelCatalogSnapshot({
      config: nextConfig,
      readOnly: true,
    }).catch((error: unknown) => {
      if (!(error instanceof PreparedModelCatalogConfigReplacedError)) {
        throw error;
      }
      return undefined;
    });
    const modelCatalogFacts = modelCatalog
      ? resolveDefaultModelCatalogFacts(nextConfig, modelCatalog.entries, {
          routeVariants: modelCatalog.routeVariants,
        })
      : undefined;
    const modelAuthStatus = modelCatalogFacts
      ? await resolveDefaultModelAuthStatus(nextConfig, {
          agentDir,
          ...(modelCatalogFacts.observedRoutes
            ? { observedRoutes: modelCatalogFacts.observedRoutes }
            : {}),
        })
      : undefined;
    const shouldSeedBootstrapHatch =
      hasBootstrap && options.hadExistingConfig !== true && modelAuthStatus?.status === "ready";

    await prompter.note(
      [
        dashboardReady
          ? t("wizard.finalize.webUiUrl", { url: terminalText`${displayLinks.httpUrl}` })
          : undefined,
        t("wizard.finalize.gatewayWsUrl", { url: terminalText`${displayLinks.wsUrl}` }),
        gatewayStatusLine,
        ...windowsFirewallLines,
        t("wizard.finalize.controlUiDocs"),
      ]
        .filter(Boolean)
        .join("\n"),
      "Control UI",
    );

    let launchedTui = false;
    const requestWelcome = gatewayProbe.ok ? options.requestWelcome : undefined;

    if (shouldLaunchTui) {
      if (hasBootstrap) {
        await prompter.note(
          [
            t("wizard.finalize.workspaceReady"),
            ...(shouldSeedBootstrapHatch && !requestWelcome
              ? [t("wizard.finalize.firstTerminalChat")]
              : []),
            t("wizard.finalize.editBootstrap"),
          ].join("\n"),
          t("wizard.finalize.hatchYourAgent"),
        );
      }
      if (modelAuthStatus?.status === "missing") {
        await prompter.note(
          [
            t("wizard.finalize.noModelAuth", {
              provider: terminalText`${modelAuthStatus.provider}`,
            }),
            t("wizard.finalize.noModelAuthNext", {
              command: formatCliCommand("openclaw configure --section model"),
            }),
          ].join("\n"),
          t("wizard.finalize.noModelAuthTitle"),
        );
      }

      if (gatewayProbe.ok) {
        const usesSharedToken = settings.authMode === "token";
        const notes = [
          ...(usesSharedToken
            ? [
                t("wizard.finalize.gatewayTokenShared"),
                t("wizard.finalize.gatewayTokenStored"),
                t("wizard.finalize.gatewayTokenView", {
                  command: formatCliCommand("openclaw gateway auth-token --show"),
                }),
                t("wizard.finalize.gatewayTokenGenerate", {
                  command: formatCliCommand("openclaw doctor --generate-gateway-token"),
                }),
              ]
            : []),
          t("wizard.finalize.dashboardOpenAnytime", {
            command: formatCliCommand("openclaw dashboard --no-open"),
          }),
        ].filter(Boolean);
        await prompter.note(
          notes.join("\n"),
          usesSharedToken ? "Token" : t("wizard.finalize.dashboardTitle"),
        );
      }
    } else if (opts.skipUi) {
      await prompter.note(t("wizard.finalize.skipControlUi"), t("wizard.finalize.controlUiTitle"));
    }

    await prompter.note(
      [t("wizard.finalize.backupWorkspace"), t("wizard.finalize.workspaceDocs")].join("\n"),
      t("wizard.finalize.workspaceBackupTitle"),
    );

    await prompter.note(t("wizard.finalize.securityReminder"), t("wizard.security.title"));

    await setupWizardShellCompletion({ flow, prompter });

    const codexNativeSummary = describeCodexNativeWebSearch(nextConfig);
    const webSearchProvider = nextConfig.tools?.web?.search?.provider;
    const webSearchEnabled = nextConfig.tools?.web?.search?.enabled;
    const configuredSearchProviders = listWebSearchProviders({ config: nextConfig });
    let webSearchLines: string[];
    if (webSearchProvider) {
      const entry = configuredSearchProviders.find((e) => e.id === webSearchProvider);
      const label = terminalText`${entry?.label ?? webSearchProvider}`;
      const { hasCredential, keySource } = await resolveWebSearchCredentialSummary({
        config: nextConfig,
        provider: webSearchProvider,
        entry,
        agentDir,
      });
      if (!entry) {
        webSearchLines = [
          t("wizard.finalize.webSearchProviderUnavailable", { provider: label }),
          t("wizard.finalize.webSearchUnavailableAction"),
          `  ${formatCliCommand("openclaw configure --section web")}`,
          "",
        ];
      } else if (webSearchEnabled !== false && entry.requiresCredential === false) {
        webSearchLines = [
          t("wizard.finalize.webSearchKeyFree"),
          "",
          t("wizard.finalize.webSearchProvider", { provider: label }),
        ];
      } else if (webSearchEnabled !== false && hasCredential) {
        webSearchLines = [
          t("wizard.finalize.webSearchEnabled"),
          "",
          t("wizard.finalize.webSearchProvider", { provider: label }),
          ...(keySource ? [keySource] : []),
        ];
      } else if (entry.requiresCredential !== false && !hasCredential) {
        webSearchLines = [
          t("wizard.finalize.webSearchNoKey", { provider: label }),
          t("wizard.finalize.webSearchNeedsKey"),
          `  ${formatCliCommand("openclaw configure --section web")}`,
          "",
          t("wizard.finalize.webSearchGetKey", {
            url: terminalText`${entry?.signupUrl ?? "https://docs.openclaw.ai/tools/web"}`,
          }),
        ];
      } else {
        webSearchLines = [
          t("wizard.finalize.webSearchDisabled", { provider: label }),
          t("wizard.finalize.webSearchReenable", {
            command: formatCliCommand("openclaw configure --section web"),
          }),
          "",
        ];
      }
    } else {
      const { hasExistingKey, hasKeyInEnv } = await import("../flows/search-setup.js");
      const legacyDetected = configuredSearchProviders.find(
        (e) => hasExistingKey(nextConfig, e.id) || hasKeyInEnv(e),
      );
      if (legacyDetected) {
        webSearchLines = [
          t("wizard.finalize.webSearchAutoDetected", {
            provider: terminalText`${legacyDetected.label}`,
          }),
        ];
      } else if (codexNativeSummary) {
        webSearchLines = [t("wizard.finalize.managedWebSearchSkipped"), codexNativeSummary];
      } else {
        webSearchLines = [
          t("wizard.finalize.webSearchSkipped"),
          `  ${formatCliCommand("openclaw configure --section web")}`,
          "",
        ];
      }
    }

    await prompter.note(
      [...webSearchLines, t("wizard.finalize.webDocs")].join("\n"),
      t("wizard.finalize.webSearchTitle"),
    );

    if (codexNativeSummary) {
      await prompter.note(
        [
          codexNativeSummary,
          t("wizard.finalize.codexNativeSearchOnly"),
          t("wizard.finalize.webDocs"),
        ].join("\n"),
        t("wizard.finalize.codexNativeSearchTitle"),
      );
    }

    await prompter.note(t("wizard.finalize.whatNow"), t("wizard.finalize.whatNowTitle"));

    if (skipGatewayCheck) {
      return { launchedTui: false };
    }

    await prompter.outro(
      !gatewayProbe.ok || gateway.status === "failed"
        ? buildGatewayRecoveryProjection({
            gateway,
            reachable: gatewayProbe.ok,
            serviceLabel: gateway.status === "skipped" ? undefined : resolveGatewayService().label,
          }).summary
        : gatewayHealthCheckFailed
          ? t("wizard.finalize.outroHealthCheckFailed", {
              command: formatCliCommand("openclaw health"),
            })
          : dashboardReady
            ? t("wizard.finalize.outroDashboardLink")
            : controlUiEnabled
              ? [
                  t("wizard.guided.complete"),
                  t("wizard.finalize.dashboardWhenReady", {
                    command: formatCliCommand("openclaw dashboard"),
                  }),
                ].join(" ")
              : t("wizard.guided.complete"),
    );

    if (shouldLaunchTui) {
      if (!gatewayProbe.ok && sessionGateway) {
        await closeSessionGatewayForOnboarding({ sessionGateway, runtime });
        sessionGateway = undefined;
      }
      restoreTerminalState("pre-setup tui", { resumeStdinIfPaused: false });
      try {
        const welcomeSession = await requestWelcome?.(nextConfig, {
          localPortOverride: settings.port,
          token: settings.authMode === "token" ? settings.gatewayToken : undefined,
          password: probePassword,
        });
        await runTui({
          ...(gatewayProbe.ok
            ? {
                config: nextConfig,
                boundGateway: {
                  url: probeLinks.wsUrl,
                  ...(settings.authMode === "token" && settings.gatewayToken
                    ? { token: settings.gatewayToken }
                    : {}),
                  ...(usesLocalPassword && resolvedGatewayPassword
                    ? { password: resolvedGatewayPassword }
                    : {}),
                },
              }
            : { local: true }),
          deliver: false,
          ...(welcomeSession ? { session: welcomeSession } : {}),
          message:
            shouldSeedBootstrapHatch && !welcomeSession
              ? t("wizard.finalize.bootstrapHatchMessage")
              : undefined,
          initialMessageTimeoutMs: HATCH_TUI_TIMEOUT_MS,
        });
      } finally {
        restoreTerminalState("post-setup tui", { resumeStdinIfPaused: false });
      }
      launchedTui = true;
    }

    return { launchedTui, ...(requestedServiceFailed ? { requestedServiceFailed } : {}) };
  } finally {
    readinessAbort.abort();
    if (sessionGateway) {
      await closeSessionGatewayForOnboarding({
        sessionGateway,
        runtime,
      });
    }
  }
}
