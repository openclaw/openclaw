import { throwExpectedCliError } from "../cli/expected-cli-error.js";
import { projectGatewayUrlForDiagnostics } from "../gateway/connection-details.js";
import { describeDatabaseEngineSelection } from "../infra/database-engine/report.js";
import { readUpdateRunStatus } from "../infra/update-run-status.js";
import { type RuntimeEnv, writeRuntimeJson } from "../runtime.js";
import { readBackupRunFreshness } from "../state/backup-run-records.js";
import { collectRecoveryDiskUsage } from "./recovery-disk-usage.js";
import { resolveStatusUpdateChannelInfo } from "./status-all/format.js";
import { resolveStatusDatabaseEngines } from "./status-database-engines.js";
import type { StatusOverviewSurface } from "./status-overview-surface.ts";
import {
  reportStatusScanFailureUnlessInterrupted,
  resolveStatusRuntimeSnapshot,
  resolveStatusUsageSummary,
} from "./status-runtime-shared.ts";
import type { StatusGatewayProbeBudget } from "./status.gateway-probe-budget.js";
import { isLocalStatusHistoryBlocked } from "./status.scan-result.js";

type StatusJsonCommandOptions = {
  deep?: boolean;
  usage?: boolean;
  agent?: string;
  timeoutMs?: number;
  all?: boolean;
};

export function assertStatusUsageAgentScope(opts: StatusJsonCommandOptions): void {
  if (opts.agent !== undefined && opts.usage !== true) {
    throwExpectedCliError("--agent is only valid with --usage");
  }
  if (opts.agent !== undefined && !opts.agent.trim()) {
    throwExpectedCliError("--agent must not be blank");
  }
}

export async function runStatusJsonCommand(params: {
  opts: StatusJsonCommandOptions & StatusGatewayProbeBudget;
  runtime: RuntimeEnv;
}) {
  const { opts } = params;
  assertStatusUsageAgentScope(opts);
  let scan = await import("./status.scan.fast-json.js")
    .then(({ scanStatusJsonFast }) =>
      scanStatusJsonFast(
        {
          timeoutMs: opts.timeoutMs,
          gatewayProbeDeadlineMs: opts.gatewayProbeDeadlineMs,
          all: opts.all,
        },
        params.runtime,
      ),
    )
    .catch((error: unknown) =>
      reportStatusScanFailureUnlessInterrupted(error, params.runtime, opts),
    );
  if (!scan) {
    return;
  }
  const readerBlocked = await isLocalStatusHistoryBlocked(scan);
  const updateRunStatus = readerBlocked ? {} : await readUpdateRunStatus();
  const includeSecurityAudit = opts.all === true || opts.deep === true;
  const inspectionReason = "Local plugin inspection is not collected in online status.";
  const snapshot = await resolveStatusRuntimeSnapshot({
    config: scan.cfg,
    sourceConfig: scan.sourceConfig,
    timeoutMs: opts.timeoutMs,
    gatewayProbeDeadlineMs: opts.gatewayProbeDeadlineMs,
    ...(opts.agent ? { agentId: opts.agent } : {}),
    usage: opts.usage,
    deep: opts.deep,
    gatewayReachable: scan.gatewayReachable,
    ...(scan.gatewayProbe?.startupPhase
      ? { gatewayStartupPhase: scan.gatewayProbe.startupPhase }
      : {}),
    ...(scan.gatewayProbe?.error ? { gatewayProbeError: scan.gatewayProbe.error } : {}),
    includeSecurityAudit: includeSecurityAudit && !scan.collection,
    suppressHealthErrors: true,
    ...(scan.collection && opts.usage
      ? {
          resolveUsage: async (input: Parameters<typeof resolveStatusUsageSummary>[0]) => {
            const { readConfigFileSnapshot, setAppliedRuntimeConfigSnapshot } =
              await import("../config/config.js");
            const configSnapshot = await readConfigFileSnapshot({
              observe: false,
              pluginValidation: "core-only",
            });
            await setAppliedRuntimeConfigSnapshot(
              configSnapshot.runtimeConfig,
              configSnapshot.sourceConfig,
            );
            return resolveStatusUsageSummary({ ...input, config: configSnapshot.runtimeConfig });
          },
        }
      : {}),
  }).catch((error: unknown) =>
    reportStatusScanFailureUnlessInterrupted(error, params.runtime, opts),
  );
  if (!snapshot) {
    return;
  }
  const { securityAudit, usage, health, lastHeartbeat, gatewayService, nodeService } = snapshot;

  const databaseEngines = await resolveStatusDatabaseEngines(scan.cfg, scan.summary.databaseStores);
  const backups = readerBlocked ? undefined : await readBackupRunFreshness(scan.env ?? {});
  scan = { ...scan, ...scan.publish?.() };
  const surface: StatusOverviewSurface = {
    ...scan,
    gatewayService,
    nodeService,
    databaseEngines,
  };
  const projectedSecurityAudit =
    includeSecurityAudit && scan.collection
      ? { collected: false, reason: inspectionReason }
      : securityAudit;
  const pluginCompatibility = opts.all === true ? scan.pluginCompatibility : undefined;
  const channelInfo = resolveStatusUpdateChannelInfo({
    updateConfigChannel: surface.cfg.update?.channel,
    update: surface.update,
  });
  const databaseFamilies = describeDatabaseEngineSelection(surface.cfg, databaseEngines.stores);
  const payload = {
    ...scan.summary,
    ...(scan.summary.unavailable?.includes("channelSummary") ? { channelSummary: null } : {}),
    ...(scan.summary.unavailable?.includes("queuedSystemEvents")
      ? { queuedSystemEvents: null }
      : {}),
    ...(scan.summary.unavailable?.includes("sessions")
      ? { sessions: { ...scan.summary.sessions, count: null } }
      : {}),
    recoveryCopies:
      scan.recoveryCopies ??
      (await collectRecoveryDiskUsage({ cfg: scan.cfg, env: scan.env ?? process.env })),
    os: scan.osSummary,
    update: surface.update,
    updateChannel: channelInfo.channel,
    updateChannelSource: channelInfo.source,
    memory: scan.memory,
    memoryPlugin: scan.memoryPlugin,
    databaseEngines: {
      experimental: false,
      families: databaseFamilies,
      ...databaseEngines,
    },
    gateway: {
      mode: surface.gatewayMode,
      url: projectGatewayUrlForDiagnostics(surface.gatewayConnection.url),
      urlSource: surface.gatewayConnection.urlSource,
      misconfigured: surface.remoteUrlMissing,
      reachable: surface.gatewayReachable,
      ...(surface.gatewayProbe?.startupPhase
        ? { readiness: "still-starting", startupPhase: surface.gatewayProbe.startupPhase }
        : {}),
      connectLatencyMs: surface.gatewayProbe?.connectLatencyMs ?? null,
      self: surface.gatewaySelf ?? null,
      error: surface.gatewayProbe?.error ?? null,
      authWarning: surface.gatewayProbeAuthWarning ?? null,
    },
    gatewayService: surface.gatewayService,
    nodeService: surface.nodeService,
    agents: scan.agentStatus,
    ...(scan.configDiagnostics ? { configDiagnostics: scan.configDiagnostics } : {}),
    secretDiagnostics: scan.secretDiagnostics,
    ...(projectedSecurityAudit ? { securityAudit: projectedSecurityAudit } : {}),
    ...(pluginCompatibility
      ? {
          pluginCompatibility: {
            count: pluginCompatibility.length,
            warnings: pluginCompatibility,
          },
        }
      : {}),
    ...(health || usage || lastHeartbeat
      ? {
          health,
          usage,
          lastHeartbeat,
        }
      : {}),
  };
  if (backups?.latest || backups?.latestOk) {
    Object.assign(payload, { backups });
  }
  writeRuntimeJson(params.runtime, {
    ...payload,
    ...(scan.collection
      ? {
          collection: {
            ...scan.collection,
            notCollected: [
              ...scan.collection.notCollected,
              ...(readerBlocked
                ? [
                    {
                      fields: ["updateRunStatus", "backups"],
                      reason: "Local history requires the unavailable PostgreSQL reader.",
                    },
                  ]
                : []),
              ...(includeSecurityAudit
                ? [{ fields: ["securityAudit"], reason: inspectionReason }]
                : []),
            ],
          },
          ...(opts.all === true
            ? {
                pluginCompatibility: {
                  count: 0,
                  warnings: [],
                  collected: false,
                  reason: inspectionReason,
                },
              }
            : {}),
        }
      : {}),
    ...(Object.keys(updateRunStatus).length ? { updateRunStatus } : {}),
  });
}
