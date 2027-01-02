import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import type { ChannelId, ChannelAccountSnapshot } from "../channels/plugins/types.public.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { startChannelHealthMonitor } from "./channel-health-monitor.js";
import {
  createMockChannelManager,
  createSnapshotManager,
  snapshotWith,
} from "./channel-health-monitor.test-support.js";
import type { ChannelManager } from "./server-channels.js";

const CHECK_INTERVAL_MS = 5 * 60_000;
const STARTUP_GRACE_MS = 60_000;
let clock: ReturnType<typeof createGatewaySchedulerClock>;
let scheduler: ReturnType<typeof createTestGatewayScheduler>;

function startDefaultMonitor(manager: ChannelManager) {
  return startChannelHealthMonitor({ scheduler, channelManager: manager });
}

function markRestartPending(account: Partial<ChannelAccountSnapshot>) {
  account.running = false;
  account.connected = false;
  account.restartPending = true;
  account.reconnectAttempts = 0;
  return new Map();
}

async function startAndRunCheck(manager: ChannelManager) {
  const monitor = startDefaultMonitor(manager);
  await clock.advanceBy(STARTUP_GRACE_MS + 1);
  return monitor;
}

function managedStoppedAccount(lastError: string): Partial<ChannelAccountSnapshot> {
  return {
    running: false,
    enabled: true,
    configured: true,
    lastError,
  };
}

function runningConnectedSlackAccount(
  overrides: Partial<ChannelAccountSnapshot>,
): Partial<ChannelAccountSnapshot> {
  return {
    running: true,
    connected: true,
    enabled: true,
    configured: true,
    ...overrides,
  };
}

function disconnectedAccount(
  lastStartAt: number,
  overrides: Partial<ChannelAccountSnapshot> = {},
): Partial<ChannelAccountSnapshot> {
  return {
    running: true,
    connected: false,
    enabled: true,
    configured: true,
    lastStartAt,
    ...overrides,
  };
}

function createAccountManager(
  channelId: ChannelId,
  account: Partial<ChannelAccountSnapshot>,
  overrides?: Partial<ChannelManager>,
): ChannelManager {
  return createSnapshotManager({ [channelId]: { default: account } }, overrides);
}

function createBusyDisconnectedManager(lastRunActivityAt: number): ChannelManager {
  const now = Date.now();
  return createSnapshotManager({
    discord: {
      default: {
        ...disconnectedAccount(now - 300_000),
        activeRuns: 1,
        busy: true,
        lastRunActivityAt,
      },
    },
  });
}

function expectRecovery(manager: ChannelManager, channel: ChannelId) {
  expect(manager.captureAccountRestart).toHaveBeenCalledExactlyOnceWith(
    channel,
    "default",
    "health-monitor",
    { resetRestartAttempts: true },
  );
  expect(vi.mocked(manager.captureAccountRestart).mock.results[0]?.value).toHaveBeenCalledOnce();
  expect(manager.startChannel).not.toHaveBeenCalled();
}

async function expectRestartedChannel(manager: ChannelManager, channel: ChannelId) {
  const monitor = await startAndRunCheck(manager);
  expectRecovery(manager, channel);
  monitor.stop();
}

async function expectNoRestart(manager: ChannelManager) {
  const monitor = await startAndRunCheck(manager);
  await advanceHealthCheck();
  await advanceHealthCheck();
  expect(manager.captureAccountRestart).not.toHaveBeenCalled();
  expect(manager.startChannel).not.toHaveBeenCalled();
  expect(manager.resetRestartAttempts).not.toHaveBeenCalled();
  monitor.stop();
}

async function advanceHealthCheck() {
  await clock.advanceBy(CHECK_INTERVAL_MS);
}

describe("channel-health-monitor", () => {
  beforeEach(() => {
    clock = createGatewaySchedulerClock(Date.now());
    scheduler = createTestGatewayScheduler(clock.clock);
    vi.spyOn(Date, "now").mockImplementation(clock.clock.now);
  });
  afterEach(async () => {
    await scheduler.stop();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("keeps running after a runtime snapshot failure", async () => {
    const manager = createMockChannelManager({
      getRuntimeSnapshot: vi
        .fn()
        .mockImplementationOnce(() => {
          throw new Error("snapshot failed");
        })
        .mockReturnValue({ channels: {}, channelAccounts: {} }),
    });
    const monitor = startDefaultMonitor(manager);

    await clock.advanceBy(STARTUP_GRACE_MS + 1);
    expect(manager.getRuntimeSnapshot).toHaveBeenCalledTimes(1);

    await clock.advanceBy(CHECK_INTERVAL_MS + 1);

    expect(manager.getRuntimeSnapshot).toHaveBeenCalledTimes(2);
    expect(manager.startChannel).not.toHaveBeenCalled();
    monitor.stop();
  });

  it("preserves the restart budget during plugin reload and recovers when its pause clears", async () => {
    const snapshot = snapshotWith({
      discord: { default: managedStoppedAccount("Plugin replacement pending") },
    });
    const reloadingChannels = new Map<ChannelId, string | undefined>([["discord", "default"]]);
    snapshot.reloadingChannels = reloadingChannels;
    const manager = createMockChannelManager({ getRuntimeSnapshot: vi.fn(() => snapshot) });
    const monitor = startDefaultMonitor(manager);
    try {
      await clock.advanceBy(STARTUP_GRACE_MS + 2 * CHECK_INTERVAL_MS + 1);
      expect(manager.startChannel).not.toHaveBeenCalled();
      expect(manager.resetRestartAttempts).not.toHaveBeenCalled();

      reloadingChannels.clear();
      await clock.advanceBy(CHECK_INTERVAL_MS);
      expect(manager.startChannel).toHaveBeenCalledExactlyOnceWith("discord", "default", {
        reason: "health-monitor",
      });
      expect(manager.resetRestartAttempts).toHaveBeenCalledExactlyOnceWith("discord", "default");
      expect(manager.captureAccountRestart).not.toHaveBeenCalled();
    } finally {
      monitor.stop();
    }
  });

  it("leaves a recent transport retry to its owner and takes over after reconnect grace", async () => {
    const account = runningConnectedSlackAccount({ lastStartAt: Date.now() - 300_000 });
    const manager = createAccountManager("slack", account);
    const monitor = startDefaultMonitor(manager);
    try {
      await clock.advanceBy(33_000);
      Object.assign(account, {
        connected: false,
        lifecycle: "recovering",
        lastDisconnect: { at: Date.now(), error: "transport stopped" },
      });
      await clock.advanceBy(27_000);
      expect(manager.getRuntimeSnapshot).toHaveBeenCalledTimes(2);
      expect(manager.captureAccountRestart).not.toHaveBeenCalled();
      expect(manager.startChannel).not.toHaveBeenCalled();
      expect(manager.resetRestartAttempts).not.toHaveBeenCalled();

      await advanceHealthCheck();
      expectRecovery(manager, "slack");
    } finally {
      monitor.stop();
    }
  });

  it("does not restart Telegram's first retry after startup grace", async () => {
    const start = Date.now() - 70_000;
    const account = disconnectedAccount(start, { mode: "polling", lastConnectedAt: null });
    const manager = createAccountManager("telegram", account);
    const monitor = startDefaultMonitor(manager);
    try {
      await clock.advanceBy(40_000);
      account.lifecycle = "recovering";
      account.lastDisconnect = { at: Date.now(), error: "connection reset" };
      await clock.advanceBy(12_000);
      account.activeTransportRequest = { startedAt: Date.now(), deadlineAt: start + 240_000 };
      await clock.advanceBy(8_000);
      expect(manager.isHealthMonitorEnabled).toHaveBeenCalledWith("telegram", "default");
      expect(manager.captureAccountRestart).not.toHaveBeenCalled();
      await advanceHealthCheck();
      expectRecovery(manager, "telegram");
    } finally {
      monitor.stop();
    }
  });

  it("treats crash-loop suppressed accounts as expected stopped", async () => {
    let suppressed = true;
    let allowRecovery = false;
    const suppression = { reason: "crash-loop-breaker" as const, message: "safe mode" };
    const recoverAutostartSuppression = vi.fn(async () => {
      suppressed = !allowRecovery;
      return allowRecovery ? undefined : Date.now() + 300_000;
    });
    const manager = createAccountManager("discord", managedStoppedAccount("safe mode"), {
      getAutostartSuppression: vi.fn(() => (suppressed ? suppression : null)),
      recoverAutostartSuppression,
    });
    const monitor = await startAndRunCheck(manager);

    expect(manager.resetRestartAttempts).not.toHaveBeenCalled();
    expect(manager.startChannel).not.toHaveBeenCalled();

    allowRecovery = true;
    await advanceHealthCheck();

    expect(recoverAutostartSuppression).toHaveBeenCalled();
    expect(manager.resetRestartAttempts).toHaveBeenCalledWith("discord", "default");
    expect(manager.startChannel).toHaveBeenCalledWith("discord", "default", {
      reason: "health-monitor",
    });
    monitor.stop();
  });

  it("does not restart an ambient-suppressed dev channel", async () => {
    const manager = createAccountManager(
      "discord",
      managedStoppedAccount("ambient credentials suppressed"),
      {
        isAmbientAutostartSuppressed: vi.fn((channelId) => channelId === "discord"),
      },
    );

    await expectNoRestart(manager);
  });

  it("does not restart an unlinked channel with terminalDisconnect set across checks", async () => {
    const manager = createAccountManager("whatsapp", {
      running: false,
      enabled: true,
      configured: true,
      linked: false,
      terminalDisconnect: true,
    });
    await expectNoRestart(manager);
  });

  it("does not restart a channel with blocked lifecycle", async () => {
    const manager = createAccountManager("slack", {
      running: true,
      connected: true,
      enabled: true,
      configured: true,
      lifecycle: "blocked",
      linked: false,
      ingressUnavailable: true,
      lastError: "Slack identity unavailable",
    });
    await expectNoRestart(manager);
  });

  it("restarts a running channel with a live socket but dead ingress", async () => {
    const manager = createAccountManager("slack", {
      running: true,
      connected: true,
      enabled: true,
      configured: true,
      ingressUnavailable: true,
    });
    await expectRestartedChannel(manager, "slack");
  });

  it("skips manually stopped channels", async () => {
    const manager = createAccountManager(
      "discord",
      { running: false, enabled: true, configured: true },
      { isManuallyStopped: vi.fn(() => true) },
    );
    await expectNoRestart(manager);
  });

  it("still restarts enabled accounts when another account on the same channel is disabled", async () => {
    const now = Date.now();
    const manager = createSnapshotManager(
      {
        discord: {
          default: disconnectedAccount(now - 300_000),
          quiet: disconnectedAccount(now - 300_000),
        },
      },
      {
        isHealthMonitorEnabled: vi.fn((channelId: ChannelId, accountId: string) => {
          return !(channelId === "discord" && accountId === "quiet");
        }),
      },
    );
    const monitor = await startAndRunCheck(manager);
    expectRecovery(manager, "discord");
    monitor.stop();
  });

  it("restarts busy channels when run activity is stale", async () => {
    const now = Date.now();
    const manager = createBusyDisconnectedManager(now - 26 * 60_000);
    await expectRestartedChannel(manager, "discord");
  });

  it("throttles pending restarts even when supervisor attempts change", async () => {
    const account = disconnectedAccount(Date.now() - 300_000);
    const manager = createAccountManager("discord", account, {
      startChannel: vi.fn(async () => markRestartPending(account)),
    });
    const monitor = await startAndRunCheck(manager);
    expectRecovery(manager, "discord");
    markRestartPending(account);
    for (let check = 1; check <= 12; check++) {
      account.reconnectAttempts = check === 2 ? 2 : 0;
      await advanceHealthCheck();
      expect(manager.startChannel).toHaveBeenCalledTimes(Math.floor(check / 3));
    }
    monitor.stop();
  });

  it("defers to the channel supervisor while its own auto-restart is scheduled", async () => {
    let autoRestartScheduled = true;
    const manager = createAccountManager(
      "whatsapp",
      {
        ...managedStoppedAccount("Another process owns this WhatsApp connection."),
        linked: true,
        restartPending: true,
        reconnectAttempts: 5,
      },
      { isAutoRestartScheduled: vi.fn(() => autoRestartScheduled) },
    );

    const monitor = await startAndRunCheck(manager);
    expect(manager.startChannel).not.toHaveBeenCalled();
    expect(manager.resetRestartAttempts).not.toHaveBeenCalled();

    await advanceHealthCheck();
    expect(manager.startChannel).not.toHaveBeenCalled();

    autoRestartScheduled = false;
    await advanceHealthCheck();
    expect(manager.startChannel).toHaveBeenCalledWith("whatsapp", "default", {
      reason: "health-monitor",
    });
    monitor.stop();
  });

  it("counts failed restart attempts toward the production cooldown", async () => {
    const manager = createAccountManager("discord", managedStoppedAccount("keeps crashing"), {
      startChannel: vi.fn(async () => {
        throw new Error("startup failed");
      }),
    });
    const monitor = await startAndRunCheck(manager);
    expect(manager.startChannel).toHaveBeenCalledTimes(1);
    await advanceHealthCheck();
    await advanceHealthCheck();
    expect(manager.startChannel).toHaveBeenCalledTimes(1);
    await advanceHealthCheck();
    expect(manager.startChannel).toHaveBeenCalledTimes(2);
    monitor.stop();
  });

  it("retries after the production cooldown when scheduler wakes arrive slightly late", async () => {
    const manager = createAccountManager("slack", managedStoppedAccount("stopped"));
    const monitor = await startAndRunCheck(manager);
    expect(manager.startChannel).toHaveBeenCalledTimes(1);
    for (let starts = 2; starts <= 6; starts += 1) {
      await clock.advanceBy(CHECK_INTERVAL_MS + 1);
      expect(manager.startChannel).toHaveBeenCalledTimes(starts - 1);
      await clock.advanceBy(CHECK_INTERVAL_MS + 1);
      expect(manager.startChannel).toHaveBeenCalledTimes(starts);
    }
    monitor.stop();
  });

  it("runs checks single-flight when restart work is still in progress", async () => {
    const { promise: startGate, resolve: releaseStart } = createDeferred();
    const manager = createAccountManager("telegram", managedStoppedAccount("stopped"), {
      startChannel: vi.fn(async () => {
        await startGate;
        return new Map();
      }),
    });
    const monitor = startDefaultMonitor(manager);
    const check = clock.advanceBy(STARTUP_GRACE_MS + 1);
    try {
      expect(manager.startChannel).toHaveBeenCalledTimes(1);
      await clock.advanceBy(2 * CHECK_INTERVAL_MS);
      expect(manager.startChannel).toHaveBeenCalledTimes(1);
    } finally {
      releaseStart();
      monitor.stop();
      await check;
    }
  });

  it.each(["shutdown", "rejected restart", "replacement", "replacement then shutdown", "timeout"])(
    "coordinates in-flight recovery on %s",
    async (handoff) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const gate = createDeferred();
      const restart = vi.fn(async (shouldContinue: () => boolean) => {
        await gate.promise;
        return shouldContinue();
      });
      const stale = disconnectedAccount(Date.now() - 300_000);
      const manager = createSnapshotManager(
        { slack: { first: stale, second: stale } },
        { captureAccountRestart: () => restart },
      );
      const monitor = startDefaultMonitor(manager);
      const check = clock.advanceBy(STARTUP_GRACE_MS + 1);
      try {
        expect(restart).toHaveBeenCalledOnce();
        if (handoff === "shutdown" || handoff === "rejected restart") {
          monitor.shutdown();
        } else {
          monitor.stop();
        }
        const idle = monitor.waitForIdle();
        if (handoff === "replacement then shutdown") {
          monitor.shutdown();
        } else if (handoff === "timeout") {
          await vi.advanceTimersByTimeAsync(5_001);
          await idle;
        }
        if (handoff === "rejected restart") {
          gate.reject(new Error("stop failed"));
        } else {
          gate.resolve();
          await expect(restart.mock.results[0]?.value).resolves.toBe(handoff === "replacement");
        }
        await idle;
        await check;
        expect(restart).toHaveBeenCalledOnce();
      } finally {
        gate.resolve();
        monitor.shutdown();
        await check;
      }
    },
  );

  describe("stale socket detection", () => {
    const STALE_THRESHOLD = 30 * 60_000;

    it.each(["connected", "recovering"])(
      "defers only the active %s account's restart until its request expires",
      async (state) => {
        const minute = 60_000;
        const timeout = (state === "recovering" ? 10 : 45) * minute;
        const startedAt = Date.now() + 5 * minute - timeout;
        const active =
          state === "recovering"
            ? disconnectedAccount(startedAt - 10 * minute, {
                mode: "polling",
                lifecycle: "recovering",
                lastConnectedAt: startedAt - minute,
                lastDisconnect: { at: startedAt - 30_000 },
              })
            : {
                running: true,
                connected: true,
                lastStartAt: startedAt - minute,
                lastTransportActivityAt: startedAt,
              };
        const manager = createSnapshotManager({
          telegram: {
            waiting: {
              ...active,
              activeTransportRequest: { startedAt, deadlineAt: startedAt + timeout },
            },
            stale: active,
          },
        });
        const monitor = await startAndRunCheck(manager);
        try {
          expect(
            vi.mocked(manager.captureAccountRestart).mock.calls.map(([, account]) => account),
          ).toEqual(["stale"]);
          await advanceHealthCheck();
          expect(
            vi.mocked(manager.captureAccountRestart).mock.calls.map(([, account]) => account),
          ).toEqual(["stale", "waiting"]);
        } finally {
          monitor.stop();
        }
      },
    );

    it("skips channels with recent transport activity", async () => {
      const now = Date.now();
      const manager = createAccountManager(
        "slack",
        runningConnectedSlackAccount({
          lastStartAt: now - STALE_THRESHOLD - 60_000,
          lastTransportActivityAt: now - 5_000,
        }),
      );
      await expectNoRestart(manager);
    });

    it("restarts channels past the production stale transport threshold", async () => {
      const now = Date.now();
      const manager = createAccountManager(
        "slack",
        runningConnectedSlackAccount({
          lastStartAt: now - STALE_THRESHOLD - 60_000,
          lastTransportActivityAt: now - STALE_THRESHOLD - 30_000,
        }),
      );
      await expectRestartedChannel(manager, "slack");
    });
  });
});
