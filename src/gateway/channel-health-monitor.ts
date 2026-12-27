import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { GatewayScheduler } from "../infra/gateway-scheduler.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { settlesWithin } from "../shared/settle-within.js";
import {
  DEFAULT_CHANNEL_CONNECT_GRACE_MS,
  DEFAULT_CHANNEL_STALE_EVENT_THRESHOLD_MS,
  evaluateChannelHealth,
  resolveChannelRestartReason,
} from "./channel-health-policy.js";
import type { ChannelManager } from "./server-channels.js";

const log = createSubsystemLogger("gateway/health-monitor");

const DEFAULT_CHECK_INTERVAL_MS = 5 * 60_000;
const DEFAULT_MONITOR_STARTUP_GRACE_MS = 60_000;
const DEFAULT_COOLDOWN_CYCLES = 2;
const getChannelHealthMonitorHandoffTimeoutMs = () =>
  resolveTimeoutMs("gateway.channel-health-monitor.handoff", 5_000);

export type ChannelHealthMonitor = {
  stop: () => void;
  shutdown: () => void;
  waitForIdle: () => Promise<void>;
};

export function startChannelHealthMonitor(params: {
  channelManager: Pick<
    ChannelManager,
    | "getRuntimeSnapshot"
    | "getAutostartSuppression"
    | "recoverAutostartSuppression"
    | "isAccountListed"
    | "isHealthMonitorEnabled"
    | "isManuallyStopped"
    | "isAmbientAutostartSuppressed"
    | "isAutoRestartScheduled"
    | "captureAccountRestart"
    | "resetRestartAttempts"
    | "startChannel"
  >;
  scheduler: GatewayScheduler;
}): ChannelHealthMonitor {
  const { channelManager } = params;
  const scheduler = params.scheduler.scope();
  const cooldownMs = DEFAULT_COOLDOWN_CYCLES * DEFAULT_CHECK_INTERVAL_MS;
  const lastRestartTimes = new Map<string, number>();
  const startedAt = scheduler.now();
  let stopped = false;
  let abandonInFlightRestart = false;
  let activeCheck: Promise<void> | null = null;
  const suppressedAccounts = new Set<string>();

  async function runCheckWork() {
    try {
      if (scheduler.now() - startedAt < DEFAULT_MONITOR_STARTUP_GRACE_MS) {
        return;
      }

      if (channelManager.getAutostartSuppression() !== null) {
        await channelManager.recoverAutostartSuppression(scheduler.signal);
      }
      const snapshot = channelManager.getRuntimeSnapshot();
      for (const [channelId, accounts] of Object.entries(snapshot.channelAccounts)) {
        if (!accounts) {
          continue;
        }
        for (const accountId of Object.keys(accounts)) {
          if (stopped) {
            return;
          }
          const current = channelManager.getRuntimeSnapshot({ channelId });
          const status = current.channelAccounts[channelId]?.[accountId];
          const now = scheduler.now();
          if (!status || current.reloadingChannels?.has(channelId)) {
            continue;
          }
          if (!channelManager.isAccountListed(channelId, accountId)) {
            continue;
          }
          if (!channelManager.isHealthMonitorEnabled(channelId, accountId)) {
            continue;
          }
          if (channelManager.isManuallyStopped(channelId, accountId)) {
            continue;
          }
          const key = `${channelId}:${accountId}`;
          if (
            channelManager.getAutostartSuppression() !== null ||
            channelManager.isAmbientAutostartSuppressed(channelId)
          ) {
            if (status.running !== true && !suppressedAccounts.has(key)) {
              log.info(
                `[${channelId}:${accountId}] health-monitor: channel autostart suppressed; treating as expected stopped`,
              );
              suppressedAccounts.add(key);
            }
            continue;
          }
          suppressedAccounts.delete(key);
          const health = evaluateChannelHealth(status, {
            channelId,
            now,
            staleEventThresholdMs: DEFAULT_CHANNEL_STALE_EVENT_THRESHOLD_MS,
            channelConnectGraceMs: DEFAULT_CHANNEL_CONNECT_GRACE_MS,
          });
          if (health.healthy) {
            continue;
          }
          if (health.reason === "terminal-disconnect" || health.reason === "blocked") {
            log.info(
              `[${channelId}:${accountId}] health-monitor: skipping restart, ${health.reason}`,
            );
            continue;
          }
          if (channelManager.isAutoRestartScheduled(channelId, accountId)) {
            continue;
          }

          if (now - (lastRestartTimes.get(key) ?? 0) <= cooldownMs) {
            continue;
          }

          const reason = resolveChannelRestartReason(status, health);

          log.info(`[${channelId}:${accountId}] health-monitor: restarting (reason: ${reason})`);

          lastRestartTimes.set(key, now);

          try {
            if (status.running) {
              const restart = channelManager.captureAccountRestart(
                channelId,
                accountId,
                "health-monitor",
                { resetRestartAttempts: true },
              );
              await restart?.(() => !abandonInFlightRestart);
              continue;
            }
            if (abandonInFlightRestart) {
              return;
            }
            if (!channelManager.isAccountListed(channelId, accountId)) {
              continue;
            }
            channelManager.resetRestartAttempts(channelId, accountId);
            await channelManager.startChannel(channelId, accountId, { reason: "health-monitor" });
          } catch (err) {
            log.error(`[${channelId}:${accountId}] health-monitor: restart failed: ${String(err)}`);
          }
        }
      }
    } catch (err) {
      if (!scheduler.signal.aborted) {
        log.error(`health-monitor: check failed: ${String(err)}`);
      }
    }
  }

  function runCheck(): Promise<void> {
    activeCheck = runCheckWork().finally(() => {
      activeCheck = null;
    });
    return activeCheck;
  }

  function retire(abandonRestart: boolean) {
    stopped = true;
    abandonInFlightRestart ||= abandonRestart;
    scheduler.beginClose();
  }

  const stop = () => retire(false);
  const shutdown = () => retire(true);
  const waitForIdle = async () => {
    const check = activeCheck;
    if (!check) {
      return;
    }
    if (!(await settlesWithin(check, getChannelHealthMonitorHandoffTimeoutMs()))) {
      shutdown();
      log.warn(
        `health-monitor handoff exceeded ${getChannelHealthMonitorHandoffTimeoutMs()}ms; abandoning delayed restart`,
      );
    }
  };

  scheduler.schedule({
    id: "channel-health-monitor",
    atMs: startedAt + DEFAULT_MONITOR_STARTUP_GRACE_MS,
    everyMs: DEFAULT_CHECK_INTERVAL_MS,
    run: runCheck,
  });
  log.info(
    `started (interval: ${Math.round(DEFAULT_CHECK_INTERVAL_MS / 1000)}s, startup-grace: ${Math.round(DEFAULT_MONITOR_STARTUP_GRACE_MS / 1000)}s, channel-connect-grace: ${Math.round(DEFAULT_CHANNEL_CONNECT_GRACE_MS / 1000)}s)`,
  );

  return { stop, shutdown, waitForIdle };
}
