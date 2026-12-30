import { terminalText } from "../../../packages/terminal-core/src/safe-text.js";
import { colorize } from "../../../packages/terminal-core/src/theme.js";
import { formatHostDesktopStatus } from "../../commands/status-overview-values.js";
import { formatConfigIssueLine } from "../../config/issue-format.js";
import {
  resolveGatewayLaunchAgentLabel,
  resolveGatewaySystemdServiceName,
} from "../../daemon/constants.js";
import { formatGatewayHeapLimitReport } from "../../daemon/gateway-heap.js";
import { formatForeignLaunchdJobs } from "../../daemon/launchd-foreign-jobs.js";
import {
  resolveGatewayRestartLogPath,
  resolveGatewaySupervisorLogPaths,
} from "../../daemon/restart-logs.js";
import { buildGatewayRuntimeRecoveryHints } from "../../daemon/runtime-hints.js";
import { SERVICE_RUNTIME_AUDIT_CODES } from "../../daemon/service-audit-runtime.js";
import { mergeGatewayServiceEnv } from "../../daemon/service-env-merge.js";
import { formatServiceInspectionReason } from "../../daemon/service-inspection-error.js";
import { isSystemdStartLimitHit } from "../../daemon/service-runtime.js";
import {
  isSystemdUnavailableDetail,
  renderSystemdUnavailableHints,
} from "../../daemon/systemd-hints.js";
import { classifySystemdUnavailableDetail } from "../../daemon/systemd-unavailable.js";
import { resolveControlUiLinks } from "../../gateway/control-ui-links.js";
import { isGatewayExternallySupervised } from "../../infra/gateway-supervision.js";
import { formatOpenClawPathLookupCommand } from "../../infra/openclaw-path-lookup.js";
import { formatPortCommandLine } from "../../infra/ports-format.js";
import { formatGatewayRestartHandoffDiagnostic } from "../../infra/restart-handoff.js";
import { isWSLEnv } from "../../infra/wsl.js";
import { formatOfflinePluginUpdateHint } from "../../plugins/offline-plugin-update-hint.js";
import {
  resolvePluginVersionDriftRegistryLag,
  resolvePluginVersionDriftUpdateTarget,
} from "../../plugins/plugin-version-drift.js";
import { defaultRuntime } from "../../runtime.js";
import { displayPath } from "../../utils.js";
import { formatCliCommand } from "../command-format.js";
import {
  formatLocalGatewayStartHint,
  isStoppedGatewayServiceTarget,
} from "../gateway-start-hint.js";
import { formatServiceCommand, quoteCliArg } from "../quote-cli-arg.js";
import {
  createCliStatusTextStyles,
  formatGatewayCrashHistory,
  formatRuntimeStatus,
  projectDaemonServiceForJson,
  resolveDaemonInstallBlockMessage,
  resolveDaemonServiceInstallGuidance,
  resolveLaunchdInspectionWarnings,
  resolveRuntimeStatusColor,
  safeDaemonEnv,
} from "./shared.js";
import type { DaemonStatus } from "./status.gather.js";
import {
  maskStatusCommandLines,
  renderPortDiagnosticsForCli,
  resolvePortListeningAddresses,
} from "./status.port-format.js";
import { printExtraGatewayServices } from "./status.print-extra-services.js";

export function printDaemonStatus(status: DaemonStatus, opts: { json: boolean; deep?: boolean }) {
  if (opts.json) {
    const {
      localTarget: _local,
      startupVersion: _startupVersion,
      startupRecovery: _startupRecovery,
      connectSocketCode: _code,
      requestDispatched: _sent,
      ...publicRpc
    } = status.rpc ?? {};
    defaultRuntime.writeJson({
      ...maskStatusCommandLines(status),
      ...(status.rpc ? { rpc: publicRpc } : {}),
      extraServices: status.extraServices.map(({ sourcePath: _sourcePath, ...service }) => service),
      service: projectDaemonServiceForJson(status.service, { includeDefinitionPaths: false }),
    });
    return;
  }

  const { rich, label, accent, infoText, okText, warnText, errorText } =
    createCliStatusTextStyles();
  const spacer = () => defaultRuntime.log("");
  const printError = (message: string) => defaultRuntime.error(errorText(message));
  const printWarning = (message: string) => defaultRuntime.error(warnText(message));
  const printInfo = (name: string, value: string) =>
    defaultRuntime.log(`${label(name)} ${infoText(value)}`);
  const installBlock = resolveDaemonInstallBlockMessage("gateway");
  const installCommand = formatCliCommand("openclaw gateway install");
  const reinstallCommand = formatCliCommand("openclaw gateway install --force");

  const { service, rpc, extraServices } = status;
  const managerUnavailable = service.inspectionReason === "service-manager-unavailable";
  const serviceTargetsProbe = service.targetRole !== "diagnostic-only";
  const diagnosticOnlySuffix = serviceTargetsProbe
    ? ""
    : ` ${infoText("(diagnostic only, not the check target)")}`;
  const serviceLoaded = service.loadState.status === "loaded";
  const runtimeStatus = service.runtime?.status;
  const systemd = service.runtime?.systemd;
  const commandEnv = service.command?.environment ?? process.env;
  const startRefusal =
    serviceTargetsProbe && runtimeStatus !== "running" && !rpc?.ok && !rpc?.gatewayReached
      ? systemd?.startRefusal
      : undefined;
  const targetServiceRunning = serviceTargetsProbe && runtimeStatus === "running";
  const serviceText = serviceLoaded
    ? service.loadedText
    : service.loadState.status === "not-loaded"
      ? service.notLoadedText
      : "unknown";
  const serviceStatus = (serviceLoaded ? okText : warnText)(terminalText`${serviceText}`);
  defaultRuntime.log(
    `${label("Service:")} ${accent(terminalText`${service.label}`)}${managerUnavailable ? "" : ` (${serviceStatus})`}${diagnosticOnlySuffix}`,
  );
  if (
    managerUnavailable &&
    (service.command ||
      (service.systemdInstallation && service.systemdInstallation.kind !== "none"))
  ) {
    defaultRuntime.log(warnText("The recorded service unit is stale and was left unchanged."));
  }
  const transport = systemd?.transport;
  if (opts.deep && transport) {
    printInfo(
      "Systemd transport:",
      terminalText`${transport.kind} (${transport.kind === "machine" ? transport.user : transport.address})`,
    );
  }
  if (status.logFile) {
    printInfo("File logs:", displayPath(status.logFile));
  }
  if (service.command?.programArguments?.length) {
    printInfo(
      managerUnavailable ? "Recorded command:" : "Command:",
      terminalText`${formatServiceCommand(service.command.programArguments)}`,
    );
  }
  if (service.command?.sourcePath) {
    printInfo("Service file:", displayPath(service.command.sourcePath));
  }
  if (service.command?.reloadPending) {
    const systemctl = systemd?.scope === "system" ? "sudo systemctl --system" : "systemctl --user";
    defaultRuntime.log(warnText(`Systemd reload: pending (run ${systemctl} daemon-reload)`));
  }
  if (service.command?.workingDirectory) {
    printInfo("Working dir:", displayPath(service.command.workingDirectory));
  }
  const daemonEnvLines = safeDaemonEnv(service.command?.environment);
  if (daemonEnvLines.length > 0) {
    defaultRuntime.log(
      `${label("Service env:")} ${daemonEnvLines.map((line) => terminalText`${line}`).join(" ")}`,
    );
  }
  if (service.gatewayHeap) {
    printInfo("Gateway heap:", terminalText`${formatGatewayHeapLimitReport(service.gatewayHeap)}`);
  }
  if (service.installationDrift) {
    printWarning(terminalText`${service.installationDrift}`);
  }
  printInfo("Host desktop:", formatHostDesktopStatus(status.hostDesktop));
  spacer();

  if (service.configAudit?.definitionDriftError) {
    printWarning(
      terminalText`Service definition inspection incomplete: ${service.configAudit.definitionDriftError}`,
    );
  }
  const auditIssues = service.configAudit?.issues ?? [];
  const printAuditIssues = (prefix: string, issues: typeof auditIssues) => {
    for (const issue of issues) {
      const detail = issue.detail ? ` (${issue.detail})` : "";
      defaultRuntime.error(`${prefix} ${terminalText`${issue.message}${detail}`}`);
    }
  };
  const serviceIssues = auditIssues.filter((issue) => issue.repair !== "host");
  if (serviceIssues.length) {
    printWarning("Service config looks out of date or non-standard.");
    printAuditIssues(warnText("Service config issue:"), serviceIssues);
    const runtimeNeedsAttention = auditIssues.some((issue) =>
      Object.values(SERVICE_RUNTIME_AUDIT_CODES).some((code) => code === issue.code),
    );
    const recommendation = managerUnavailable
      ? `Run "${formatCliCommand("openclaw doctor")}" for guidance about this recorded service unit.`
      : (installBlock ??
        (runtimeNeedsAttention
          ? `Recommendation: run "${formatCliCommand("openclaw doctor")}" interactively to resolve the runtime findings before reinstalling. Reinstalling alone may select the same runtime.`
          : `Recommendation: run "${formatCliCommand("openclaw doctor")}" interactively for guided checks, or reinstall with "${reinstallCommand}".`));
    printWarning(recommendation);
  }
  const hostIssues = auditIssues.filter((issue) => issue.repair === "host");
  if (hostIssues.length) {
    defaultRuntime.error(
      "Host recommendations (outside the service config; reinstalling does not change them):",
    );
    printAuditIssues("Host recommendation:", hostIssues);
  }

  if (status.config) {
    const displayLimit = 5;
    for (const [kind, config] of [
      ["cli", status.config.cli],
      ["service", status.config.daemon],
    ] as const) {
      if (!config) {
        continue;
      }
      const configPath = `${displayPath(config.path)}${config.exists ? "" : " (missing)"}${config.valid ? "" : " (invalid)"}`;
      printInfo(`Config (${kind}):`, configPath);
      if (!config.valid && config.issues?.length) {
        const issueLabel =
          kind === "cli" ? "Warning: Config issue:" : "Warning: Service config issue:";
        for (const issue of config.issues.slice(0, displayLimit)) {
          printWarning(
            terminalText`${issueLabel} ${formatConfigIssueLine(issue, "", { normalizeRoot: true })}`,
          );
        }
        if (config.issues.length > displayLimit) {
          printWarning(`Showing ${displayLimit} of ${config.issues.length} config issues.`);
        }
      }
      if (config.warnings?.length && (kind === "cli" || config !== status.config.cli)) {
        const warningsLabel =
          config.path === status.config.cli.path ? "Config warnings:" : "Service config warnings:";
        printWarning(warningsLabel);
        for (const warning of config.warnings.slice(0, displayLimit)) {
          printWarning(
            terminalText`${formatConfigIssueLine(warning, "-", { normalizeRoot: true })}`,
          );
        }
        if (config.warnings.length > displayLimit) {
          printWarning(`Showing ${displayLimit} of ${config.warnings.length} config warnings.`);
        }
      }
    }
    if (!status.config.cli.valid || status.config.daemon?.valid === false) {
      printWarning(`Run \`${formatCliCommand("openclaw doctor --fix")}\` to repair configuration.`);
    }
    if (status.config.mismatch) {
      printError(
        "Root cause: CLI and service are using different config paths (likely a profile/state-dir mismatch).",
      );
      const recovery =
        installBlock ??
        `Fix: rerun \`${reinstallCommand}\` from the same --profile / OPENCLAW_STATE_DIR you expect.`;
      printError(recovery);
    }
    spacer();
  }

  if (status.gateway) {
    const bindHost = status.gateway.bindHost ?? "n/a";
    defaultRuntime.log(
      `${label("Gateway:")} bind=${infoText(terminalText`${status.gateway.bindMode}`)} (${infoText(terminalText`${bindHost}`)}), port=${infoText(String(status.gateway.port))} (${infoText(terminalText`${status.gateway.portSource}`)})`,
    );
    printInfo("Check target:", terminalText`${status.gateway.probeUrl}`);
    const controlUiEnabled = status.config?.daemon?.controlUi?.enabled ?? true;
    if (!controlUiEnabled) {
      defaultRuntime.log(`${label("Dashboard:")} ${warnText("disabled")}`);
    } else {
      const links =
        status.gateway.controlUiLinks ??
        resolveControlUiLinks({
          port: status.gateway.port,
          bind: status.gateway.bindMode,
          customBindHost: status.gateway.customBindHost,
          basePath: status.config?.daemon?.controlUi?.basePath,
          tlsEnabled: status.gateway.tlsEnabled === true,
        });
      printInfo("Dashboard:", terminalText`${links.httpUrl}`);
    }
    if (status.gateway.probeNote) {
      printInfo("Check note:", terminalText`${status.gateway.probeNote}`);
    }
    if (status.gateway.windowsFirewall?.severity === "warning") {
      printWarning(terminalText`Windows firewall: ${status.gateway.windowsFirewall.message}`);
      for (const detail of status.gateway.windowsFirewall.details) {
        printWarning(terminalText`  ${detail}`);
      }
    }
    spacer();
  }

  const gatewayVersion = status.rpc?.server?.version?.trim() || status.gateway?.version?.trim();
  const cliVersionLine = status.cli
    ? status.cli.entrypoint
      ? terminalText`${status.cli.version} (${displayPath(status.cli.entrypoint)})`
      : terminalText`${status.cli.version}`
    : null;
  const serviceInstallVersion = status.service.layout?.packageVersion?.trim();
  const serviceInstallLine = serviceInstallVersion
    ? status.service.layout?.packageRoot
      ? terminalText`${serviceInstallVersion} (${displayPath(status.service.layout.packageRoot)})`
      : terminalText`${serviceInstallVersion}`
    : null;
  if (gatewayVersion || serviceInstallLine) {
    if (cliVersionLine) {
      printInfo("CLI version:", cliVersionLine);
    }
    if (gatewayVersion) {
      printInfo("Gateway version:", terminalText`${gatewayVersion}`);
      if (status.cli?.version && status.cli.version !== gatewayVersion) {
        printWarning(
          terminalText`Warning: this OpenClaw command is version ${status.cli.version}, but the running Gateway is version ${gatewayVersion}.`,
        );
        printWarning(
          `Check \`openclaw --version\`, \`${formatOpenClawPathLookupCommand()}\`, and \`openclaw gateway status --deep\`; use the CLI matching the running Gateway before repairing shared config or plugins.`,
        );
      }
    } else if (serviceInstallLine) {
      printInfo("Gateway service version:", serviceInstallLine);
      defaultRuntime.log(infoText("The Gateway did not report its own version."));
      if (
        !status.service.installationDrift &&
        status.service.targetRole !== "diagnostic-only" &&
        status.cli?.version &&
        serviceInstallVersion &&
        status.cli.version !== serviceInstallVersion
      ) {
        printWarning(
          terminalText`Warning: this OpenClaw command is version ${status.cli.version}, but the installed Gateway service is version ${serviceInstallVersion}.`,
        );
        const guidance = resolveDaemonServiceInstallGuidance(undefined, process.env, service);
        if (guidance) {
          printWarning(guidance);
        }
      }
    }
    spacer();
  }

  const runtimeLine = formatRuntimeStatus(
    service.inspectionReason ||
      ((serviceTargetsProbe || runtimeStatus === "running") &&
        systemd?.startRefusal &&
        service.runtime?.detail === systemd.startRefusal.message)
      ? { ...service.runtime, detail: undefined }
      : service.runtime,
  );
  if (runtimeLine) {
    const runtimeColor = resolveRuntimeStatusColor(runtimeStatus);
    defaultRuntime.log(
      `${label("Runtime:")} ${colorize(rich, runtimeColor, runtimeLine)}${diagnosticOnlySuffix}`,
    );
  }
  if (service.restartHandoff) {
    defaultRuntime.log(infoText(formatGatewayRestartHandoffDiagnostic(service.restartHandoff)));
  }
  if (status.gateway?.lastShutdown) {
    const { reason, completedAtMs } = status.gateway.lastShutdown;
    defaultRuntime.log(
      `${label("Last shutdown:")} ${infoText(terminalText`${reason ?? "unknown"}`)} at ${new Date(completedAtMs).toISOString()}`,
    );
  }
  for (const line of formatGatewayCrashHistory(status.gateway)) {
    printWarning(line);
  }
  if (status.gateway?.duelingScopesWarning) {
    printWarning(terminalText`${status.gateway.duelingScopesWarning}`);
  }

  if (rpc) {
    const probeLabel = rpc.kind === "read" ? "Read check:" : "Connectivity check:";
    if (rpc.ok) {
      defaultRuntime.log(`${label(probeLabel)} ${okText("ok")}`);
    } else {
      if (targetServiceRunning) {
        if (rpc.timedOut && rpc.gatewayReached) {
          defaultRuntime.log(
            warnText(
              "Gateway accepted the connection, but the read check timed out. Inspect event-loop load and retry before treating the service as unreachable.",
            ),
          );
        } else if (status.health?.healthy === true && status.health.staleGatewayPids.length === 0) {
          defaultRuntime.log(
            warnText(
              "Gateway process is running and owns the gateway port, but readiness is not yet confirmed. Warm-up is still possible. Try openclaw gateway status --deep again shortly; check the connection credentials/config and logs if it stays unresponsive.",
            ),
          );
        } else {
          defaultRuntime.log(
            warnText(
              "Readiness is not confirmed. A running service process does not prove the Gateway is available; inspect the service logs and openclaw gateway status --deep.",
            ),
          );
        }
      }
      const timeoutStatus = rpc.gatewayReached
        ? rpc.eventLoop?.degraded
          ? "timed out under event-loop load"
          : "timed out after reaching Gateway"
        : "timed out before reaching Gateway";
      defaultRuntime.error(
        `${label(probeLabel)} ${rpc.timedOut ? warnText(timeoutStatus) : errorText("failed")}`,
      );
      if (rpc.timedOut && rpc.eventLoop) {
        const eventLoop = rpc.eventLoop;
        const state = eventLoop.degraded ? "degraded" : "ok";
        const eventLoopLine = `${state} max=${Math.round(eventLoop.delayMaxMs)}ms p99=${Math.round(
          eventLoop.delayP99Ms,
        )}ms util=${eventLoop.utilization} cpu=${eventLoop.cpuCoreRatio}`;
        defaultRuntime.error(`${label("Gateway event loop:")} ${warnText(eventLoopLine)}`);
      }
      if (rpc.url) {
        defaultRuntime.error(`${label("Check target:")} ${terminalText`${rpc.url}`}`);
      }
      const lines = (rpc.error ?? "unknown").split(/\r?\n/).filter(Boolean);
      for (const line of lines.slice(0, 12)) {
        defaultRuntime.error(`  ${errorText(terminalText`${line}`)}`);
      }
      const stoppedService = isStoppedGatewayServiceTarget({
        target: service.targetRole === "target",
        loaded: serviceLoaded,
        runtime: service.runtime,
        portSource: status.gateway?.portSource,
      });
      if (
        rpc.localTarget &&
        rpc.connectSocketCode === "ECONNREFUSED" &&
        !rpc.requestDispatched &&
        !rpc.gatewayReached &&
        !targetServiceRunning &&
        !startRefusal &&
        status.port?.status !== "busy" &&
        status.gateway &&
        (stoppedService || status.gateway.bindMode === "loopback") &&
        !status.config?.mismatch &&
        status.config?.cli.valid !== false &&
        (stoppedService || status.config?.daemon?.valid !== false) &&
        (!status.portCli || status.gateway.portSource === "cli")
      ) {
        const { port, portSource } = status.gateway;
        const checkPort = portSource !== "env/config" ? port : undefined;
        const hint =
          rpc.startupRecovery ??
          formatLocalGatewayStartHint({
            port: checkPort,
            stoppedService,
            lastTouchedVersion: rpc.startupVersion,
          });
        defaultRuntime.error(`  ${infoText(hint)}`);
      }
    }
    if (rpc.authWarning) {
      defaultRuntime.error(`${label("Check auth:")} ${warnText(terminalText`${rpc.authWarning}`)}`);
    }
    const capability = rpc.capability ? rpc.capability.replaceAll("_", "-") : null;
    if (capability) {
      printInfo("Capability:", terminalText`${capability}`);
    }
    spacer();
  }

  if (
    status.health &&
    status.health.staleGatewayPids.length > 0 &&
    runtimeStatus === "running" &&
    typeof service.runtime?.pid === "number"
  ) {
    printError(
      `Gateway runtime PID does not own the listening port. Other gateway process(es) are listening: ${status.health.staleGatewayPids.join(", ")}`,
    );
    printError(
      `Fix: run ${formatCliCommand("openclaw gateway restart")} and re-check with ${formatCliCommand("openclaw gateway status --deep")}.`,
    );
    spacer();
  }

  if (status.connections?.established.length) {
    printInfo("Established clients:", String(status.connections.established.length));
    for (const connection of status.connections.established.slice(0, 8)) {
      const pid = connection.pid ? `pid=${connection.pid}` : "pid=?";
      const ppid = connection.ppid ? ` ppid=${connection.ppid}` : "";
      const direction = ` ${connection.direction}`;
      const command = connection.command ? ` ${connection.command}` : "";
      const address = connection.address ? ` ${connection.address}` : "";
      const displayedCommandLine = connection.commandLine && formatPortCommandLine(connection);
      const commandLine = displayedCommandLine ? ` cmd=${displayPath(displayedCommandLine)}` : "";
      const connectionLine = terminalText`${pid}${ppid}${direction}${command}${address}${commandLine}`;
      defaultRuntime.log(`  ${infoText(connectionLine)}`);
    }
    if (status.connections.established.length > 8) {
      defaultRuntime.log(
        `  ${infoText(`... ${status.connections.established.length - 8} more connection(s)`)}`,
      );
    }
    defaultRuntime.log(
      warnText(
        "If logs show protocol mismatch after rollback, stop stale OpenClaw client processes listed here and re-run gateway status.",
      ),
    );
    spacer();
  }

  const serviceInspectionDetail = service.inspectionReason
    ? formatServiceInspectionReason(service.inspectionReason)
    : (service.runtime?.inspectionFailure?.detail ??
      (service.loadState.status === "unknown" ? service.loadState.detail : undefined));
  if (serviceInspectionDetail) {
    defaultRuntime.error(
      managerUnavailable
        ? warnText(terminalText`${serviceInspectionDetail}`)
        : errorText(terminalText`Service inspection failed: ${serviceInspectionDetail}`),
    );
    if (!managerUnavailable) {
      printError(`Retry: ${formatCliCommand("openclaw gateway status --deep")}`);
    }
    spacer();
  }
  const systemdUnavailableDetail =
    serviceInspectionDetail ??
    service.runtime?.inspectionFailure?.detail ??
    service.runtime?.detail;
  const systemdUnavailable =
    process.platform === "linux" &&
    !service.inspectionReason &&
    (serviceInspectionDetail !== undefined || rpc?.ok !== true) &&
    isSystemdUnavailableDetail(systemdUnavailableDetail);
  if (systemdUnavailable) {
    printError("systemd user services unavailable.");
    for (const hint of renderSystemdUnavailableHints({
      wsl: isWSLEnv(commandEnv),
      kind: classifySystemdUnavailableDetail(systemdUnavailableDetail),
      env: commandEnv,
    })) {
      printError(hint);
    }
    spacer();
  }

  const disabledTask = process.platform === "win32" && service.runtime?.state === "Disabled";
  const missingGuiSession = service.runtime?.missingGuiSession;
  if (startRefusal) {
    printError(terminalText`${startRefusal.message}`);
  } else if (service.runtime?.missingUnit) {
    if (serviceTargetsProbe) {
      printError("Service unit not found.");
      const recovery = installBlock ?? `Run: ${installCommand}`;
      printError(recovery);
    } else {
      defaultRuntime.log(
        infoText("Native service is not installed; diagnostic only, not the check target."),
      );
    }
  } else if (
    missingGuiSession ||
    (serviceLoaded && (disabledTask || runtimeStatus === "stopped"))
  ) {
    const startLimitHit = process.platform === "linux" && isSystemdStartLimitHit(service.runtime);
    if (!disabledTask) {
      printError(
        missingGuiSession
          ? "LaunchAgent plist exists, but macOS has no usable GUI session for this user."
          : startLimitHit
            ? `systemd stopped restarting the gateway after repeated crashes; run ${formatCliCommand(
                "openclaw gateway restart",
              )} or inspect logs.`
            : "Service is loaded but not running (likely exited immediately).",
      );
    }
    for (const hint of buildGatewayRuntimeRecoveryHints({
      kind: missingGuiSession ? "gui-session" : disabledTask ? "disabled-task" : "stopped",
      restartCommand: formatCliCommand("openclaw gateway restart", commandEnv),
      env: commandEnv,
      logFile: status.logFile,
      systemd,
    })) {
      printError(hint);
    }
    if (!missingGuiSession) {
      spacer();
    }
  }

  if (service.runtime?.cachedLabel) {
    const labelValue = resolveGatewayLaunchAgentLabel(commandEnv.OPENCLAW_PROFILE);
    const recovery =
      installBlock ??
      `Clear with: ${terminalText`launchctl bootout gui/$UID/${labelValue}`}\nThen reinstall: ${installCommand}`;
    printError(`LaunchAgent label cached but plist missing. ${recovery}`);
    spacer();
  }

  for (const warning of resolveLaunchdInspectionWarnings(service)) {
    printWarning(warning);
    spacer();
  }
  if (service.foreignLaunchdJobs?.length) {
    const shouldWarn = service.foreignLaunchdJobs.some(
      (job) => job.keepAlive || job.gatewayActions.length > 0,
    );
    if (shouldWarn) {
      printWarning("Foreign launchd jobs detected (macOS).");
      printWarning(formatForeignLaunchdJobs(service.foreignLaunchdJobs));
    } else {
      defaultRuntime.log(infoText("Other OpenClaw launchd jobs (macOS)"));
      defaultRuntime.log(infoText(formatForeignLaunchdJobs(service.foreignLaunchdJobs)));
    }
    const restarts = service.forcedRestartSummary;
    if (shouldWarn && restarts && restarts.count > 0) {
      printWarning(
        `${restarts.count} external forced Gateway restart(s) in the last ${Math.round(restarts.windowMs / 60_000)} minutes. Listed lifecycle jobs may be responsible; this is not proof of attribution.`,
      );
    }
    if (shouldWarn && service.foreignLaunchdJobs.some((job) => job.safeToRemove)) {
      printWarning(
        `Remove confirmed stray Gateway lifecycle jobs with ${formatCliCommand("openclaw doctor --fix")}.`,
      );
    }
    spacer();
  }

  const staleUpdateLaunchdJobs = service.staleUpdateLaunchdJobs?.filter(
    (job) => !service.foreignLaunchdJobs?.some((foreign) => foreign.label === job.label),
  );
  if (staleUpdateLaunchdJobs?.length) {
    printError("Stale OpenClaw updater launchd job(s) detected.");
    for (const job of staleUpdateLaunchdJobs) {
      const exitStatus =
        job.lastExitStatus !== undefined ? `, last exit ${job.lastExitStatus}` : "";
      const pid = job.pid !== undefined ? `, pid ${job.pid}` : "";
      printError(terminalText`- ${job.label}${pid}${exitStatus}`);
    }
    printError(
      `Fix after confirming no update is running: launchctl remove <label>, then run ${formatCliCommand("openclaw gateway restart")}.`,
    );
    spacer();
  }

  for (const line of renderPortDiagnosticsForCli(status, rpc?.ok)) {
    printError(line);
  }
  if (status.lastError) {
    defaultRuntime.error(
      `${errorText("Recent Gateway log error (may be from an earlier run):")} ${terminalText`${status.lastError}`}`,
    );
  }

  if (status.port) {
    const addrs = resolvePortListeningAddresses(status);
    if (addrs.length > 0) {
      printInfo("Listening:", terminalText`${addrs.join(", ")}`);
    }
  }

  if (status.portCli && status.portCli.port !== status.port?.port) {
    defaultRuntime.log(
      `${label("Note:")} CLI config resolves gateway port=${status.portCli.port} (${status.portCli.status}).`,
    );
  }

  if (targetServiceRunning && status.port?.status === "free") {
    printError(`Gateway port ${status.port.port} is not listening (service appears running).`);
    const serviceEnv = mergeGatewayServiceEnv(process.env, service.command ?? null);
    if (process.platform === "linux") {
      const unit =
        systemd?.unit ?? `${resolveGatewaySystemdServiceName(serviceEnv.OPENCLAW_PROFILE)}.service`;
      const scope = systemd?.scope === "system" ? "--system" : "--user";
      printError(terminalText`Logs: journalctl ${scope} -u ${quoteCliArg(unit)} -n 200 --no-pager`);
    } else if (process.platform === "darwin") {
      const logs = resolveGatewaySupervisorLogPaths(serviceEnv);
      defaultRuntime.error(
        `${errorText("Logs (stdout and stderr):")} ${displayPath(logs.stdoutPath)}`,
      );
    }
    defaultRuntime.error(
      `${errorText("Restart log:")} ${displayPath(resolveGatewayRestartLogPath(serviceEnv))}`,
    );
    spacer();
  }

  printExtraGatewayServices(status, {
    log: (line) => defaultRuntime.log(line),
    error: (line) => defaultRuntime.error(line),
    warnText,
    infoText,
    errorText,
  });

  const drift = status.pluginVersionDrift;
  if (drift && drift.drifts.length > 0) {
    defaultRuntime.log(
      warnText(
        terminalText`Plugin version drift: ${drift.drifts.length} active official plugin${
          drift.drifts.length === 1 ? "" : "s"
        } not on gateway ${drift.gatewayVersion}`,
      ),
    );
    if (opts.deep) {
      for (const entry of drift.drifts) {
        const sourceLabel = entry.source === "clawhub" ? "clawhub" : "npm";
        const target =
          entry.targetResolution?.status === "resolved" ? entry.targetResolution : undefined;
        const resolvedTarget = target
          ? `; ${sourceLabel} target ${target.packageName}@${target.version}`
          : "";
        const expectedVersion = target?.version ?? drift.gatewayVersion;
        defaultRuntime.log(
          `- ${warnText(terminalText`${entry.pluginId}`)}${terminalText`: ${entry.installedVersion} (${sourceLabel}) → expected ${expectedVersion}${resolvedTarget}`}`,
        );
      }
      const updateTargets: string[] = [];
      const unresolvedRepairs: typeof drift.drifts = [];
      for (const entry of drift.drifts) {
        const updateTarget = resolvePluginVersionDriftUpdateTarget(entry);
        const registryLag = resolvePluginVersionDriftRegistryLag(entry);
        if (updateTarget) {
          updateTargets.push(updateTarget);
        } else if (!registryLag) {
          unresolvedRepairs.push(entry);
        }
        if (registryLag) {
          defaultRuntime.log(
            terminalText`- ${entry.pluginId}: registry version ${registryLag.registryVersion} is already installed; no release reaches ${registryLag.expectedVersion} yet, so no update command applies.`,
          );
        }
      }
      const hasUnresolvedTargets = unresolvedRepairs.length > 0;
      if (hasUnresolvedTargets) {
        printError("Plugin repair target resolution failed:");
        for (const entry of unresolvedRepairs) {
          const targetResolution = entry.targetResolution;
          const detail =
            targetResolution?.status === "unresolved"
              ? targetResolution.error
              : "npm registry target was not resolved";
          defaultRuntime.error(terminalText`- ${entry.pluginId}: ${detail}`);
        }
        printError(
          "No install command was generated for unresolved plugin targets. Retry gateway status --deep after checking registry availability.",
        );
      }
      if (updateTargets.length > 0) {
        const updateHint = terminalText`${formatOfflinePluginUpdateHint(updateTargets)}`;
        if (hasUnresolvedTargets) {
          defaultRuntime.log(
            "Confirmed plugin updates. Wait to apply them until every target above resolves:",
          );
          defaultRuntime.log(`- ${updateHint}`);
        } else {
          defaultRuntime.log(`${label("Fix:")} ${updateHint}`);
        }
      }
    } else {
      defaultRuntime.log(
        infoText(
          `Run ${formatCliCommand("openclaw gateway status --deep")} for affected plugin ids and fix commands.`,
        ),
      );
    }
    spacer();
  }

  if (extraServices.length > 0 && !isGatewayExternallySupervised(process.env)) {
    defaultRuntime.log(
      infoText(
        "Recommendation: run a single gateway per machine for most setups. One gateway supports multiple agents (see docs: /gateway#multiple-gateways-same-host).",
      ),
    );
    defaultRuntime.log(
      infoText(
        "If you need multiple gateways (e.g., a rescue bot on the same host), isolate ports + config/state (see docs: /gateway#multiple-gateways-same-host).",
      ),
    );
    spacer();
  }

  defaultRuntime.log(`${label("Troubles:")} run ${formatCliCommand("openclaw status")}`);
  defaultRuntime.log(`${label("Troubleshooting:")} https://docs.openclaw.ai/help/troubleshooting`);
  defaultRuntime.log(`${label("Support:")} https://community.openclaw.ai/`);
}
