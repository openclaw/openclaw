import {
  normalizePairingConnectRequestId,
  readConnectPairingRequiredMessage,
  readPairingConnectErrorDetails,
} from "../../packages/gateway-protocol/src/connect-error-details.js";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { withProgress } from "../cli/progress.js";
import { OPENCLAW_WRAPPER_ENV_KEY } from "../daemon/program-args.js";
import { readRestartSentinelReadOnly } from "../infra/restart-sentinel.js";
import type { RuntimeEnv } from "../runtime.js";
import { collectNodeRuntimeFindings } from "./node-runtime-diagnostics.js";
import { assertStatusUsageAgentScope, runStatusJsonCommand } from "./status-json-command.ts";
import {
  reportStatusScanFailureUnlessInterrupted,
  resolveStatusGatewayHealth,
  resolveStatusSecurityAudit,
  resolveStatusRuntimeSnapshot,
  resolveStatusUsageSummary,
} from "./status-runtime-shared.ts";
import { buildStatusUpdateRows } from "./status-update-restart.ts";
import { logGatewayConnectionDetails } from "./status.gateway-connection.ts";
import { createStatusGatewayProbeBudget } from "./status.gateway-probe-budget.js";
import { isLocalStatusHistoryBlocked } from "./status.scan-result.js";

function withStatusProgress<Input, Output>(
  label: string,
  resolve: (input: Input) => Promise<Output>,
) {
  return (input: Input) =>
    withProgress({ label, indeterminate: true, enabled: true }, () => resolve(input));
}

export async function statusCommand(
  opts: {
    json?: boolean;
    deep?: boolean;
    usage?: boolean;
    agent?: string;
    timeoutMs?: number;
    verbose?: boolean;
    all?: boolean;
  },
  runtime: RuntimeEnv,
) {
  const probeBudget = createStatusGatewayProbeBudget(opts.timeoutMs);
  assertStatusUsageAgentScope(opts);
  for (const finding of await collectNodeRuntimeFindings()) {
    const write = opts.json ? runtime.error : runtime.log;
    write(
      `[${finding.severity}] ${finding.message}${finding.fixHint ? `\n${finding.fixHint}` : ""}`,
    );
  }
  if (opts.all && !opts.json) {
    await import("./status-all.js").then(({ statusAllCommand }) =>
      statusAllCommand(runtime, { ...opts, ...probeBudget }),
    );
    return;
  }

  if (opts.json) {
    await runStatusJsonCommand({
      opts: { ...opts, ...probeBudget },
      runtime,
    });
    return;
  }

  const online = await import("./status.scan.gateway.js").then(({ scanStatusJsonGateway }) =>
    scanStatusJsonGateway({ ...probeBudget, splitOnly: true }),
  );
  const partial = online.gatewaySnapshot?.gatewayProbe?.status;
  if (partial?.databaseReader && partial.unavailable?.length) {
    runtime.log("Gateway reachable (partial status)");
    runtime.log("PostgreSQL reader: " + sanitizeTerminalText(partial.databaseReader.reason));
    for (const field of partial.unavailable) {
      runtime.log(sanitizeTerminalText(field) + ": unavailable");
    }
    if (!opts.deep && !opts.usage) {
      return;
    }
  }
  const scan =
    online.scan ??
    (await import("./status.scan.js")
      .then(({ scanStatus }) =>
        scanStatus({ ...probeBudget, deep: opts.deep }, online.gatewaySnapshot),
      )
      .catch((error: unknown) =>
        reportStatusScanFailureUnlessInterrupted(error, runtime, probeBudget),
      ));
  if (!scan) {
    return;
  }

  const {
    cfg,
    update,
    gatewayProbe,
    gatewayReachable,
    configDiagnostics,
    secretDiagnostics: commandSecretDiagnostics,
    env,
  } = scan;

  if (configDiagnostics) {
    const { formatStatusConfigDiagnosticEntries, theme } =
      await import("./status.command.text-runtime.js");
    runtime.log(theme.warn("Config diagnostics:"));
    for (const entry of formatStatusConfigDiagnosticEntries(configDiagnostics)) {
      runtime.log(entry);
    }
    runtime.log("");
  }

  const localHistoryBlocked = await isLocalStatusHistoryBlocked(scan);
  const local =
    online.scan && (opts.deep || opts.usage)
      ? await import("../config/config.js").then(({ readConfigFileSnapshot }) =>
          readConfigFileSnapshot({ observe: false, pluginValidation: "core-only" }),
        )
      : undefined;
  const snapshot = await resolveStatusRuntimeSnapshot({
    config: local?.runtimeConfig ?? scan.cfg,
    sourceConfig: local?.sourceConfig ?? scan.sourceConfig,
    ...probeBudget,
    ...(opts.agent ? { agentId: opts.agent } : {}),
    usage: opts.usage,
    deep: opts.deep,
    gatewayReachable,
    ...(gatewayProbe?.startupPhase ? { gatewayStartupPhase: gatewayProbe.startupPhase } : {}),
    ...(gatewayProbe?.error ? { gatewayProbeError: gatewayProbe.error } : {}),
    includeSecurityAudit: opts.all === true || opts.deep === true,
    resolveSecurityAudit: withStatusProgress("Running security audit…", resolveStatusSecurityAudit),
    resolveUsage: withStatusProgress("Fetching usage snapshot…", resolveStatusUsageSummary),
    suppressHealthErrors: Boolean(partial?.unavailable?.length),
    ...(localHistoryBlocked ? { allowUnavailableReader: true } : {}),
    resolveHealth: withStatusProgress("Checking gateway health…", resolveStatusGatewayHealth),
  }).catch((error: unknown) =>
    reportStatusScanFailureUnlessInterrupted(error, runtime, probeBudget),
  );
  if (!snapshot) {
    return;
  }
  const {
    securityAudit,
    usage,
    health,
    lastHeartbeat,
    gatewayService: daemon,
    nodeService: nodeDaemon,
  } = snapshot;

  if (health && "error" in health) {
    if (!partial?.unavailable?.length) {
      throw new Error(health.error);
    }
    runtime.log("Health: unavailable");
  }

  const {
    buildStatusCommandReportLines,
    buildStatusSecretDiagnostics,
    SECRET_DEGRADATION_RETRY_HINT,
    buildStatusUpdateSurface,
    formatUsageReportLines,
    getTerminalTableWidth,
    info,
    theme,
  } = await import("./status.command.text-runtime.js");
  const { muted, success: ok, warn } = theme;
  const updateSurface = buildStatusUpdateSurface({
    updateConfigChannel: cfg.update?.channel,
    update,
  });

  if (opts.verbose) {
    const { buildGatewayConnectionDetails } = await import("../gateway/call.js");
    const details = buildGatewayConnectionDetails({ config: scan.cfg });
    logGatewayConnectionDetails({
      runtime,
      info,
      message: details.message,
      trailingBlankLine: true,
    });
  }

  const tableWidth = getTerminalTableWidth();

  const secretDiagnostics = buildStatusSecretDiagnostics(
    scan.summary.degradedSecretOwners ?? [],
    commandSecretDiagnostics,
  );
  if (secretDiagnostics.length > 0) {
    runtime.log(theme.warn("Secret diagnostics:"));
    for (const entry of secretDiagnostics.slice(0, 10)) {
      runtime.log(`- ${entry}`);
    }
    if (secretDiagnostics.length > 10) {
      runtime.log(`… +${secretDiagnostics.length - 10} more`);
    }
    if (scan.summary.degradedSecretOwners?.length) {
      runtime.log(`Retry: ${SECRET_DEGRADATION_RETRY_HINT}`);
    }
    const serviceWrapperPath = daemon.wrapperPath?.trim();
    const cliWrapperPath = process.env[OPENCLAW_WRAPPER_ENV_KEY]?.trim();
    if (
      commandSecretDiagnostics.length > 0 &&
      serviceWrapperPath &&
      cliWrapperPath !== serviceWrapperPath
    ) {
      runtime.log(
        theme.warn(
          `The installed gateway service uses ${OPENCLAW_WRAPPER_ENV_KEY} (${sanitizeTerminalText(serviceWrapperPath)}), but this CLI process is not running with that same wrapper. Missing-secret diagnostics may describe the current CLI process rather than the installed gateway service context.`,
        ),
      );
    }
    runtime.log("");
  }

  const nodeOnlyGateway = await import("./status.node-mode.js").then(
    ({ resolveNodeOnlyGatewayInfo }) =>
      resolveNodeOnlyGatewayInfo({
        daemon,
        node: nodeDaemon,
      }),
  );
  const structured = readPairingConnectErrorDetails(gatewayProbe?.connectErrorDetails);
  const pairing =
    structured ??
    readConnectPairingRequiredMessage(
      [gatewayProbe?.error ?? null, gatewayProbe?.close?.reason ?? null]
        .filter((part) => typeof part === "string" && part.trim().length > 0)
        .join(" "),
    );
  const pairingRecovery = pairing
    ? {
        requestId: normalizePairingConnectRequestId(pairing.requestId) ?? null,
        reason: pairing.reason ?? null,
        remediationHint: structured?.remediationHint
          ? sanitizeTerminalText(structured.remediationHint)
          : null,
      }
    : null;

  const usageLines = usage
    ? formatUsageReportLines(usage)
    : opts.usage && localHistoryBlocked
      ? [warn("Usage: unavailable (PostgreSQL reader)")]
      : undefined;
  const overviewSurface = {
    ...scan,
    gatewayService: daemon,
    nodeService: nodeDaemon,
    nodeOnlyGateway,
  };
  const updateRows = localHistoryBlocked
    ? []
    : await buildStatusUpdateRows(
        (await readRestartSentinelReadOnly().catch(() => null))?.payload,
        {
          ok,
          warn,
          muted,
          localGatewayHealthy: scan.localGatewayHealthy,
          gatewayServer: gatewayProbe?.server,
        },
      );
  const lines = await buildStatusCommandReportLines({
    ...scan,
    env: env ?? {},
    opts,
    surface: overviewSurface,
    securityAudit,
    health: health && "error" in health ? undefined : health,
    localHistoryBlocked,
    usageLines,
    lastHeartbeat,
    pairingRecovery,
    tableWidth,
    updateValue: updateSurface.updateAvailable
      ? warn(`available · ${updateSurface.updateLine}`)
      : updateSurface.updateLine,
    updateRows,
  });
  runtime.log(lines.join("\n"));
}
