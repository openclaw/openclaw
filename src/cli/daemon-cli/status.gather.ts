import {
  isDefaultInstallIdentity,
  resolveConfigPath,
  resolveStateDir,
} from "../../config/paths.js";
import type { OpenClawConfig } from "../../config/types.js";
import { resolveSecretInputRef } from "../../config/types.secrets.js";
import { readLastGatewayErrorLine } from "../../daemon/diagnostics.js";
import { inspectGatewayHeapLimit } from "../../daemon/gateway-heap.js";
import type { FindExtraGatewayServicesOptions } from "../../daemon/inspect.js";
import { formatServiceLabel } from "../../daemon/runtime-format.js";
import type { ServiceConfigAudit } from "../../daemon/service-audit.js";
import { mergeGatewayServiceEnv } from "../../daemon/service-env-merge.js";
import {
  inspectGatewayServiceInstallationDrift,
  summarizeGatewayServiceLayout,
} from "../../daemon/service-layout.js";
import type { GatewayServiceCommandConfig } from "../../daemon/service-types.js";
import { projectGatewayUrlForDiagnostics } from "../../gateway/connection-details.js";
import { gatewaySecretInputPathCanWin } from "../../gateway/credentials-secret-inputs.js";
import { trimToUndefined } from "../../gateway/credentials.js";
import { resolveGatewayRequiredListenHosts } from "../../gateway/net.js";
import { resolveGatewayProbeCredentialConfig } from "../../gateway/probe-auth.js";
import {
  ALL_GATEWAY_SECRET_INPUT_PATHS,
  readGatewaySecretInputValue,
} from "../../gateway/secret-input-paths.js";
import {
  readGatewayLastShutdownAsync,
  readGatewayRecentCrashesAsync,
} from "../../infra/gateway-boot-lifecycle.js";
import { StateDatabaseOfflineMaintenanceError } from "../../infra/gateway-state-owner-errors.js";
import { isGatewayExternallySupervised } from "../../infra/gateway-supervision.js";
import { resolveOpenClawPackageRoot } from "../../infra/openclaw-root.js";
import { inspectPortConnections } from "../../infra/ports-inspect.js";
import type { PortConnection } from "../../infra/ports-types.js";
import { resolveEnvironmentValue } from "../../infra/process-env.js";
import { readGatewayRestartHandoffSync } from "../../infra/restart-handoff.js";
import { describeUnreadableStateDatabase } from "../../infra/state-repair-message.js";
import { inspectWindowsGatewayFirewall } from "../../infra/windows-gateway-firewall-diagnostics.js";
import { resolveConfiguredLogFilePath } from "../../logging/log-file-path.js";
import { loadInstalledPluginIndexInstallRecords } from "../../plugins/installed-plugin-index-record-reader.js";
import {
  detectPluginVersionDrift,
  hasOfficialPluginVersionCandidates,
  type PluginVersionDriftReport,
  type PluginVersionRestartReadiness,
} from "../../plugins/plugin-version-drift.js";
import { withLiveStateReads } from "../../state/artifact-preserving-state-reads.js";
import { VERSION } from "../../version.js";
import { resolveGatewayLocalPortOverride } from "../gateway-port-option.js";
import {
  checkGatewayForegroundStartup,
  checkGatewayServiceStartup,
  checkLoopbackGatewayStartup,
  isStoppedGatewayServiceTarget,
} from "../gateway-start-hint.js";
import { parseTimeoutMsWithFallback } from "../parse-timeout.js";
import { formatGatewayServiceInstallationDrift, type GatewayCrashHistory } from "./shared.js";
import { readDaemonStatusConfig } from "./status.config.js";
import { inspectDaemonPortStatuses, resolveGatewayStatusSummary } from "./status.gateway.js";
import { projectDaemonRuntimeStatus } from "./status.projection.js";
import { readDaemonServiceStatus } from "./status.service.js";
import type { GatewayRpcOpts } from "./types.js";

async function loadDaemonConfigContext(
  command: GatewayServiceCommandConfig | null,
  opts: { deep?: boolean } = {},
) {
  const mergedDaemonEnv = mergeGatewayServiceEnv(process.env, command);

  const cliConfigPath = resolveConfigPath(process.env, resolveStateDir(process.env));
  const daemonConfigPath = resolveConfigPath(mergedDaemonEnv, resolveStateDir(mergedDaemonEnv));
  const sameConfigPath = cliConfigPath === daemonConfigPath;
  const cliConfigRead = await readDaemonStatusConfig({
    env: process.env,
    configPath: cliConfigPath,
    deep: opts.deep,
  });
  const sharesDaemonConfigContext = sameConfigPath && (cliConfigRead.mode === "fast" || !command);
  const daemonConfigRead = sharesDaemonConfigContext
    ? cliConfigRead
    : await readDaemonStatusConfig({
        env: mergedDaemonEnv,
        configPath: daemonConfigPath,
        deep: opts.deep,
      });

  return {
    mergedDaemonEnv,
    cliCfg: cliConfigRead.cfg,
    daemonCfg: daemonConfigRead.cfg,
    cliConfigSummary: cliConfigRead.summary,
    daemonConfigSummary: daemonConfigRead.summary,
    configMismatch: cliConfigRead.summary.path !== daemonConfigRead.summary.path,
  };
}

async function inspectEstablishedGatewayClients(params: {
  daemonPort: number;
  deep?: boolean;
  gatewayMode?: string;
}): Promise<{ port: number; established: PortConnection[] } | undefined> {
  if (params.deep !== true || params.gatewayMode === "remote") {
    return undefined;
  }
  const result = await inspectPortConnections(params.daemonPort).catch(() => null);
  const establishedClients = result?.connections.filter(
    (connection) => connection.direction !== "server",
  );
  if (!result || !establishedClients || establishedClients.length === 0) {
    return undefined;
  }
  return {
    port: result.port,
    established: establishedClients,
  };
}

function hasActiveGatewayExecProbeCredential(params: {
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  explicitAuth: { token?: string; password?: string };
}): boolean {
  const cfg = resolveGatewayProbeCredentialConfig({
    cfg: params.cfg,
    mode: "local",
  });
  return ALL_GATEWAY_SECRET_INPUT_PATHS.some((path) => {
    if (
      !gatewaySecretInputPathCanWin({
        config: cfg,
        env: params.env,
        explicitAuth: params.explicitAuth,
        modeOverride: "local",
        path,
        remoteTokenFallback: "remote-only",
        remotePasswordFallback: "remote-only",
      })
    ) {
      return false;
    }
    const ref = resolveSecretInputRef({
      value: readGatewaySecretInputValue(cfg, path),
      defaults: cfg.secrets?.defaults,
    }).ref;
    return ref?.source === "exec";
  });
}

async function checkStatusStateSchema(
  stateEnv: NodeJS.ProcessEnv,
  inPlace: boolean,
  signal?: AbortSignal,
  startupPid?: number,
): Promise<void> {
  const {
    preflightOpenClawDatabaseSchemas,
    OpenClawDatabaseSchemaPreflightError,
    getOpenClawDatabaseReadinessFailure,
  } = await import("../../state/openclaw-database-preflight.js");
  const schemas = await preflightOpenClawDatabaseSchemas({
    env: stateEnv,
    scope: "state",
    ...(inPlace ? { inspectStateInPlace: true } : { preferStateWalRead: true }),
    signal,
  });
  if (schemas.incompatible.length > 0) {
    throw new OpenClawDatabaseSchemaPreflightError(schemas.incompatible);
  }
  const unreadableStateDatabase = schemas.indeterminate.find(
    (database) => database.kind === "state",
  );
  if (unreadableStateDatabase) {
    const cause = getOpenClawDatabaseReadinessFailure(unreadableStateDatabase);
    const holder =
      cause instanceof StateDatabaseOfflineMaintenanceError && cause.localHolder && cause.holderPid;
    if (startupPid && holder === startupPid) {
      throw cause;
    }
    const { problem, recovery } = describeUnreadableStateDatabase(
      unreadableStateDatabase.path,
      unreadableStateDatabase.reason,
      { cause },
    );
    const error = new Error(`${problem}. ${recovery}`);
    if (holder) {
      Object.assign(error, { code: "STATE_DATABASE_OFFLINE_MAINTENANCE" });
    }
    throw error;
  }
}

async function gatherDaemonStatusImpl(
  opts: {
    rpc: GatewayRpcOpts;
    dashboardTarget?: { port: number; probeUrl: string };
    probe: boolean;
    probeForPluginVersionOnly?: boolean;
    requireRpc?: boolean;
    signal?: AbortSignal;
    deep?: boolean;
    allowExecSecretRefs?: boolean;
    pluginVersionTarget?: "running" | "restart";
  } & FindExtraGatewayServicesOptions,
) {
  const startedAt = performance.now();
  const localPortOverride = resolveGatewayLocalPortOverride(opts.rpc);
  const timeoutMs = parseTimeoutMsWithFallback(opts.rpc.timeout, 10_000, {
    invalidType: "error",
  });
  const { service, state: serviceState } = await readDaemonServiceStatus({
    env: process.env,
    timeoutMs:
      process.platform === "win32" && opts.rpc.timeout === undefined ? undefined : timeoutMs,
  });
  const { command, env: serviceEnv, loadState, runtime } = serviceState;
  const loaded = loadState.status === "loaded";
  const useNativeServiceTargetContext =
    !serviceState.inspectionFailed &&
    command?.foreignServiceAccount === undefined &&
    localPortOverride === undefined &&
    serviceState.inspectionReason !== "service-manager-unavailable" &&
    isDefaultInstallIdentity(process.env) &&
    !isGatewayExternallySupervised(process.env);
  const targetServiceCommand = useNativeServiceTargetContext ? command : null;
  const serviceLayout = command
    ? await summarizeGatewayServiceLayout(command).catch(() => undefined)
    : undefined;
  const activePackageRoot = serviceLayout?.packageRootReal
    ? await resolveOpenClawPackageRoot({
        moduleUrl: import.meta.url,
        argv1: process.argv[1],
      }).catch(() => null)
    : null;
  const installationDrift = activePackageRoot
    ? await inspectGatewayServiceInstallationDrift(serviceLayout, activePackageRoot).catch(
        () => undefined,
      )
    : undefined;
  const inspectStatusSchema = opts.deep && !trimToUndefined(opts.rpc.url);
  const doctorRead = opts.pluginVersionTarget === "restart";
  const stateEnv = mergeGatewayServiceEnv(process.env, targetServiceCommand);
  const checkSchemaBeforeProbe = inspectStatusSchema && (doctorRead || !opts.probe);
  if (checkSchemaBeforeProbe) {
    await checkStatusStateSchema(stateEnv, !doctorRead, opts.signal);
  }
  const refusedRestartRecovery =
    inspectStatusSchema && installationDrift && runtime?.status === "stopped"
      ? await import("../update-cli/update-refused-restart-recovery.js")
          .then(({ readRefusedRestartRecovery }) =>
            readRefusedRestartRecovery({ activeRoot: activePackageRoot, stateEnv }),
          )
          .catch(() => undefined)
      : undefined;
  const restartHandoff = opts.deep ? readGatewayRestartHandoffSync(serviceEnv) : null;
  const configAudit: ServiceConfigAudit = await import("../../daemon/service-audit.js").then(
    async ({ auditGatewayServiceConfig, reportableDefinitionError }) => {
      const audit = await auditGatewayServiceConfig({ env: process.env, command, timeoutMs });
      return { ...audit, definitionDriftError: reportableDefinitionError(audit) };
    },
  );
  const {
    mergedDaemonEnv,
    cliCfg,
    daemonCfg,
    cliConfigSummary,
    daemonConfigSummary,
    configMismatch,
  } = await loadDaemonConfigContext(targetServiceCommand, {
    deep: opts.deep,
  });
  const { dashboardTarget } = opts;
  const summary = await resolveGatewayStatusSummary({
    cliCfg,
    daemonCfg,
    mergedDaemonEnv:
      dashboardTarget && targetServiceCommand
        ? {
            ...mergedDaemonEnv,
            OPENCLAW_GATEWAY_PORT: resolveEnvironmentValue(
              targetServiceCommand.environment,
              "OPENCLAW_GATEWAY_PORT",
            ),
          }
        : mergedDaemonEnv,
    commandProgramArguments: targetServiceCommand?.programArguments,
    rpcUrlOverride: opts.rpc.url,
    localPortOverride,
  });
  const { daemonPort } = summary;
  const cliPort = dashboardTarget?.port ?? summary.cliPort;
  const selectedUrl = dashboardTarget && new URL(dashboardTarget.probeUrl);
  const dashboardMatchesNative =
    selectedUrl !== undefined &&
    (loadState.status === "not-loaded" || targetServiceCommand !== null) &&
    dashboardTarget?.port === daemonPort &&
    selectedUrl.protocol === (summary.gateway.tlsEnabled ? "wss:" : "ws:") &&
    (selectedUrl.hostname === "127.0.0.1" || selectedUrl.hostname === summary.gateway.bindHost);
  const tlsEnabled = daemonCfg.gateway?.tls?.enabled === true;
  const localCertificate =
    opts.probe &&
    !summary.probeUrlOverride &&
    tlsEnabled &&
    (!dashboardTarget || dashboardMatchesNative)
      ? await import("../../infra/tls/gateway.js").then(({ inspectGatewayTlsCertificate }) =>
          inspectGatewayTlsCertificate(daemonCfg.gateway?.tls),
        )
      : undefined;
  const dashboardUsesNative =
    dashboardMatchesNative &&
    (dashboardTarget?.probeUrl === summary.probeUrl || localCertificate?.ok === true);
  const probeUrlOverride =
    summary.probeUrlOverride ??
    (dashboardTarget && !dashboardUsesNative ? dashboardTarget.probeUrl : null);
  const probeUrl = probeUrlOverride ?? dashboardTarget?.probeUrl ?? summary.probeUrl;
  const gateway = dashboardTarget
    ? { ...summary.gateway, probeUrl: projectGatewayUrlForDiagnostics(probeUrl) }
    : summary.gateway;
  const hasUrlOverride = Boolean(probeUrlOverride);
  const serviceTargetsProbe =
    useNativeServiceTargetContext &&
    (dashboardTarget ? dashboardMatchesNative && !summary.probeUrlOverride : !hasUrlOverride);
  const shouldInspectLocalGateway = !hasUrlOverride;
  const canInspectRestartPluginVersions =
    shouldInspectLocalGateway &&
    useNativeServiceTargetContext &&
    Boolean(targetServiceCommand || loaded);
  let duelingScopesWarning: string | null = null;
  if (opts.deep && serviceTargetsProbe && process.platform === "linux") {
    const { findSystemdGatewayInstallation, formatDuelingScopesWarning } =
      await import("../../daemon/systemd-scope.js");
    const installation = await findSystemdGatewayInstallation(serviceEnv).catch(() => null);
    duelingScopesWarning = installation
      ? formatDuelingScopesWarning(installation, daemonPort)
      : null;
  }
  const windowsFirewall =
    opts.deep === true && shouldInspectLocalGateway
      ? await inspectWindowsGatewayFirewall({
          bind: gateway.bindMode,
          port: daemonPort,
        })
      : undefined;
  const { portStatus, portCliStatus } = await inspectDaemonPortStatuses({
    daemonPort,
    cliPort,
    daemonBindHost: gateway.bindHost,
  });
  const establishedClients = await inspectEstablishedGatewayClients({
    daemonPort,
    deep: opts.deep,
    gatewayMode: shouldInspectLocalGateway ? "local" : "remote",
  });

  let extraServices: Awaited<
    ReturnType<typeof import("../../daemon/inspect.js").findExtraGatewayServices>
  >["services"] = [];
  let extraServiceInspectionErrors: Awaited<
    ReturnType<typeof import("../../daemon/inspect.js").findExtraGatewayServices>
  >["errors"] = [];
  if (opts.deep) {
    try {
      const found = await import("../../daemon/inspect.js").then(({ findExtraGatewayServices }) =>
        findExtraGatewayServices(process.env, {
          deep: true,
        }),
      );
      extraServices = found.services.filter(
        (extra) =>
          extra.platform !== "linux" ||
          extra.scope !== runtime?.systemd?.scope ||
          extra.label !== runtime?.systemd?.unit,
      );
      extraServiceInspectionErrors = found.errors;
    } catch {
      extraServiceInspectionErrors = [
        {
          source: "gateway-services",
          message: "Gateway service inspection failed.",
        },
      ];
    }
  }
  const launchdDiagnostics =
    process.platform === "darwin"
      ? await import("./status.launchd.js").then(({ gatherLaunchdJobDiagnostics }) =>
          gatherLaunchdJobDiagnostics(serviceEnv, Boolean(opts.deep)),
        )
      : {};

  let daemonProbeAuth: { token?: string; password?: string } | undefined;
  let rpcAuthWarning: string | undefined;
  let redactedProbeCredential = false;
  let allowRpcConfigCredentials = true;
  let skippedProbeAuthForDisabledExecSecretRef = false;
  if (opts.probe) {
    const explicitAuth = {
      token: trimToUndefined(opts.rpc.token),
      password: trimToUndefined(opts.rpc.password),
    };
    const canResolveProbeAuth =
      opts.allowExecSecretRefs !== false ||
      !hasActiveGatewayExecProbeCredential({
        cfg: daemonCfg,
        env: mergedDaemonEnv,
        explicitAuth,
      });
    if (probeUrlOverride || explicitAuth.token || explicitAuth.password) {
      daemonProbeAuth = explicitAuth;
    } else if (daemonCfg.gateway?.auth?.mode === "none") {
      daemonProbeAuth = {};
    } else if (canResolveProbeAuth) {
      const probeAuthResolution = await import("../../gateway/probe-auth.js").then(
        ({ resolveGatewayProbeAuthSafeWithSecretInputs }) =>
          resolveGatewayProbeAuthSafeWithSecretInputs({
            cfg: daemonCfg,
            mode: "local",
            env: mergedDaemonEnv,
            explicitAuth,
          }),
      );
      daemonProbeAuth = probeAuthResolution.auth;
      rpcAuthWarning = probeAuthResolution.warning;
      redactedProbeCredential = probeAuthResolution.warningCode === "SECRET_REF_REDACTED_VALUE";
    } else {
      allowRpcConfigCredentials = false;
      skippedProbeAuthForDisabledExecSecretRef = true;
      rpcAuthWarning =
        "Gateway check auth skipped because gateway credentials use an exec SecretRef and exec SecretRefs are disabled for this status request.";
    }
  }

  let publishedCrashes: GatewayCrashHistory["recentCrashes"];
  const shouldProbe =
    opts.probe &&
    (!opts.probeForPluginVersionOnly || !doctorRead || canInspectRestartPluginVersions);
  const stoppedService = isStoppedGatewayServiceTarget({
    target: serviceTargetsProbe,
    loaded,
    runtime,
    portSource: gateway.portSource,
  });
  const checkLocalStartup = async (signal?: AbortSignal) => {
    if (
      hasUrlOverride ||
      configMismatch ||
      !cliConfigSummary.valid ||
      // A stopped service applies its trusted dotenv before validating the launch config.
      (!stoppedService && !daemonConfigSummary.valid) ||
      cliCfg.gateway?.mode !== "local" ||
      (serviceTargetsProbe &&
        (runtime?.systemd?.startRefusal ||
          daemonPort !== summary.cliPort ||
          resolveStateDir(mergedDaemonEnv) !== resolveStateDir(process.env) ||
          (loaded && !targetServiceCommand)))
    ) {
      return false;
    }
    if (!stoppedService) {
      return opts.deep
        ? checkLoopbackGatewayStartup(cliCfg, undefined, signal)
        : checkGatewayForegroundStartup({
            signal,
            env: process.env,
            configPath: cliConfigSummary.path,
          }).catch(() => false);
    }
    if (!targetServiceCommand) {
      return false;
    }
    return checkGatewayServiceStartup({
      command: targetServiceCommand,
      port: daemonPort,
      configPath: daemonConfigSummary.path,
      serviceVersion: serviceLayout?.packageVersion,
      callerConfig: opts.deep ? cliCfg : undefined,
      signal,
    }).catch(() => false);
  };
  const rpc = shouldProbe
    ? await import("./probe.js").then(({ probeGatewayStatus }) =>
        probeGatewayStatus({
          url: probeUrl,
          ...(probeUrlOverride ? { urlOverride: probeUrlOverride } : {}),
          localPortOverride,
          checkLocalStartup,
          token: daemonProbeAuth?.token,
          password: daemonProbeAuth?.password,
          config: {
            ...daemonCfg,
            gateway: {
              ...daemonCfg.gateway,
              mode: "local",
              remote: daemonCfg.gateway?.remote
                ? {
                    url: daemonCfg.gateway.remote.url,
                    edgeAuth: daemonCfg.gateway.remote.edgeAuth,
                    tlsFingerprint: daemonCfg.gateway.remote.tlsFingerprint,
                  }
                : undefined,
              auth:
                !hasUrlOverride && daemonCfg.gateway?.auth?.mode
                  ? { mode: daemonCfg.gateway.auth.mode }
                  : undefined,
              tls: undefined,
            },
          },
          tlsFingerprint: localCertificate?.ok
            ? localCertificate.value.fingerprintSha256
            : undefined,
          timeoutMs,
          ...(opts.signal ? { signal: opts.signal } : {}),
          json: opts.rpc.json,
          requireRpc: opts.requireRpc,
          ...(opts.deep && shouldInspectLocalGateway && !doctorRead
            ? { onRecentCrashes: (crashes) => (publishedCrashes = crashes) }
            : {}),
          allowRpcConfigCredentials,
          configPath: daemonConfigSummary.path,
        }),
      )
    : undefined;
  if (rpc?.ok && !skippedProbeAuthForDisabledExecSecretRef && !redactedProbeCredential) {
    rpcAuthWarning = undefined;
  }
  const health =
    opts.probe && serviceTargetsProbe && loaded && rpc?.ok !== true
      ? await import("./restart-health.js")
          .then(async ({ inspectGatewayRestart }) => {
            const params = {
              service,
              port: daemonPort,
              env: serviceEnv,
              probeHosts: resolveGatewayRequiredListenHosts(gateway.bindHost),
            };
            if (opts.rpc.timeout === undefined) {
              return inspectGatewayRestart(params);
            }
            const { createGatewayRestartDeadline } = await import("./restart-health-deadline.js");
            const { GATEWAY_RESTART_PROBE_TIMEOUT_MS } = await import("./restart-health-probe.js");
            const deadline = createGatewayRestartDeadline({ timeoutMs, signal: opts.signal });
            try {
              return await inspectGatewayRestart({
                ...params,
                deadline,
                probeTimeoutMs: GATEWAY_RESTART_PROBE_TIMEOUT_MS,
              });
            } finally {
              deadline.dispose();
            }
          })
          .catch(() => undefined)
      : undefined;
  if (
    inspectStatusSchema &&
    shouldInspectLocalGateway &&
    !checkSchemaBeforeProbe &&
    publishedCrashes === undefined
  ) {
    if (
      opts.requireRpc &&
      serviceTargetsProbe &&
      loaded &&
      runtime?.status === "running" &&
      runtime.pid
    ) {
      const { readServiceStartupState } = await import("./service-start-maintenance.js");
      await readServiceStartupState(
        () => checkStatusStateSchema(stateEnv, true, opts.signal, runtime.pid),
        "status",
        undefined,
        {
          serviceEnv,
          signal: opts.signal,
          remainingMs: () => Math.max(0, startedAt + timeoutMs - performance.now()),
        },
      );
    } else {
      await checkStatusStateSchema(stateEnv, true, opts.signal);
    }
  }
  const lastShutdown =
    opts.deep && shouldInspectLocalGateway
      ? await readGatewayLastShutdownAsync(mergedDaemonEnv).catch(() => undefined)
      : undefined;
  const crashHistory: GatewayCrashHistory | undefined = !shouldInspectLocalGateway
    ? undefined
    : publishedCrashes
      ? { recentCrashes: publishedCrashes }
      : await readGatewayRecentCrashesAsync(mergedDaemonEnv).then(
          (recentCrashes) => ({ recentCrashes }),
          (error: unknown) => ({ crashHistoryError: String(error) }),
        );
  const gatewayVersion = opts.probe
    ? ((rpc && "server" in rpc ? rpc.server?.version : undefined) ??
      (rpc && "version" in rpc ? rpc.version : undefined) ??
      null)
    : undefined;

  let lastError: string | undefined;
  if (
    shouldInspectLocalGateway &&
    loaded &&
    portStatus &&
    (portStatus.status !== "busy" || rpc?.ok === false)
  ) {
    lastError = (await readLastGatewayErrorLine(mergedDaemonEnv)) ?? undefined;
  }

  let pluginVersionDrift: PluginVersionDriftReport | undefined;
  let pluginVersionRestartReadiness: PluginVersionRestartReadiness | undefined;
  if (shouldInspectLocalGateway) {
    const loadInstallRecords = () =>
      loadInstalledPluginIndexInstallRecords({
        env: mergedDaemonEnv,
      });
    try {
      if (opts.pluginVersionTarget === "restart") {
        const runningGatewayVersion = gatewayVersion ?? undefined;
        if (canInspectRestartPluginVersions) {
          const installRecords = await loadInstallRecords();
          if (hasOfficialPluginVersionCandidates({ installRecords, config: daemonCfg })) {
            if (!targetServiceCommand) {
              pluginVersionRestartReadiness = {
                status: "unresolved",
                reason:
                  "Gateway service command is unavailable, so the post-restart OpenClaw version is unknown.",
                ...(runningGatewayVersion ? { runningGatewayVersion } : {}),
              };
            } else {
              const layout = await summarizeGatewayServiceLayout(targetServiceCommand);
              if (!layout?.packageVersion) {
                pluginVersionRestartReadiness = {
                  status: "unresolved",
                  reason:
                    "Gateway service package version is unavailable, so the post-restart OpenClaw version is unknown.",
                  ...(runningGatewayVersion ? { runningGatewayVersion } : {}),
                };
              } else {
                const report = detectPluginVersionDrift({
                  gatewayVersion: layout.packageVersion,
                  installRecords,
                  config: daemonCfg,
                });
                pluginVersionRestartReadiness = {
                  status: "resolved",
                  report,
                  ...(runningGatewayVersion ? { runningGatewayVersion } : {}),
                };
              }
            }
          }
        }
      } else {
        const installRecords = await loadInstallRecords();
        pluginVersionDrift = detectPluginVersionDrift({
          gatewayVersion: gatewayVersion ?? VERSION,
          installRecords,
          config: daemonCfg,
        });
      }
    } catch {
      if (opts.pluginVersionTarget === "restart") {
        pluginVersionRestartReadiness = {
          status: "unresolved",
          reason:
            "Plugin restart readiness could not be inspected, so post-restart compatibility is unknown.",
          ...(gatewayVersion ? { runningGatewayVersion: gatewayVersion } : {}),
        };
      } else {
        pluginVersionDrift = undefined;
      }
    }
  }

  const hostDesktop = await (
    await import("../../gateway/desktop/host-source.js")
  ).inspectHostDesktop({ config: daemonCfg.desktop?.host });
  const targetRole: "target" | "diagnostic-only" = serviceTargetsProbe
    ? "target"
    : "diagnostic-only";

  const projection = await projectDaemonRuntimeStatus({
    deep: opts.deep,
    service,
    state: serviceState,
  });

  return {
    cli: projection.cli,
    logFile: await resolveConfiguredLogFilePath(cliCfg),
    service: {
      inspectionReason: serviceState.inspectionReason,
      label: formatServiceLabel(service.label, runtime),
      ...(serviceState.systemdInstallation
        ? { systemdInstallation: serviceState.systemdInstallation }
        : {}),
      loaded: loadState.status === "unknown" ? null : loaded,
      loadState,
      loadedText: service.loadedText,
      notLoadedText: service.notLoadedText,
      targetRole,
      command,
      ...projection.runtimeIntent,
      ...(serviceLayout ? { layout: serviceLayout } : {}),
      ...(installationDrift
        ? {
            installationDrift: formatGatewayServiceInstallationDrift(
              installationDrift,
              process.env,
              { command, nextStep: refusedRestartRecovery },
            ),
          }
        : {}),
      runtime: runtime?.inspectionFailure
        ? {
            ...runtime,
            detail: `${runtime.detail}; retry with openclaw gateway status --deep`,
          }
        : runtime,
      configAudit,
      ...(command
        ? {
            gatewayHeap: inspectGatewayHeapLimit(
              command.environment?.NODE_OPTIONS,
              command.programArguments,
            ),
          }
        : {}),
      ...(restartHandoff ? { restartHandoff } : {}),
      ...launchdDiagnostics,
    },
    config: {
      cli: cliConfigSummary,
      daemon: daemonConfigSummary,
      ...(configMismatch ? { mismatch: true } : {}),
    },
    gateway: {
      ...gateway,
      ...crashHistory,
      ...(lastShutdown ? { lastShutdown } : {}),
      ...(duelingScopesWarning ? { duelingScopesWarning } : {}),
      ...(windowsFirewall?.applies ? { windowsFirewall } : {}),
      ...(opts.probe
        ? {
            version: gatewayVersion,
          }
        : {}),
    },
    hostDesktop: hostDesktop.status,
    port: portStatus,
    ...(portCliStatus ? { portCli: portCliStatus } : {}),
    ...(establishedClients ? { connections: establishedClients } : {}),
    lastError,
    ...(rpc
      ? {
          rpc: {
            ...rpc,
            ...("localTarget" in rpc && rpc.localTarget && !stoppedService
              ? { startupVersion: cliCfg.meta?.lastTouchedVersion }
              : {}),
            url: gateway.probeUrl,
            ...(rpcAuthWarning ? { authWarning: rpcAuthWarning } : {}),
          },
        }
      : {}),
    ...(health
      ? {
          health: {
            healthy: health.healthy,
            staleGatewayPids: health.staleGatewayPids,
          },
        }
      : {}),
    extraServices,
    ...(extraServiceInspectionErrors.length > 0 ? { extraServiceInspectionErrors } : {}),
    ...(pluginVersionDrift ? { pluginVersionDrift } : {}),
    ...(pluginVersionRestartReadiness ? { pluginVersionRestartReadiness } : {}),
  };
}

type GatheredDaemonStatus = Awaited<ReturnType<typeof gatherDaemonStatusImpl>>;
type GatheredDaemonService = GatheredDaemonStatus["service"];
type GatheredDaemonRpc = NonNullable<GatheredDaemonStatus["rpc"]>;
type UnionKeys<Value> = Value extends Value ? keyof Value : never;
type UnionValue<Value, Key extends PropertyKey> = Value extends Value
  ? Key extends keyof Value
    ? Value[Key]
    : never
  : never;
type RequiredDaemonServiceField = "label" | "loaded" | "loadState" | "loadedText" | "notLoadedText";
type CompatibleDaemonRpcValue<Key extends PropertyKey> = Key extends "server" | "auth"
  ? Partial<NonNullable<UnionValue<GatheredDaemonRpc, Key>>>
  : Key extends "capability"
    ? string
    : UnionValue<GatheredDaemonRpc, Key>;

export type DaemonStatus = Partial<
  Omit<GatheredDaemonStatus, "service" | "extraServices" | "config" | "rpc">
> & {
  service: Pick<GatheredDaemonService, RequiredDaemonServiceField> &
    Partial<Omit<GatheredDaemonService, RequiredDaemonServiceField>>;
  extraServices: GatheredDaemonStatus["extraServices"];
  config?: Pick<NonNullable<GatheredDaemonStatus["config"]>, "cli"> &
    Partial<Omit<NonNullable<GatheredDaemonStatus["config"]>, "cli">>;
  rpc?: { ok: GatheredDaemonRpc["ok"] } & {
    [Key in Exclude<UnionKeys<GatheredDaemonRpc>, "ok">]?: CompatibleDaemonRpcValue<Key>;
  };
};

export async function gatherDaemonStatus(
  opts: Parameters<typeof gatherDaemonStatusImpl>[0],
): Promise<DaemonStatus> {
  return opts.pluginVersionTarget === "restart"
    ? gatherDaemonStatusImpl(opts)
    : withLiveStateReads(() => gatherDaemonStatusImpl(opts));
}
