import path from "node:path";
import { listAgentIds, tryResolveDefaultAgentId } from "../agents/agent-roster.js";
import { resolveAgentDir } from "../agents/agent-scope-config.js";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { measureCliCommandStartup } from "../cli/command-startup-timing.js";
import type { OpenClawConfig } from "../config/types.js";
import type { UpdateCheckResult } from "../infra/update-check.js";
import { runExec } from "../process/exec.js";
import type { StatusGatewayProbeBudget } from "./status.gateway-probe-budget.js";
import {
  buildTailscaleHttpsUrl,
  resolveGatewayProbeSnapshot,
  type GatewayProbeSnapshot,
} from "./status.scan.shared.js";

function buildColdStartUpdateResult(): UpdateCheckResult {
  return {
    root: null,
    installKind: "unknown",
    packageManager: "unknown",
  };
}

function resolveColdStartPaths(cfg: OpenClawConfig, id: string) {
  try {
    return {
      workspaceDir: resolveAgentWorkspaceDir(cfg, id),
      sessionsPath: path.join(resolveAgentDir(cfg, id), "openclaw-agent.sqlite"),
    };
  } catch {
    return { workspaceDir: null, sessionsPath: "" };
  }
}

/** First-run status skips the session stores; the roster is still a config fact. */
export function buildColdStartAgentLocalStatuses(cfg: OpenClawConfig) {
  const agentIds = listAgentIds(cfg);
  return {
    defaultId: tryResolveDefaultAgentId(cfg) ?? agentIds[0] ?? null,
    agents: agentIds.map((id) => ({
      id,
      ...resolveColdStartPaths(cfg, id),
      bootstrapPending: null,
      sessionsCount: 0,
      lastUpdatedAt: null,
      lastActiveAgeMs: null,
    })),
    totalSessions: 0,
    bootstrapPendingCount: 0,
  };
}

/** Builds an empty summary for cold-start status paths that skip network and session work. */
export function buildColdStartStatusSummary() {
  return {
    runtimeVersion: null,
    heartbeat: {
      defaultAgentId: "main",
      agents: [],
    },
    channelSummary: [],
    queuedSystemEvents: [],
    degradedSecretOwners: [],
    sessions: {
      paths: [],
      count: 0,
      defaults: { model: null, contextTokens: null },
      recent: [],
      byAgent: [],
    },
  };
}

type StatusScanCoreBootstrapParams<TAgentStatus> = {
  coldStart: boolean;
  cfg: OpenClawConfig;
  configPath: string;
  env: NodeJS.ProcessEnv;
  hasConfiguredChannels: boolean;
  opts: StatusGatewayProbeBudget & { all?: boolean };
  fetchGitUpdate?: boolean;
  includeRegistryUpdate?: boolean;
  includeLocalStatusRpcFallback?: boolean;
  gatewaySnapshot?: GatewayProbeSnapshot;
  onGatewayProgress?: (phase: string) => void;
  getAgentLocalStatuses: (cfg: OpenClawConfig) => Promise<TAgentStatus>;
};

export async function createStatusScanCoreBootstrap<TAgentStatus>(
  params: StatusScanCoreBootstrapParams<TAgentStatus>,
) {
  const tailscaleMode = params.cfg.gateway?.tailscale?.mode ?? "off";
  // First-run users without channels should get instant status instead of waiting on network probes.
  const skipColdStartNetworkChecks =
    params.coldStart && !params.hasConfiguredChannels && params.opts.all !== true;
  const statusTimeoutMs = params.opts.timeoutMs ?? 10_000;
  const tailscaleTimeoutMs = Math.min(1200, statusTimeoutMs);
  const tailscaleDnsPromise =
    tailscaleMode === "off"
      ? Promise.resolve<string | null>(null)
      : import("../infra/tailscale.js")
          .then(({ getTailnetHostname }) =>
            getTailnetHostname((cmd, args, options) =>
              runExec(cmd, args, {
                ...(typeof options === "object" ? options : {}),
                timeoutMs: tailscaleTimeoutMs,
              }),
            ),
          )
          .catch(() => null);
  // Update checks can hit git/registry, so cold-start status uses a synthetic unknown result.
  const updatePromise = skipColdStartNetworkChecks
    ? Promise.resolve(buildColdStartUpdateResult())
    : import("./status.update.js").then(({ getUpdateCheckResult }) =>
        getUpdateCheckResult({
          timeoutMs: statusTimeoutMs,
          fetchGit: params.fetchGitUpdate ?? true,
          includeRegistry: params.includeRegistryUpdate ?? true,
          updateConfigChannel: params.cfg.update?.channel ?? null,
        }),
      );
  const agentStatusPromise = skipColdStartNetworkChecks
    ? Promise.resolve(buildColdStartAgentLocalStatuses(params.cfg) as TAgentStatus)
    : params.getAgentLocalStatuses(params.cfg);
  const gatewayProbePromise = params.gatewaySnapshot
    ? Promise.resolve(params.gatewaySnapshot)
    : measureCliCommandStartup(
        "status.gateway-probe",
        () =>
          resolveGatewayProbeSnapshot({
            cfg: params.cfg,
            configPath: params.configPath,
            env: params.env,
            opts: {
              ...params.opts,
              ...(skipColdStartNetworkChecks ? { skipProbe: true } : {}),
              localStatusRpcFallback: params.includeLocalStatusRpcFallback !== false,
              onProgress: params.onGatewayProgress,
            },
          }),
        { config: params.cfg, env: params.env },
      );

  return {
    tailscaleMode,
    tailscaleDnsPromise,
    updatePromise,
    agentStatusPromise,
    gatewayProbePromise,
    skipColdStartNetworkChecks,
    resolveTailscaleHttpsUrl: async () =>
      buildTailscaleHttpsUrl({
        tailscaleMode,
        tailscaleDns: await tailscaleDnsPromise,
        controlUiBasePath: params.cfg.gateway?.controlUi?.basePath,
      }),
  };
}
