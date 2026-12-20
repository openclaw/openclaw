import { enableSessionSuspensionWritesForGatewayStart } from "../agents/session-suspension.js";
import { resolveAgentMaxConcurrent, resolveSubagentMaxConcurrent } from "../config/agent-limits.js";
import {
  DEFAULT_CRON_MAX_CONCURRENT_RUNS,
  MAX_CRON_CONCURRENT_RUNS,
} from "../config/cron-limits.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  getCommandLaneSnapshot,
  publishLaneConfiguration,
  setCommandLaneConcurrency,
} from "../process/command-queue.js";
import { CommandLane, INTERNAL_EVENT_LANE } from "../process/lanes.js";

type GatewayLaneConcurrency = {
  cron: number;
  hookDispatch: number;
  main: number;
  subagent: number;
};

const HOOK_DISPATCH_LANE_RESERVATION = 1;

const CRON_HOOK_LANE_GROUP = "cron-hooks";

export function resolveGatewayLaneConcurrency(cfg: OpenClawConfig): GatewayLaneConcurrency {
  return {
    cron: MAX_CRON_CONCURRENT_RUNS,
    hookDispatch: cfg.hooks?.enabled === true ? DEFAULT_CRON_MAX_CONCURRENT_RUNS : 0,
    main: resolveAgentMaxConcurrent(cfg),
    subagent: resolveSubagentMaxConcurrent(cfg),
  };
}

export function applyGatewayLaneConcurrency(
  concurrency: GatewayLaneConcurrency,
  opts: { gatewayStart?: boolean } = {},
): void {
  if (opts.gatewayStart) {
    enableSessionSuspensionWritesForGatewayStart();
  }
  setCommandLaneConcurrency(CommandLane.Cron, concurrency.cron);
  const hooksEnabled = concurrency.hookDispatch > 0;
  const hookSnapshot = getCommandLaneSnapshot(CommandLane.HookDispatch);
  const retainInFlightHookBudget = !hooksEnabled && hookSnapshot.activeCount > 0;
  publishLaneConfiguration({
    lanes: {
      [CommandLane.CronNested]: concurrency.cron,
      [INTERNAL_EVENT_LANE.lane]: INTERNAL_EVENT_LANE.maxConcurrent,
      [CommandLane.HookDispatch]: concurrency.hookDispatch,
    },
    groups:
      hooksEnabled || retainInFlightHookBudget
        ? {
            [CRON_HOOK_LANE_GROUP]: {
              budget: concurrency.cron,
              members: [CommandLane.CronNested, CommandLane.HookDispatch],
              reservations: hooksEnabled
                ? { [CommandLane.HookDispatch]: HOOK_DISPATCH_LANE_RESERVATION }
                : undefined,
            },
          }
        : undefined,
    clearGroups: hooksEnabled || retainInFlightHookBudget ? undefined : [CRON_HOOK_LANE_GROUP],
  });
  setCommandLaneConcurrency(CommandLane.Main, concurrency.main);
  setCommandLaneConcurrency(CommandLane.RestartRecovery, concurrency.main);
  if (opts.gatewayStart) {
    setCommandLaneConcurrency(CommandLane.Nested, 1);
  }
  setCommandLaneConcurrency(CommandLane.Subagent, concurrency.subagent);
  setCommandLaneConcurrency(CommandLane.ActiveMemory, concurrency.subagent);
}
