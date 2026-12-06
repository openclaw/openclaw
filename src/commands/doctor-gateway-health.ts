import { redactSensitiveUrlLikeString } from "@openclaw/net-policy/redact-sensitive-url";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { GatewayProtocolRequestTimeoutError } from "../../packages/gateway-client/src/protocol-request.js";
import { readMissingScopeError } from "../../packages/gateway-protocol/src/gateway-error-details.js";
import { note } from "../../packages/terminal-core/src/note.js";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { formatCliCommand } from "../cli/command-format.js";
import { probeGatewayStatus } from "../cli/daemon-cli/probe.js";
import { DEFAULT_RESTART_HEALTH_TIMEOUT_MS } from "../cli/daemon-cli/restart-health.constants.js";
import {
  compareCliGatewayStateDirs,
  GATEWAY_SERVICE_PATHS_UNVERIFIED,
  inspectInstalledGatewayStatePaths,
  type GatewayHello,
} from "../cli/state-dir-gateway-check.js";
import { resolveConfigPath, resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { scrubDoctorErrorMessage } from "../flows/doctor-error-message.js";
import { hasActiveGatewayExecCredential } from "../flows/doctor-gateway-exec-credential.js";
import type { HealthCheckContext, HealthFinding } from "../flows/health-checks.js";
import {
  buildGatewayConnectionDetails,
  buildGatewayProbeConnectionDetails,
  callGateway,
  isGatewayCredentialsRequiredError,
} from "../gateway/call.js";
import { isGatewaySecretRefUnavailableError } from "../gateway/credentials.js";
import { isLoopbackGatewayUrl } from "../gateway/net.js";
import type { DoctorMemoryStatusPayload } from "../gateway/server-methods/doctor.js";
import { collectChannelStatusIssues } from "../infra/channels-status-issues.js";
import { formatMissingChildRuntimeWarning } from "../infra/child-runtime-viability.js";
import { formatErrorMessage } from "../infra/errors.js";
import { formatDurationSeconds } from "../infra/format-time/format-duration.js";
import {
  readGatewayLastInstallationReplacementAsync,
  readGatewayRecentCrashesAsync,
} from "../infra/gateway-boot-lifecycle.js";
import { formatGatewayCrash, type GatewayCrashRecord } from "../infra/gateway-crash.js";
import { describePluginAvailabilityFailure } from "../plugins/runtime-degraded-state.js";
import type { RuntimeEnv } from "../runtime.js";
import {
  formatSecretDegradationRetryHint,
  redactSecretDegradationReason,
} from "../secrets/runtime-degraded-state.js";
import type { StatusSummary } from "../status/summary.js";
import { VERSION } from "../version.js";
import { isServiceRepairExternallyManaged } from "./doctor-service-repair-policy.js";
import { waitForGatewayDiagnostic } from "./gateway-diagnostic-readiness.js";
import {
  GATEWAY_HEALTH_CREDENTIALS_REQUIRED_MESSAGE,
  GATEWAY_HEALTH_CREDENTIALS_REQUIRED_TITLE,
  GATEWAY_HEALTH_RATE_LIMITED_MESSAGE,
  GATEWAY_HEALTH_RATE_LIMITED_TITLE,
  gatewayConnectErrorWasRateLimited,
  gatewayProbeResultSawGateway,
  gatewayProbeResultWasRateLimited,
} from "./gateway-health-auth-diagnostic.js";
import {
  formatGatewayClosedDiagnostic,
  formatHealthCheckFailure,
  formatHealthDiagnosticNote,
  formatTlsRenewalHealthLine,
} from "./health-format.js";
import { formatSqliteWalHealthWarning } from "./sqlite-wal-health.js";
import { formatTelemetryExporterSummary } from "./telemetry-exporter-summary.js";

const DOCTOR_SECRET_OWNER_ID_MAX_CHARS = 96;
const DOCTOR_SECRET_OWNER_PATH_MAX_CHARS = 120;
const DOCTOR_SECRET_OWNER_VISIBLE_PATHS = 3;

function safeDoctorSecretOwnerText(value: string, maxChars: number): string {
  const safe = sanitizeTerminalText(redactSensitiveUrlLikeString(value));
  return safe.length <= maxChars ? safe : `${truncateUtf16Safe(safe, maxChars - 1)}…`;
}

/** Projects Gateway-owned secret degradation into the shared bounded Doctor display shape. */
function projectDoctorSecretRuntimeDegradations(
  status: Pick<StatusSummary, "degradedSecretOwners" | "secretEgressProxy">,
) {
  const findings = (status.degradedSecretOwners ?? []).map((owner) => {
    const ownerId = safeDoctorSecretOwnerText(owner.ownerId, DOCTOR_SECRET_OWNER_ID_MAX_CHARS);
    const target = `${owner.ownerKind}:${ownerId}`;
    const visiblePaths = owner.paths
      .slice(0, DOCTOR_SECRET_OWNER_VISIBLE_PATHS)
      .map((configPath) =>
        safeDoctorSecretOwnerText(configPath, DOCTOR_SECRET_OWNER_PATH_MAX_CHARS),
      );
    const omittedPaths = owner.paths.length - visiblePaths.length;
    const paths =
      visiblePaths.join(", ") + (omittedPaths > 0 ? ` (+${omittedPaths} paths omitted)` : "");
    return {
      message: `${owner.degradationState ?? "cold"} ${target} (${paths || "no affected paths reported"}): ${redactSecretDegradationReason(owner.reason)}`,
      path: visiblePaths[0] ?? "gateway",
      target,
      retryHint: formatSecretDegradationRetryHint(owner.reason),
    };
  });
  if (status.secretEgressProxy?.state !== "degraded") {
    return findings;
  }
  return [
    ...findings,
    {
      message:
        "Secret egress proxy: " +
        safeDoctorSecretOwnerText(
          status.secretEgressProxy.message ??
            "TLS certificate preparation unavailable. Check Gateway logs.",
          512,
        ),
      path: "secrets.egressProxy.enabled",
      target: "capability:secret-egress-proxy",
      retryHint: "Correct the reported certificate or clock problem before retrying the request.",
    },
  ];
}

function formatGatewayHealthDiagnostic(value: unknown): string {
  const raw = value instanceof Error ? value.message : String(value);
  return scrubDoctorErrorMessage(sanitizeTerminalText(redactSensitiveUrlLikeString(raw)));
}

function gatewayCrashFinding(crashes: readonly GatewayCrashRecord[]): HealthFinding[] {
  const now = Date.now();
  const recent = crashes.filter((crash) => now - crash.detectedAtMs <= 24 * 60 * 60_000);
  const repeated = crashes.filter((crash) => now - crash.detectedAtMs <= 7 * 24 * 60 * 60_000);
  const relevant = recent.length ? recent : repeated.length >= 3 ? repeated : [];
  return relevant.length
    ? [
        {
          checkId: "core/doctor/gateway-health",
          severity: "warning",
          category: "fix-now",
          message: `Gateway ended unexpectedly ${relevant.length} time(s):\n${relevant.map((crash) => `${new Date(crash.detectedAtMs).toISOString()}: ${formatGatewayHealthDiagnostic(formatGatewayCrash(crash))}`).join("\n")}`,
          path: "gateway",
          fixHint:
            "Inspect `openclaw gateway status` and Gateway or supervisor logs for the recorded exits. A healthy successor does not erase a previous crash.",
          docsUrl: "https://docs.openclaw.ai/gateway/restart-recovery#unexpected-exits",
        },
      ]
    : [];
}

async function readLocalGatewayCrashFindings(cfg: OpenClawConfig, env?: NodeJS.ProcessEnv) {
  if (cfg.gateway?.mode === "remote") {
    return [];
  }
  try {
    return gatewayCrashFinding(await readGatewayRecentCrashesAsync(env));
  } catch (error) {
    return [
      {
        checkId: "core/doctor/gateway-health",
        severity: "warning" as const,
        message: `Gateway crash history unavailable: ${formatGatewayHealthDiagnostic(error)}`,
        fixHint: "Inspect `openclaw gateway status --deep` using the same profile and account.",
      },
    ];
  }
}

async function readLocalInstallationReplacement(
  cfg: OpenClawConfig,
  env?: NodeJS.ProcessEnv,
): Promise<Pick<HealthFinding, "severity" | "message"> | undefined> {
  if (cfg.gateway?.mode === "remote") {
    return undefined;
  }
  try {
    const replacement = await readGatewayLastInstallationReplacementAsync(env);
    return replacement
      ? {
          severity: "info",
          message: `Previous installation replacement (${new Date(replacement.completedAtMs).toISOString()}): ${formatGatewayHealthDiagnostic(replacement.reason)}`,
        }
      : undefined;
  } catch (error) {
    return {
      severity: "warning",
      message: `Previous installation replacement unavailable: ${formatGatewayHealthDiagnostic(error)}`,
    };
  }
}

export async function collectGatewayHealthFindings(
  ctx: Pick<HealthCheckContext, "cfg" | "configPath" | "env" | "allowExecSecretRefs">,
): Promise<readonly HealthFinding[]> {
  const mode = ctx.cfg.gateway?.mode === "remote" ? "remote" : "local";
  const gatewayPath = mode === "remote" ? "gateway.remote.url" : "gateway.mode";
  const replacement = await readLocalInstallationReplacement(ctx.cfg, ctx.env);
  const historyFindings: HealthFinding[] = replacement
    ? [
        {
          checkId: "core/doctor/gateway-health",
          ...replacement,
          category: "historical",
          fixHint:
            "No action needed if the current Gateway is healthy. This records the previous installation replacement.",
          docsUrl: "https://docs.openclaw.ai/cli/doctor/recovery",
          path: "gateway.mode",
        },
      ]
    : [];
  historyFindings.push(...(await readLocalGatewayCrashFindings(ctx.cfg, ctx.env)));
  let probeDetails: Awaited<ReturnType<typeof buildGatewayProbeConnectionDetails>> | undefined;
  const warning = (message: string, fixHint: string): HealthFinding => ({
    checkId: "core/doctor/gateway-health",
    severity: "warning",
    message,
    path: probeDetails || mode === "remote" ? gatewayPath : "gateway",
    ...(probeDetails ? { target: formatGatewayHealthDiagnostic(probeDetails.url) } : {}),
    fixHint,
  });
  try {
    probeDetails = await buildGatewayProbeConnectionDetails({
      config: ctx.cfg,
      configPath: ctx.configPath,
    });
    if (
      ctx.allowExecSecretRefs !== true &&
      (await hasActiveGatewayExecCredential({
        cfg: ctx.cfg,
        env: ctx.env,
        targetUrl: probeDetails.url,
      }))
    ) {
      return [
        ...historyFindings,
        warning(
          "Authenticated Gateway health inspection was intentionally skipped because an active credential uses an exec SecretRef.",
          "Rerun `openclaw doctor --lint --only core/doctor/gateway-health --allow-exec` to permit configured secret execution.",
        ),
      ];
    }
    const status = await callGateway<StatusSummary>({
      method: "status",
      params: { includeChannelSummary: false },
      timeoutMs: 3000,
      sharedStateMode: "read-only",
      config: ctx.cfg,
      configPath: ctx.configPath,
      tlsFingerprint: probeDetails.tlsFingerprint,
      preauthHandshakeTimeoutMs: probeDetails.preauthHandshakeTimeoutMs,
    });
    const findings: HealthFinding[] = projectDoctorSecretRuntimeDegradations(status).map(
      (owner) => ({
        checkId: "core/doctor/gateway-health",
        severity: "warning",
        message: `Secret runtime degradation: ${owner.message}`,
        path: owner.path,
        target: owner.target,
        fixHint: `Retry: ${owner.retryHint}`,
      }),
    );
    if (mode === "remote") {
      findings.push(...gatewayCrashFinding(status.recentCrashes ?? []));
    }
    const sqliteWalWarning = formatSqliteWalHealthWarning(status.sqliteWal);
    const renewal = formatTlsRenewalHealthLine(status);
    if (renewal) {
      findings.push({
        checkId: "core/doctor/gateway-health",
        severity: "warning",
        category: "recommended",
        path: "gateway.tls",
        message: renewal,
      });
    }
    if (status.modelReasoningWarning) {
      findings.push(
        warning(
          formatGatewayHealthDiagnostic(status.modelReasoningWarning),
          "Set reasoning: true on the configured model, or choose a non-thinking model.",
        ),
      );
    }
    if (sqliteWalWarning) {
      findings.push(
        warning(`SQLite WAL: ${sqliteWalWarning}`, "Inspect openclaw status --deep output."),
      );
    }
    if (status.installationReplacementWarning) {
      findings.push(
        warning(
          formatGatewayHealthDiagnostic(status.installationReplacementWarning),
          "Wait for the service manager to restart the Gateway; for a foreground Gateway, run `openclaw gateway run` again after it exits.",
        ),
      );
    }
    if (status.startupMigrationWarning) {
      findings.push(
        warning(
          status.startupMigrationWarning.split("\n").map(formatGatewayHealthDiagnostic).join("\n"),
          "Run `openclaw doctor --fix` against the same state and config, then restart the Gateway.",
        ),
      );
    }
    const childRuntimeWarning = status.childRuntime
      ? formatMissingChildRuntimeWarning(status.childRuntime)
      : undefined;
    if (childRuntimeWarning) {
      findings.push(
        warning(
          formatGatewayHealthDiagnostic(childRuntimeWarning),
          "Restart the Gateway through its service manager; for a foreground Gateway, run `openclaw gateway run` again.",
        ),
      );
    }
    for (const plugin of status.degradedPlugins ?? []) {
      const pluginId = formatGatewayHealthDiagnostic(plugin.pluginId);
      findings.push({
        checkId: "core/doctor/gateway-health",
        ...describePluginAvailabilityFailure(
          pluginId,
          formatGatewayHealthDiagnostic(plugin.diagnostic.detail),
        ),
        path: `plugins.entries.${pluginId}`,
        fixHint: "Run `openclaw doctor --fix`, then restart the Gateway.",
      });
    }
    return [...historyFindings, ...findings];
  } catch (error) {
    if (!probeDetails) {
      return [
        ...historyFindings,
        warning(
          `Gateway health inspection could not be prepared: ${formatGatewayHealthDiagnostic(error)}`,
          "Fix Gateway connection configuration, then rerun `openclaw doctor --lint --only core/doctor/gateway-health`.",
        ),
      ];
    }
    const diagnostic = gatewayConnectErrorWasRateLimited(error)
      ? {
          message: GATEWAY_HEALTH_RATE_LIMITED_MESSAGE,
          fixHint: "Wait for the temporary authentication lockout to expire, then rerun doctor.",
        }
      : isGatewayHealthAuthUnavailableError(error)
        ? {
            message:
              "Gateway status could not be inspected because this CLI has no usable token/password or paired device token for read-scope RPCs.",
            fixHint:
              "Configure the Gateway token/password or pair this device, then rerun the selected health check.",
          }
        : {
            message: `Gateway status could not be inspected: ${formatGatewayHealthDiagnostic(error)}`,
            fixHint:
              mode === "remote"
                ? "Verify the remote Gateway URL, network path, TLS settings, and credentials."
                : "Inspect the service with `openclaw gateway status --deep`, or run `openclaw doctor` for guided checks.",
          };
    return [...historyFindings, warning(diagnostic.message, diagnostic.fixHint)];
  }
}

function isGatewayCallTimeout(message: string): boolean {
  return /^gateway timeout after \d+ms(?:\n|$)/.test(message);
}

function isGatewayHealthAuthUnavailableError(error: unknown): boolean {
  return (
    isGatewayCredentialsRequiredError(error) ||
    isGatewaySecretRefUnavailableError(error) ||
    readMissingScopeError(error) !== null
  );
}

function noteGatewayStateDirectory(
  snapshot: Pick<GatewayHello["snapshot"], "stateDir" | "configPath">,
  source: "live Gateway" | "installed Gateway service",
): void {
  if (!snapshot.stateDir) {
    return;
  }
  const comparison = compareCliGatewayStateDirs({
    cliStateDir: resolveStateDir(process.env),
    cliConfigPath: resolveConfigPath(process.env),
    gatewayStateDir: snapshot.stateDir,
    gatewayConfigPath: snapshot.configPath,
    source,
    mode: "warn",
  });
  if (comparison.kind === "warn") {
    note(
      `${comparison.message}\nAfter moving or renaming the state directory, the running Gateway still uses the paths it started with. A full restart is required: \`openclaw gateway restart\` (not a reload). Then rerun \`openclaw doctor\`.\nRun plugin inspection and doctor --fix with the Gateway's OPENCLAW_STATE_DIR and OPENCLAW_CONFIG_PATH. To change the managed service, run \`openclaw gateway install --force\` from the intended profile and review operator-owned service overrides.`,
      "Gateway state directory mismatch",
    );
  }
}

async function noteInstalledGatewayStateDirectory(cfg: OpenClawConfig, timeoutMs: number) {
  // A remote Gateway can use a loopback tunnel or have no configured URL.
  // Neither case makes the local installed service authoritative.
  if (cfg.gateway?.mode === "remote" || isServiceRepairExternallyManaged()) {
    return;
  }
  try {
    if (!isLoopbackGatewayUrl(buildGatewayConnectionDetails({ config: cfg }).url)) {
      return;
    }
    const paths = await inspectInstalledGatewayStatePaths(Math.min(timeoutMs, 3_000));
    if (paths.kind === "known") {
      noteGatewayStateDirectory(paths, "installed Gateway service");
    } else if (paths.kind === "unknown") {
      note(GATEWAY_SERVICE_PATHS_UNVERIFIED, "Gateway state directory");
    }
  } catch {
    note(GATEWAY_SERVICE_PATHS_UNVERIFIED, "Gateway state directory");
  }
}

/**
 * Probes gateway status and reports user-facing connection/auth/channel warnings.
 *
 * A credentials-required gateway still counts as healthy but unauthenticated when the preauth
 * probe confirms the server is reachable.
 */
export async function checkGatewayHealth(params: {
  runtime: RuntimeEnv;
  cfg: OpenClawConfig;
  onFinding?: (finding: HealthFinding) => void;
}): Promise<{ healthOk: boolean; authenticated: boolean; status?: StatusSummary }> {
  const report = (
    message: string,
    title: string,
    category: HealthFinding["category"] = "fix-now",
    fixHint = "Run openclaw gateway status --deep using the same profile and account, inspect the reported startup errors, then rerun Doctor.",
  ) => {
    if (params.onFinding) {
      params.onFinding({
        checkId: "core/doctor/gateway-health",
        severity: category === "historical" ? "info" : "warning",
        category,
        message: `${title}: ${message}`,
        fixHint,
        docsUrl: "https://docs.openclaw.ai/cli/doctor/checks#gateway-and-service-repairs",
      });
    } else {
      note(message, title);
    }
  };
  const replacement = await readLocalInstallationReplacement(params.cfg);
  if (replacement) {
    report(
      replacement.message,
      "Previous Gateway installation replacement",
      "historical",
      "No action needed if the current Gateway is healthy. This records a completed installation replacement.",
    );
  }
  for (const finding of await readLocalGatewayCrashFindings(params.cfg)) {
    report(finding.message, "Gateway crashes", finding.category, finding.fixHint);
  }
  const { bindAgentToolGatewayRequest } = await import("../agents/tools/in-process-gateway.js");
  const requestGateway = bindAgentToolGatewayRequest({ hostedOnly: true });
  const timeoutMs = DEFAULT_RESTART_HEALTH_TIMEOUT_MS;
  let healthOk = false;
  let status: StatusSummary | undefined;
  let gatewaySnapshot: GatewayHello["snapshot"] | undefined;
  try {
    const remainingMs = await waitForGatewayDiagnostic(
      {
        config: params.cfg,
        timeoutMs,
        serviceMode: isServiceRepairExternallyManaged() ? "external" : "native",
      },
      params.runtime,
    );
    if (remainingMs === undefined) {
      return { healthOk: true, authenticated: false };
    }
    const statusStartedAt = performance.now();
    status = await callGateway<StatusSummary>({
      method: "status",
      params: { includeChannelSummary: false },
      timeoutMs: remainingMs,
      sharedStateMode: "read-only",
      config: params.cfg,
      onHelloOk: ({ snapshot }: GatewayHello) => {
        gatewaySnapshot = snapshot;
        noteGatewayStateDirectory(snapshot, "live Gateway");
      },
    });
    const statusElapsedMs = performance.now() - statusStartedAt;
    // Preserve five seconds of channel work, plus the measured round-trip and result-delivery margin.
    const transportMs = Math.ceil(statusElapsedMs) + 1_000;
    const diagnosticsTimeoutMs = Math.min(
      30_000,
      Math.max(timeoutMs, 5_000 + transportMs, Math.ceil(statusElapsedMs * 3)),
    );
    const channelProbeTimeoutMs = Math.max(1, diagnosticsTimeoutMs - transportMs);
    const slowDiagnosticNote = (diagnostic: string) =>
      `Gateway answered status in ${formatDurationSeconds(statusElapsedMs)}; ${diagnostic} diagnostics did not finish within ${formatDurationSeconds(diagnosticsTimeoutMs)}. The host may be slow; this does not mark the Gateway unhealthy.`;
    healthOk = true;
    if (params.cfg.gateway?.mode === "remote") {
      for (const finding of gatewayCrashFinding(status.recentCrashes ?? [])) {
        report(finding.message, "Gateway crashes", finding.category, finding.fixHint);
      }
    }
    const gatewayVersion = status?.runtimeVersion?.trim();
    if (gatewayVersion && gatewayVersion !== VERSION) {
      note(
        [
          `This command is OpenClaw ${VERSION}; the running Gateway is OpenClaw ${gatewayVersion}.`,
          "Check `openclaw --version`, `which openclaw`, and `openclaw gateway status --deep`.",
          "If this mismatch is unexpected, update PATH so `openclaw` points to the version you want, or reinstall the Gateway service from that same OpenClaw install.",
        ].join("\n"),
        "OpenClaw version mismatch",
      );
    }
    const noteWarning = (warning: string | undefined, title: string) => {
      if (warning) {
        report(sanitizeTerminalText(warning), title);
      }
    };
    const renewal = formatTlsRenewalHealthLine(status);
    if (renewal) {
      params.runtime.log(renewal);
    }
    noteWarning(status.startupMigrationWarning, "Startup migration warnings");
    const sqliteWalWarning = formatSqliteWalHealthWarning(status.sqliteWal);
    if (sqliteWalWarning) {
      report(sqliteWalWarning, "SQLite WAL");
    }
    noteWarning(status.modelReasoningWarning, "Model reasoning");
    const childRuntimeWarning = status.childRuntime
      ? formatMissingChildRuntimeWarning(status.childRuntime)
      : undefined;
    noteWarning(childRuntimeWarning, "Gateway runtime");
    noteWarning(status.installationReplacementWarning, "Installation replaced");
    const secretDegradations = projectDoctorSecretRuntimeDegradations(status);
    if (secretDegradations.length > 0) {
      report(
        secretDegradations
          .map((owner) => `- ${owner.message}\n  Retry: ${owner.retryHint}`)
          .join("\n"),
        "Secret runtime degradation",
      );
    }
    if (status.degradedPlugins && status.degradedPlugins.length > 0) {
      report(
        status.degradedPlugins
          .map(
            (plugin) =>
              `- ${plugin.pluginId} (${plugin.diagnostic.reason}): ${plugin.diagnostic.detail}`,
          )
          .join("\n"),
        "Plugins configured unavailable",
      );
    }
    const [channelsResult, exporterResult] = await Promise.allSettled([
      callGateway({
        method: "channels.status",
        params: { probe: true, timeoutMs: channelProbeTimeoutMs },
        timeoutMs: diagnosticsTimeoutMs,
        sharedStateMode: "read-only",
        config: params.cfg,
      }),
      requestGateway({
        method: "diagnostics.stability",
        params: { type: "telemetry.exporter", limit: 1000 },
        timeoutMs: diagnosticsTimeoutMs,
        sharedStateMode: "read-only",
        config: params.cfg,
      }),
    ]);
    if (channelsResult.status === "fulfilled") {
      const issues = collectChannelStatusIssues(channelsResult.value);
      if (issues.length > 0) {
        report(
          issues
            .map(
              (issue) =>
                `- ${issue.channel} ${issue.accountId}: ${issue.message}${
                  issue.fix ? ` (${issue.fix})` : ""
                }`,
            )
            .join("\n"),
          "Channel warnings",
        );
      }
    } else {
      report(
        [
          isGatewayCallTimeout(formatErrorMessage(channelsResult.reason))
            ? slowDiagnosticNote("channel")
            : `Channel status check failed: ${sanitizeTerminalText(formatErrorMessage(channelsResult.reason))}`,
          `Retry: ${formatCliCommand("openclaw channels status --probe")}`,
        ].join("\n"),
        "Channel warnings",
        "recommended",
        "Rerun openclaw channels status --probe to inspect channel readiness; the Gateway answered status successfully.",
      );
    }
    if (exporterResult.status === "fulfilled") {
      const exporterSummary = formatTelemetryExporterSummary(exporterResult.value);
      if (exporterSummary) {
        if (exporterSummary.status === "ok") {
          note(exporterSummary.lines.join("\n"), exporterSummary.title);
        } else {
          report(
            exporterSummary.lines.join("\n"),
            exporterSummary.title,
            "recommended",
            "Inspect openclaw gateway stability --type telemetry.exporter if you use telemetry export; this does not establish a Gateway failure.",
          );
        }
      }
    } else {
      report(
        [
          exporterResult.reason instanceof GatewayProtocolRequestTimeoutError ||
          isGatewayCallTimeout(formatErrorMessage(exporterResult.reason))
            ? slowDiagnosticNote("exporter")
            : `Exporter diagnostics failed: ${sanitizeTerminalText(formatErrorMessage(exporterResult.reason))}`,
          `Retry: ${formatCliCommand("openclaw gateway stability --type telemetry.exporter")}`,
        ].join("\n"),
        "Telemetry exporters",
        "recommended",
        "Rerun openclaw gateway stability --type telemetry.exporter if you use telemetry export; the Gateway answered status successfully.",
      );
    }
    return { healthOk, authenticated: true, status };
  } catch (err) {
    if (!gatewaySnapshot?.stateDir) {
      await noteInstalledGatewayStateDirectory(params.cfg, timeoutMs);
    }
    if (gatewayConnectErrorWasRateLimited(err)) {
      report(
        GATEWAY_HEALTH_RATE_LIMITED_MESSAGE,
        GATEWAY_HEALTH_RATE_LIMITED_TITLE,
        "recommended",
        "Wait for the temporary authentication lockout to expire, then rerun Doctor. The Gateway was reachable; its authenticated health remains unverified.",
      );
      return { healthOk: true, authenticated: false };
    }
    if (isGatewayHealthAuthUnavailableError(err)) {
      const probeDetails = await buildGatewayProbeConnectionDetails({ config: params.cfg });
      const probe = await probeGatewayStatus({
        url: probeDetails.url,
        timeoutMs,
        tlsFingerprint: probeDetails.tlsFingerprint,
        preauthHandshakeTimeoutMs: probeDetails.preauthHandshakeTimeoutMs,
        config: params.cfg,
        json: true,
      });
      if (gatewayProbeResultSawGateway(probe)) {
        if (gatewayProbeResultWasRateLimited(probe)) {
          report(
            GATEWAY_HEALTH_RATE_LIMITED_MESSAGE,
            GATEWAY_HEALTH_RATE_LIMITED_TITLE,
            "recommended",
            "Wait for the temporary authentication lockout to expire, then rerun Doctor. The Gateway was reachable; its authenticated health remains unverified.",
          );
        } else {
          report(
            GATEWAY_HEALTH_CREDENTIALS_REQUIRED_MESSAGE,
            GATEWAY_HEALTH_CREDENTIALS_REQUIRED_TITLE,
            "fix-now",
            "Configure the Gateway token/password or pair this device, then rerun Doctor to verify authenticated health.",
          );
        }
        healthOk = true;
        return { healthOk, authenticated: false };
      }
    }
    const closedDiagnostic = formatGatewayClosedDiagnostic(err);
    if (closedDiagnostic) {
      const gatewayDetails = buildGatewayConnectionDetails({ config: params.cfg });
      report(closedDiagnostic, "Gateway");
      report(formatHealthDiagnosticNote(gatewayDetails.message), "Gateway connection");
    } else if (params.onFinding) {
      report(formatHealthCheckFailure(err), "Gateway health check failed");
    } else {
      params.runtime.error(formatHealthCheckFailure(err));
    }
  }

  return { healthOk, authenticated: false, status };
}

/** Doctor callers also create skipped probes without diagnostic fields. */
type GatewayMemoryProbe = {
  checked: boolean;
  ready: boolean;
  error?: string;
  runtimeFacts?: DoctorMemoryStatusPayload["embeddingRuntime"];
  skipped: boolean;
};

/** Probes gateway memory readiness without forcing deep embedding checks. */
export async function probeGatewayMemoryStatus(params: {
  cfg: OpenClawConfig;
}): Promise<GatewayMemoryProbe> {
  const { bindAgentToolGatewayRequest } = await import("../agents/tools/in-process-gateway.js");
  const requestGateway = bindAgentToolGatewayRequest({ hostedOnly: true });
  try {
    const payload = await requestGateway<DoctorMemoryStatusPayload>({
      method: "doctor.memory.status",
      params: { probe: false },
      timeoutMs: 8_000,
      sharedStateMode: "read-only",
      config: params.cfg,
    });
    if (payload.health) {
      return {
        checked: true,
        ready: payload.health.status === "ready",
        error:
          payload.health.status === "ready"
            ? undefined
            : (payload.health.message ?? `memory provider health is ${payload.health.status}`),
        skipped: false,
      };
    }
    // An intentional shallow skip must not look like an embedding-readiness failure.
    const gatewayChecked = payload.embedding.checked !== false;
    return {
      checked: gatewayChecked,
      ready: payload.embedding.ok,
      error: payload.embedding.error,
      ...(payload.embeddingRuntime ? { runtimeFacts: payload.embeddingRuntime } : {}),
      skipped: !gatewayChecked,
    };
  } catch (err) {
    const message = formatErrorMessage(err);
    const timedOut = isGatewayCallTimeout(message);
    return {
      checked: !timedOut,
      ready: false,
      error: `gateway memory check ${timedOut ? "timed out" : "unavailable"}: ${message}`,
      skipped: false,
    };
  }
}
