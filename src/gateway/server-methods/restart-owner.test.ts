import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { beforeAll, beforeEach, afterEach, expect, it, onTestFinished, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { GatewayRunSignalRequest } from "../../cli/gateway-cli/run-loop-request.js";
import { createGatewayRunSignals } from "../../cli/gateway-cli/run-loop-signals.js";
import { createConfigIO } from "../../config/io.factory.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { clearCronJobActive, markCronJobActive } from "../../cron/active-jobs.js";
import { captureDeliveryQueueStateContext } from "../../infra/delivery-queue-state-context.js";
import { createGatewayActiveWorkSnapshot } from "../../infra/gateway-active-work.js";
import { acquireGatewayLock, readActiveGatewayLockIdentity } from "../../infra/gateway-lock.js";
import {
  prepareGatewaySuspend,
  resumeGatewaySuspend,
  resetGatewaySuspendCoordinatorForLifecycleRestart,
} from "../../infra/gateway-suspend-coordinator.js";
import { inspectors } from "../../infra/gateway-suspend-coordinator.test-support.js";
import * as sentinel from "../../infra/restart-sentinel.js";
import { readRestartSentinel, writeRestartSentinel } from "../../infra/restart-sentinel.js";
import {
  requestGatewayRestartWithSignalAdmission,
  resetGatewayRestartStateForInProcessRestart,
  setPreRestartDeferralCheck,
} from "../../infra/restart.js";
import { holdForeignWriter } from "../../infra/sqlite-worker-shared-state-admission.test-support.js";
import {
  getActiveGatewayRootWorkCount,
  isGatewayWorkAdmissionClosed,
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
  waitForGatewayRestartFenceSettlement,
} from "../../process/gateway-work-admission.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { settlesWithin } from "../../shared/settle-within.js";
import { createMockChannelManager } from "../channel-health-monitor.test-support.js";
import { createConfigReloadTestClock } from "../config-reload.test-support.js";
import { installWatcherMock } from "../config-reload.watcher.test-support.js";
import { createManagedReloadTestParams } from "../server-reload-handlers.config.test-support.js";
import { readRestartSentinelStartupSnapshot } from "../server-restart-sentinel-snapshot.js";
import { createMockRuntimeSecretsActivator } from "../server-startup-config.test-support.js";
import { restartHandlers } from "./restart.js";
import { invokeRestartRequestThroughGateway } from "./restart.test-support.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

let config: OpenClawConfig;
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const emitted = vi.fn();
async function restart(params: Record<string, unknown>, guard?: () => void) {
  let result: unknown;
  await restartHandlers["gateway.restart.request"]!({
    params,
    context: { getRuntimeConfig: () => config },
    sessionMutationCommitGuard: guard,
    respond: (ok, value, error) => {
      if (!ok) {
        throw new Error(error?.message);
      }
      result = value;
    },
  } as GatewayRequestHandlerOptions);
  return result;
}

beforeAll(async () => {
  // A running Gateway already has shared state before owner authorization reads it.
  await writeRestartSentinel({ kind: "restart", status: "ok", ts: 1 });
});

beforeEach(() => {
  config = { commands: { ownerAllowFrom: ["owner"] } };
  vi.useFakeTimers();
  resetGatewayRestartStateForInProcessRestart();
  resetGatewayWorkAdmission();
  emitted.mockClear();
  process.on("SIGUSR2", emitted);
});
afterEach(() => {
  process.off("SIGUSR2", emitted);
  resetGatewayRestartStateForInProcessRestart();
  resetGatewayWorkAdmission();
  setPreRestartDeferralCheck(() => 0);
  vi.useRealTimers();
});

it.each([
  ["non-owner", "other", "current owner principal"],
  ["disabled", "owner", "commands.restart=false"],
  ["requester-revoked", "owner", "requester revoked"],
])("refuses %s without restarting", async (change, senderId, error) => {
  if (change === "disabled") {
    config.commands!.restart = false;
  }
  await expect(
    restart(
      { requester: { channel: "slack", senderId } },
      change === "requester-revoked"
        ? () => {
            throw new Error("requester revoked");
          }
        : undefined,
    ),
  ).rejects.toThrow(error);
  await vi.advanceTimersByTimeAsync(0);
  expect(emitted).not.toHaveBeenCalled();
});

it.each(["owner", "restart-policy"])(
  "cancels deferred restart when %s authority changes",
  async (change) => {
    let activeWork = 1;
    setPreRestartDeferralCheck(() => activeWork);
    expect(await restart({ requester: { channel: "slack", senderId: "owner" } })).toMatchObject({
      ok: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    config = {
      commands: {
        ownerAllowFrom: change === "owner" ? [] : ["owner"],
        restart: change !== "restart-policy",
      },
    };
    activeWork = 0;
    await vi.advanceTimersByTimeAsync(500);
    expect(emitted).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  },
);

async function setupRestartSignals(
  beforeRestart: () => Promise<void>,
  {
    ignore = false,
    canReplaceProcess = false,
  }: { ignore?: boolean; canReplaceProcess?: boolean } = {},
) {
  const lifecycle = await import("../../cli/gateway-cli/lifecycle.runtime.js");
  let accepted: GatewayRunSignalRequest | null = null;
  const request = vi.fn(() => {
    if (!ignore) {
      accepted = { action: "restart", signal: "SIGUSR2", acceptedAtMs: 0 };
      markGatewayRestartDraining("restart");
    }
  });
  const signals = createGatewayRunSignals({
    lifecycle,
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    timeoutMs: 325_000,
    getIteration: () => beforeRestart,
    isTerminal: () => false,
    isForcedExitStarted: () => false,
    isForegroundUpdateClosed: () => false,
    getRequest: () => accepted,
    isRuntimeResetPending: () => false,
    isShuttingDown: () => accepted !== null,
    getExternalRestartOwner: () => undefined,
    getTerminalHostedStop: () => undefined,
    updateSuccessor: { stop: vi.fn(), stopRequested: false },
    canReplaceProcess,
    beforeRestart,
    request,
  });
  return { signals, request };
}

async function triggerWatcherRestart(disk: ReturnType<typeof createConfigIO>) {
  const { startManagedGatewayConfigReloader } = await import("../server-reload-managed.js");
  const watcher = installWatcherMock();
  onTestFinished(() => watcher.restore());
  const { clock, scheduler } = createConfigReloadTestClock();
  const writePort = (port: number) =>
    fs.writeFileSync(disk.configPath, JSON.stringify({ gateway: { mode: "local", port } }));
  const readSnapshot = () => disk.readConfigFileSnapshot({ isolateEnv: true });
  writePort(18789);
  const initial = await readSnapshot();
  const reloader = startManagedGatewayConfigReloader(
    createManagedReloadTestParams({
      scheduler,
      watchPath: disk.configPath,
      readSnapshot,
      initialConfig: initial.config,
      initialCompareConfig: initial.sourceConfig,
      initialAuthoredConfig: initial.parsed,
      initialSnapshotRawHash: initial.hash ?? null,
      subscribeToWrites: () => () => {},
      activateRuntimeSecrets: createMockRuntimeSecretsActivator(),
      channelManager: { ...createMockChannelManager(), pruneInactiveChannelAccountState: vi.fn() },
      requestRecoveryRestart: requestGatewayRestartWithSignalAdmission,
    }),
  );
  onTestFinished(() => reloader.stop());
  await reloader.ready;
  writePort(18790);
  watcher.emit("change");
  await clock.advanceBy(500);
  await vi.waitFor(() => expect(emitted).toHaveBeenCalledOnce(), { timeout: 5_000 });
}

it.each(["drained", "timeout", "skip", "watcher"] as const)(
  "honors safe restart for cron admitted during config validation (%s)",
  async (mode) => {
    const entered = createDeferredCore();
    const validation = createDeferredCore();
    const disk =
      mode === "watcher"
        ? createConfigIO({
            configPath: path.join(tempDirs.make("openclaw-reload-"), "openclaw.json"),
            pluginValidation: "core-only",
            observe: false,
          })
        : undefined;
    const checkedPorts: Array<number | undefined> = [];
    const { signals, request } = await setupRestartSignals(async () => {
      if (disk) {
        const snapshot = await disk.readConfigFileSnapshot({ isolateEnv: true });
        checkedPorts.push(snapshot.config.gateway?.port);
      }
      entered.resolve();
      await validation.promise;
    });
    const job = "restart-overlap";
    setPreRestartDeferralCheck(() => createGatewayActiveWorkSnapshot().counts.totalActive);
    try {
      if (mode === "timeout") {
        markCronJobActive(job);
      }
      if (disk) {
        await triggerWatcherRestart(disk);
      } else {
        await restart({ skipDeferral: mode === "skip" });
      }
      await vi.advanceTimersByTimeAsync(0);
      if (mode === "timeout") {
        await vi.advanceTimersByTimeAsync(299_000);
        expect(emitted).not.toHaveBeenCalled();
        clearCronJobActive(job);
        await vi.advanceTimersByTimeAsync(500);
      }
      await entered.promise;
      expect(isGatewayWorkAdmissionClosed()).toBe(false);
      markCronJobActive(job);
      expect(createGatewayActiveWorkSnapshot().counts.cronRuns).toBe(1);
      validation.resolve();
      await vi.advanceTimersByTimeAsync(499);
      if (mode !== "skip") {
        expect(request).not.toHaveBeenCalled();
        expect(isGatewayWorkAdmissionClosed()).toBe(false);
        if (mode === "drained" || mode === "watcher") {
          clearCronJobActive(job);
        }
        await vi.advanceTimersByTimeAsync(1);
      }
      if (disk) {
        await signals.drain();
        expect(checkedPorts).toEqual([18790, 18790]);
        expect(request.mock.calls[0]).toContain("config reload: gateway.port");
      }
      expect(request).toHaveBeenCalledOnce();
      expect(emitted).toHaveBeenCalledOnce();
      if (mode === "timeout") {
        expect(request.mock.calls[0]).toContainEqual(expect.objectContaining({ force: true }));
      }
    } finally {
      clearCronJobActive(job);
      validation.resolve();
      markGatewayRestartDraining("stop (SIGTERM)");
      await signals.drain();
      signals.close();
    }
  },
);

it.each([
  ["immediate", "valid", "valid"],
  ["immediate", "valid", "invalid"],
  ["immediate", "valid", "stalled"],
  ["crossing", "valid", "valid"],
  ["crossing", "valid", "invalid"],
  ["crossing", "invalid", "valid"],
  ["crossing", "invalid", "invalid"],
] as const)(
  "checks disk at the %s safe restart deadline (%s to %s)",
  async (mode, initial, outcome) => {
    // The scheduler uses global performance; the signal owner uses node:perf_hooks.
    using _ = vi.spyOn(performance, "now").mockImplementation(() => Date.now());
    const disk = createConfigIO({
      configPath: path.join(tempDirs.make("openclaw-deferral-"), "openclaw.json"),
      pluginValidation: "core-only",
      observe: false,
    });
    const writeMode = (value: "valid" | "invalid") =>
      fs.writeFileSync(
        disk.configPath,
        JSON.stringify({ gateway: { mode: value === "valid" ? "local" : "invalid" } }),
      );
    writeMode(initial);
    const entered = createDeferredCore();
    const release = createDeferredCore();
    const stalled = createDeferredCore();
    const reads: boolean[] = [];
    const { signals, request } = await setupRestartSignals(async () => {
      const snapshot = await disk.readConfigFileSnapshot({ isolateEnv: true });
      reads.push(snapshot.valid);
      if (reads.length === 1) {
        entered.resolve();
        await release.promise;
      } else if (outcome === "stalled") {
        await stalled.promise;
      }
      if (!snapshot.valid) {
        throw new Error("invalid config on disk");
      }
    });
    const job = "safe-force-deadline";
    setPreRestartDeferralCheck(() => createGatewayActiveWorkSnapshot().counts.totalActive);
    try {
      if (mode === "crossing") {
        markCronJobActive(job);
      }
      await restart({});
      await vi.advanceTimersByTimeAsync(0);
      if (mode === "crossing") {
        await vi.advanceTimersByTimeAsync(299_000);
        expect(emitted).not.toHaveBeenCalled();
        clearCronJobActive(job);
        await vi.advanceTimersByTimeAsync(500);
      }
      await entered.promise;
      const decision = signals.pending;
      if (mode === "crossing") {
        // Capture an idle snapshot just before the scheduler switches to force.
        await vi.advanceTimersByTimeAsync(499);
      } else {
        markCronJobActive(job);
        await vi.advanceTimersByTimeAsync(1_000);
        release.resolve();
        await vi.advanceTimersByTimeAsync(298_999);
      }
      expect(request).not.toHaveBeenCalled();
      expect(reads).toEqual([initial === "valid"]);
      if (outcome !== "stalled" && outcome !== initial) {
        writeMode(outcome);
      }
      if (mode === "crossing") {
        await vi.advanceTimersByTimeAsync(2);
        release.resolve();
      } else {
        await vi.advanceTimersByTimeAsync(1);
      }
      if (outcome === "stalled") {
        await vi.advanceTimersByTimeAsync(298_999);
        expect(signals.pending).toBe(decision);
        await vi.advanceTimersByTimeAsync(1);
        expect(signals.pending).not.toBe(decision);
        stalled.resolve();
      }
      await signals.drain();
      expect(emitted).toHaveBeenCalledOnce();
      expect(request).toHaveBeenCalledTimes(outcome === "valid" ? 1 : 0);
      expect(reads).toEqual([initial === "valid", outcome !== "invalid"]);
      if (outcome === "valid") {
        expect(request.mock.calls[0]).toContainEqual(expect.objectContaining({ force: true }));
      }
    } finally {
      clearCronJobActive(job);
      release.resolve();
      stalled.resolve();
      markGatewayRestartDraining("stop (SIGTERM)");
      await signals.drain();
      signals.close();
    }
  },
);

const skipOutcomes = [
  "valid",
  "invalid",
  "ordinary signal",
  "early valid",
  "early invalid",
  "early queued",
  "early corrected",
  "current skip owner",
  "revoked skip owner",
  "revoked skip with expired predecessor",
] as const;
it.each(skipOutcomes)(
  "bypasses only the active safe restart work gate after scheduler cooldown (%s)",
  async (mode) => {
    using _ = vi.spyOn(performance, "now").mockImplementation(() => Date.now());
    const expires = mode === "revoked skip with expired predecessor";
    const revoked = mode.startsWith("revoked skip");
    const early = mode.startsWith("early");
    const invalid = mode === "invalid" || mode === "early invalid";
    const disk = createConfigIO({
      configPath: path.join(tempDirs.make("openclaw-skip-"), "openclaw.json"),
      pluginValidation: "core-only",
      observe: false,
    });
    const writeMode = (value: string) =>
      fs.writeFileSync(disk.configPath, JSON.stringify({ gateway: { mode: value } }));
    writeMode(mode === "early corrected" ? "invalid" : "local");
    let entered = createDeferredCore();
    let release = createDeferredCore();
    const validate = vi.fn(async () => {
      const snapshot = await disk.readConfigFileSnapshot({ isolateEnv: true });
      entered.resolve();
      if (!expires || validate.mock.calls.length === 1) {
        await release.promise;
      }
      if (!snapshot.valid) {
        throw new Error("invalid config on disk");
      }
    });
    const { signals, request } = await setupRestartSignals(validate, {
      canReplaceProcess: expires,
    });
    const job = "safe-skip-retry";
    const reason = "gateway.restart.safe";
    const sessionKey = "agent:main:safe-skip";
    setPreRestartDeferralCheck(() => createGatewayActiveWorkSnapshot().counts.totalActive);
    try {
      const initial = await invokeRestartRequestThroughGateway({ reason, sessionKey });
      expect(initial.mock.calls[0]?.[1]).toMatchObject({ status: "scheduled" });
      await vi.advanceTimersByTimeAsync(0);
      await entered.promise;
      const notice = await readRestartSentinel();
      expect(notice?.payload.sessionKey).toBe(sessionKey);
      const queued = mode === "early queued";
      if (queued) {
        const second = await invokeRestartRequestThroughGateway({ reason });
        expect(second.mock.calls[0]?.[1]).toMatchObject({
          status: "scheduled",
          restart: { cooldownMsApplied: 30_000 },
        });
        await vi.advanceTimersByTimeAsync(30_000);
        expect(emitted).toHaveBeenCalledTimes(2);
        await waitForGatewayRestartFenceSettlement();
        expect(validate).toHaveBeenCalledOnce();
      }
      markCronJobActive(job);
      if (!early && !expires) {
        release.resolve();
      }
      await vi.advanceTimersByTimeAsync(1_000);
      expect(request).not.toHaveBeenCalled();
      if (mode === "ordinary signal") {
        expect(requestGatewayRestartWithSignalAdmission(reason)).toEqual({ status: "emitted" });
        await waitForGatewayRestartFenceSettlement();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(validate).toHaveBeenCalledOnce();
        expect(request).not.toHaveBeenCalled();
        clearCronJobActive(job);
        await vi.advanceTimersByTimeAsync(500);
      } else {
        const chatSkip = mode === "current skip owner" || revoked;
        const retry = await invokeRestartRequestThroughGateway(
          {
            reason,
            skipDeferral: true,
            ...(chatSkip ? { requester: { channel: "slack", senderId: "owner" } } : {}),
          },
          () => config,
        );
        expect(retry.mock.calls[0]?.[1]).toMatchObject({
          status: "scheduled",
          preflight: { counts: { cronRuns: 1 } },
          restart: { cooldownMsApplied: 29_000 },
        });
        if (chatSkip) {
          const ordinary = await invokeRestartRequestThroughGateway({ reason });
          expect(ordinary.mock.calls[0]?.[1]).toMatchObject({ status: "coalesced" });
        }
        await vi.advanceTimersByTimeAsync(28_999);
        if (revoked) {
          config = { commands: { ownerAllowFrom: [] } };
        }
        expect(emitted).toHaveBeenCalledTimes(queued ? 2 : 1);
        expect(validate).toHaveBeenCalledOnce();
        if (invalid || mode === "early corrected") {
          writeMode(invalid ? "invalid" : "local");
        }
        await vi.advanceTimersByTimeAsync(1);
        expect(emitted).toHaveBeenCalledTimes(revoked ? 1 : queued ? 3 : 2);
        await waitForGatewayRestartFenceSettlement();
        if (early) {
          expect(request).not.toHaveBeenCalled();
          expect(validate).toHaveBeenCalledOnce();
          release.resolve();
        }
        if (expires) {
          // A supervisor can replace the process even while the first read is retained.
          const decision = signals.pending;
          await vi.advanceTimersByTimeAsync(270_000);
          await decision;
          expect(createGatewayActiveWorkSnapshot().counts.cronRuns).toBe(1);
          expect(isGatewayWorkAdmissionClosed()).toBe(false);
          expect(await readRestartSentinel()).toBeNull();
          release.resolve();
        } else {
          await vi.advanceTimersByTimeAsync(500);
        }
        if (revoked) {
          // The ordinary requester keeps the batch live but never asked to skip cron.
          expect(validate).toHaveBeenCalledOnce();
          expect(request).not.toHaveBeenCalled();
          clearCronJobActive(job);
          await vi.advanceTimersByTimeAsync(500);
          await waitForGatewayRestartFenceSettlement();
          await vi.advanceTimersByTimeAsync(0);
          if (expires) {
            expect(emitted).toHaveBeenCalledTimes(2);
          }
        }
      }
      expect(validate.mock.calls.length).toBeGreaterThan(1);
      await signals.drain();
      expect(request).toHaveBeenCalledTimes(invalid ? 0 : 1);
      expect(await readRestartSentinel()).toEqual(invalid || expires ? null : notice);
      if (mode === "early invalid") {
        // A new ordinary request after denial must not inherit the delivered bypass.
        clearCronJobActive(job);
        writeMode("local");
        await vi.advanceTimersByTimeAsync(30_000);
        entered = createDeferredCore();
        release = createDeferredCore();
        const next = await invokeRestartRequestThroughGateway({ reason });
        expect(next.mock.calls[0]?.[1]).toMatchObject({ status: "scheduled" });
        await vi.advanceTimersByTimeAsync(0);
        await entered.promise;
        markCronJobActive(job);
        release.resolve();
        await vi.advanceTimersByTimeAsync(500);
        expect(request).not.toHaveBeenCalled();
        clearCronJobActive(job);
        await vi.advanceTimersByTimeAsync(500);
        await signals.drain();
        expect(request).toHaveBeenCalledOnce();
      }
    } finally {
      clearCronJobActive(job);
      release.resolve();
      markGatewayRestartDraining("stop (SIGTERM)");
      await signals.drain();
      signals.close();
    }
  },
);

const noticeOutcomes = [
  "denied",
  "expired",
  "replaced",
  "ignored",
  "admitted",
  "edited while suspended",
  "resumed during read",
  "overlapping requests",
  "overlapping with replacement",
  "queued target before suspension",
  "superseded with delayed clear",
  "superseded",
  "superseded with replacement",
] as const;
it.each(noticeOutcomes)(
  "keeps only the admitted restart notice at the next boot (%s)",
  async (outcome) => {
    const entered = createDeferredCore();
    const validation = createDeferredCore();
    const disk =
      outcome === "edited while suspended" || outcome === "resumed during read"
        ? createConfigIO({
            configPath: path.join(tempDirs.make("openclaw-resume-"), "openclaw.json"),
            pluginValidation: "core-only",
            observe: false,
          })
        : undefined;
    const diskValidity: boolean[] = [];
    if (disk) {
      fs.writeFileSync(disk.configPath, JSON.stringify({ gateway: { mode: "local" } }));
    }
    const superseded = outcome.startsWith("superseded");
    const targeted = outcome === "queued target before suspension";
    const lock = targeted
      ? await acquireGatewayLock({ allowInTests: true, port: 48789, timeoutMs: 0 })
      : null;
    using clear = vi.spyOn(sentinel, "clearRestartSentinelIfRevision");
    const { signals, request } = await setupRestartSignals(
      async () => {
        const snapshot = await disk?.readConfigFileSnapshot({ isolateEnv: true });
        if (snapshot) {
          diskValidity.push(snapshot.valid);
        }
        entered.resolve();
        await validation.promise;
        if (snapshot && !snapshot.valid) {
          throw new Error("invalid config on disk");
        }
      },
      { ignore: outcome === "ignored" },
    );
    try {
      const sessionKey = "agent:main:restart-admission";
      await restart({ sessionKey, note: "Restart completed", skipDeferral: true });
      await vi.advanceTimersByTimeAsync(0);
      await entered.promise;
      const original = await readRestartSentinel();
      expect(original?.payload).toMatchObject({
        sessionKey,
        status: "ok",
        message: "Restart completed",
      });
      const replacement =
        outcome === "replaced" || outcome.endsWith("with replacement")
          ? await writeRestartSentinel({
              kind: "restart",
              status: "ok",
              ts: Date.now(),
              sessionKey,
              message: "Newer restart",
            })
          : null;
      const overlapping = outcome.startsWith("overlapping");
      const admitted = outcome === "admitted" || overlapping;
      if (overlapping) {
        await vi.advanceTimersByTimeAsync(30_001);
        const second = createDeferredCore();
        emitted.mockImplementationOnce(() => second.resolve());
        expect(
          await restart({
            sessionKey: "agent:main:another-restart",
            note: "Other request",
            skipDeferral: true,
          }),
        ).toMatchObject({ restart: { cooldownMsApplied: 0, emitHooksQueued: false } });
        await vi.advanceTimersByTimeAsync(0);
        await second.promise;
      }
      if (targeted) {
        expect(lock).not.toBeNull();
        const target = await readActiveGatewayLockIdentity();
        expect(target?.ownerId).toBeTruthy();
        const respond = await invokeRestartRequestThroughGateway({ target, reason: "targeted" });
        expect(respond.mock.calls[0]?.[1]).toMatchObject({ status: "emitted" });
        await waitForGatewayRestartFenceSettlement();
        await vi.advanceTimersByTimeAsync(0);
        expect(getActiveGatewayRootWorkCount()).toBe(0);
        expect(request).not.toHaveBeenCalled();
      }
      const decision = signals.pending;
      if (disk || targeted) {
        expect(
          prepareGatewaySuspend({
            requestId: "sleep",
            createSuspensionId: () => "test-lease",
            pauseScheduling: vi.fn(),
            resumeScheduling: vi.fn(),
            inspect: inspectors({ getRootRequests: () => getActiveGatewayRootWorkCount() }),
          }).status,
        ).toBe("ready");
      }
      if (targeted) {
        validation.resolve();
        await vi.advanceTimersByTimeAsync(1);
        expect(request).toHaveBeenCalledWith(
          "restart",
          "SIGUSR2",
          "targeted",
          expect.objectContaining({ targetsCurrentGateway: true }),
          undefined,
          expect.anything(),
        );
      } else if (disk) {
        if (outcome === "edited while suspended") {
          validation.resolve();
        }
        await vi.advanceTimersByTimeAsync(1);
        expect(request).not.toHaveBeenCalled();
        fs.writeFileSync(disk.configPath, JSON.stringify({ gateway: { mode: "invalid" } }));
        expect(resumeGatewaySuspend("test-lease")).toMatchObject({ resumed: true });
        validation.resolve();
      } else if (superseded) {
        const writer =
          outcome === "superseded with delayed clear"
            ? holdForeignWriter(captureDeliveryQueueStateContext().workerContext)
            : undefined;
        try {
          markGatewayRestartDraining("stop (SIGTERM)");
          const joined = settlesWithin(signals.settle(), 5_000);
          await vi.advanceTimersByTimeAsync(5_001);
          expect(await joined).toBe(false);
          signals.retainPreflight();
          if (writer) {
            expect(clear).toHaveBeenCalledExactlyOnceWith(original?.revision);
            const terminal = settlesWithin(signals.drain(), 1);
            await vi.advanceTimersByTimeAsync(1);
            expect(await terminal).toBe(false);
          }
        } finally {
          writer?.release();
        }
      } else if (outcome === "expired") {
        await vi.advanceTimersByTimeAsync(300_001);
      } else if (admitted || outcome === "ignored") {
        validation.resolve();
      } else {
        validation.reject(new Error("invalid disk config"));
      }
      await (superseded ? signals.drain() : decision);
      if (disk) {
        expect(diskValidity).toEqual([true, false]);
      }
      const boot = await readRestartSentinelStartupSnapshot({
        context: captureDeliveryQueueStateContext(),
      });
      expect(boot?.sentinel ?? null).toEqual(replacement ?? (admitted ? original : null));
      if (admitted) {
        expect(clear).not.toHaveBeenCalled();
      } else {
        expect(clear).toHaveBeenCalledExactlyOnceWith(original?.revision);
      }
      expect(request).toHaveBeenCalledTimes(admitted || targeted || outcome === "ignored" ? 1 : 0);
      if (outcome === "denied") {
        expect(await restart({ sessionKey, skipDeferral: true })).toMatchObject({
          restart: { emitHooksQueued: true },
        });
      }
    } finally {
      validation.resolve();
      resetGatewaySuspendCoordinatorForLifecycleRestart();
      await signals.drain();
      signals.close();
      await lock?.release();
    }
  },
);

it("persists the requesting session's completion notice before the runtime restart", async () => {
  setPreRestartDeferralCheck(() => 0);
  const done = createDeferredCore();
  process.once("SIGUSR2", () => done.resolve());
  const sessionKey = "agent:main:restart-notice";
  expect(
    await restart({
      reason: "gateway.restart.agent",
      sessionKey,
      deliveryContext: { channel: "webchat" },
      note: "Requested maintenance restart",
    }),
  ).toMatchObject({ ok: true });
  await vi.advanceTimersByTimeAsync(0);
  await done.promise;
  expect((await readRestartSentinel())?.payload).toMatchObject({
    kind: "restart",
    sessionKey,
    message: "Requested maintenance restart",
    stats: { mode: "gateway.restart", reason: "gateway.restart.agent" },
  });
  expect(emitted).toHaveBeenCalledOnce();
});
