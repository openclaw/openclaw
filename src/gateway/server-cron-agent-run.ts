import type { CliDeps } from "../cli/deps.types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { CronServiceDeps } from "../cron/service/state.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { executeScheduledPluginCommandDispatch } from "../plugins/plugin-command-runtime.js";
import { listPluginCommandScheduleHosts } from "../plugins/plugin-command-schedule-hosts.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import { runPluginCommandScheduledTurn } from "./plugin-command-scheduled-run.js";
import { startCronRunReview } from "./server-cron-review.js";
import type { GatewayContextResolver } from "./server-methods/types.js";

type GatewayCronAgentParams = {
  deps: CliDeps;
  storePath: string;
  resolveCronAgent: (requested?: string | null) => { agentId: string; cfg: OpenClawConfig };
  resolveGatewayContext?: GatewayContextResolver;
  resolvePluginRegistry?: () => PluginRegistry | undefined;
};

export function createGatewayCronAgentDeps(
  params: GatewayCronAgentParams,
): Pick<CronServiceDeps, "runIsolatedAgentJob" | "resolvePluginCommandScheduleHosts"> {
  return {
    runIsolatedAgentJob: createGatewayCronAgentJobRunner(params),
    resolvePluginCommandScheduleHosts: () =>
      listPluginCommandScheduleHosts(params.resolvePluginRegistry?.()),
  };
}

function createGatewayCronAgentJobRunner(
  params: GatewayCronAgentParams,
): CronServiceDeps["runIsolatedAgentJob"] {
  return async (request) => {
    const { job } = request;
    const { agentId, cfg } = params.resolveCronAgent(job.agentId);
    const pluginCommandResult = await runPluginCommandScheduledTurn({
      request,
      cfg,
      agentId,
      resolveGatewayContext: params.resolveGatewayContext,
      resolvePluginRegistry: params.resolvePluginRegistry,
      executeScheduledDispatch: executeScheduledPluginCommandDispatch,
    });
    if (pluginCommandResult) {
      return pluginCommandResult;
    }
    const startupMethodsReady = params.resolveGatewayContext?.()?.startupMethodsReady;
    if (startupMethodsReady) {
      await racePromiseWithAbortSignal(startupMethodsReady, request.abortSignal);
    }
    const { runCronIsolatedAgentTurn } = await import("../cron/isolated-agent.js");
    return await runCronIsolatedAgentTurn({
      ...request,
      cfg,
      deps: params.deps,
      cronStorePath: params.storePath,
      agentId,
      sessionKey: `cron:${job.id}`,
      trigger: "cron",
      lane: "cron",
      onRunCompleted: (run) => startCronRunReview(run, params.resolveGatewayContext),
    });
  };
}
