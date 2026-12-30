import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/config.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { captureDeliveryQueueStateContext } from "../infra/delivery-queue-sqlite.js";
import { loadDeliveryQueueEntry } from "../infra/delivery-queue-sqlite.test-support.js";
import { computeBackoffMs } from "../infra/delivery-recovery.shared.js";
import { PlatformMessageNotDispatchedError } from "../infra/outbound/deliver-types.js";
import { OUTBOUND_DELIVERY_QUEUE_NAME } from "../infra/outbound/delivery-queue-namespaces.js";
import {
  findDeliveryIntentOwner,
  loadPendingDelivery,
} from "../infra/outbound/delivery-queue-storage.js";
import { createGatewayUpdateLifecycle } from "../infra/update-check-lifecycle.js";
import {
  createUpdateRun,
  finishUpdateRun,
  getUpdateRun,
  recordUpdateRunStep,
} from "../infra/update-run-ledger.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import * as gatewayWorkAdmission from "../process/gateway-work-admission.js";
import { resetGatewayWorkAdmission } from "../process/gateway-work-admission.js";
import { createDeferredCore } from "../shared/deferred.js";
import { workshopPluginConfig } from "../skills/test-support/workshop-config.test-support.js";
import { createOutboundTestPlugin, createTestRegistry } from "../test-utils/channel-plugins.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import { normalizeSessionDeliveryState } from "../utils/delivery-context.shared.js";
import { activateGatewayScheduledServices } from "./server-runtime-services.js";
import * as updateRunNotices from "./update-run-notice.runtime.js";
import { startUpdateRunWatcher, wakeUpdateRunWatcher } from "./update-run-watcher.js";

vi.mock("../sessions/session-upstream-monitor.js", () => ({
  startSessionUpstreamMonitor: () => ({ stop() {} }),
}));
// The boot fence opens on a real timer that this test's scheduler clock never fires.
vi.mock("../state/continuation-settlement-boot.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/continuation-settlement-boot.js")>()),
  waitForContinuationBootFenceReady: async () => {},
}));
vi.mock("../infra/session-delivery-queue-runtime.js", () => ({
  startSessionDeliveryRuntime: () => async () => {},
  schedulePendingSessionDeliveries: async () => {},
}));
vi.mock("./server-restart-sentinel.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./server-restart-sentinel.js")>()),
  recoverPendingProducedSessionDeliveries: async () => {},
  deliverQueuedSessionDelivery: async () => {},
  settleQueuedSessionDelivery: async () => {},
}));

let services: ReturnType<typeof activateGatewayScheduledServices> | undefined;
let watcher: ReturnType<typeof startUpdateRunWatcher> | undefined;
let scheduler: ReturnType<typeof createTestGatewayScheduler> | undefined;
let lifecycle: ReturnType<typeof createGatewayUpdateLifecycle> | undefined;
const tempDirs = useSessionStoreTempDirs(afterAll, "openclaw-runtime-recovery-");
afterEach(async () => {
  await watcher?.stop();
  await lifecycle?.stop();
  await services?.stopDeliveryRecovery();
  await services?.stopScheduledServices();
  await scheduler?.stop();
  watcher = undefined;
  services = undefined;
  scheduler = undefined;
  lifecycle = undefined;
  clearRuntimeConfigSnapshot();
  resetPluginRuntimeStateForTest();
  resetGatewayWorkAdmission();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it("recovers a watcher-owned update notice on its runtime state after ambient root drift", async () => {
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  const clock = createGatewaySchedulerClock(Date.now());
  const advance = async (ms: number) => {
    vi.setSystemTime(Date.now() + ms);
    await clock.advanceBy(ms);
  };
  scheduler = createTestGatewayScheduler(clock.clock);
  lifecycle = createGatewayUpdateLifecycle(scheduler);
  resetGatewayWorkAdmission();
  const rootA = tempDirs.make();
  const rootB = tempDirs.make();
  vi.stubEnv("OPENCLAW_STATE_DIR", rootA);
  vi.stubEnv("OPENCLAW_SUPERVISOR_MODE", "");
  const sessionKey = "agent:main:matrix:direct:owner";
  const recipient = "@owner:example.org";
  const cfg: OpenClawConfig = {
    commands: { ownerAllowFrom: [`matrix:${recipient}`] },
    agents: { defaults: { heartbeat: { every: "0m" } } },
    ...workshopPluginConfig({ autonomous: { mode: "off" } }),
  };
  setRuntimeConfigSnapshot(cfg);
  const receipts: string[] = [];
  const attempts: Array<{ text: string; stateDir: string | undefined }> = [];
  const plugin = createOutboundTestPlugin({
    id: "matrix",
    outbound: {
      deliveryMode: "direct",
      sendText: async (ctx) => {
        attempts.push({ text: ctx.text, stateDir: process.env.OPENCLAW_STATE_DIR });
        if (attempts.length === 1) {
          vi.stubEnv("OPENCLAW_STATE_DIR", rootB);
          throw new PlatformMessageNotDispatchedError("Synthetic transport did not dispatch", {
            retryable: true,
            cause: new Error("Controlled transport failure before dispatch"),
          });
        }
        await ctx.onPlatformSendDispatch?.();
        ctx.assertDirectAdapterHandoff?.();
        receipts.push(ctx.text);
        return { channel: "matrix", messageId: "recovered-update-notice" };
      },
    },
  });
  setActivePluginRegistry(createTestRegistry([{ pluginId: "matrix", source: "test", plugin }]));
  await upsertSessionEntryCore(
    { agentId: "main", sessionKey },
    {
      sessionId: "existing-owner-session",
      updatedAt: Date.now(),
      delivery: normalizeSessionDeliveryState({
        context: { channel: "matrix", to: recipient, accountId: "default" },
      }),
    },
  );
  const contextA = captureDeliveryQueueStateContext();
  const noticeStarted = createDeferredCore();
  const notifyUpdateRunPhase = updateRunNotices.notifyUpdateRunPhase;
  const notifyPhase = vi.spyOn(updateRunNotices, "notifyUpdateRunPhase");
  notifyPhase.mockImplementation((...args) => {
    const notifying = notifyUpdateRunPhase(...args);
    noticeStarted.resolve();
    return notifying;
  });
  const admittedWork = vi.spyOn(gatewayWorkAdmission, "runWithGatewayIndependentRootWorkAdmission");
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  services = activateGatewayScheduledServices({
    scheduler,
    minimalTestGateway: false,
    cfgAtStart: cfg,
    deps: {},
    sessionDeliveryRecoveryMaxEnqueuedAt: Date.now(),
    log: { ...log, child: () => log },
  });
  await vi.dynamicImportSettled();
  await Promise.all(admittedWork.mock.results.map((result) => result.value));
  const run = createUpdateRun({
    trigger: "chat",
    before: { version: "2026.9.4" },
    target: { version: "2026.9.5" },
    origin: {
      sessionKey,
      deliveryContext: { channel: "matrix", to: recipient, accountId: "default" },
    },
  });
  recordUpdateRunStep(run.runId, { step: "notice:ack", status: "completed" });
  const initiallyObserved = createDeferredCore();
  const broadcast = vi.fn().mockImplementationOnce(() => initiallyObserved.resolve());
  watcher = startUpdateRunWatcher({ lifecycle, broadcast, log });
  await initiallyObserved.promise;
  finishUpdateRun(run.runId, { status: "succeeded", after: { version: "2026.9.5" } });
  await advance(2_000);
  await vi.dynamicImportSettled();
  await noticeStarted.promise;
  await notifyPhase.mock.results[0]?.value;
  const queueId = `update-run-finished:${run.runId}`;
  const pending = expectDefined(
    await loadPendingDelivery(queueId, undefined, contextA),
    "Expected retained failed notice",
  );
  expect(pending).toMatchObject({
    retryCount: 1,
    attemptCount: 1,
    lastError: expect.stringContaining("Synthetic transport did not dispatch"),
  });
  expect(attempts).toEqual([
    { text: expect.stringContaining("OpenClaw updated"), stateDir: rootA },
  ]);
  const firstAttempt = expectDefined(attempts[0], "Expected failed transport attempt");
  expect(receipts).toEqual([]);

  const retryAt =
    expectDefined(pending.lastAttemptAt, "Expected recorded attempt time") +
    computeBackoffMs(pending.retryCount);
  await advance(Math.max(5_000, retryAt - Date.now()));
  expect(attempts).toHaveLength(2);
  expect(await findDeliveryIntentOwner(queueId, undefined, contextA)).toMatchObject({
    status: "completed",
  });
  expect(attempts[1]).toEqual({ text: firstAttempt.text, stateDir: rootB });
  expect(receipts).toEqual([firstAttempt.text]);
  expect(
    loadDeliveryQueueEntry(OUTBOUND_DELIVERY_QUEUE_NAME, queueId, rootA, "all", contextA),
  ).toMatchObject({
    id: queueId,
    completionRetention: "permanent",
    recoveryState: "completed_permanent",
  });
  expect(await findDeliveryIntentOwner(queueId, rootB)).toBeNull();
  await advance(5_000);
  expect(attempts).toHaveLength(2);
  expect(receipts).toHaveLength(1);

  await watcher.stop();
  vi.stubEnv("OPENCLAW_STATE_DIR", rootA);
  expect(getUpdateRun(run.runId)?.verification.noticeDelivered).toBeUndefined();
  const notified = notifyPhase.mock.calls.length;
  watcher = startUpdateRunWatcher({ lifecycle, broadcast, log });
  wakeUpdateRunWatcher(run.runId);
  await vi.waitFor(() => expect(notifyPhase.mock.calls.length).toBe(notified + 1));
  await notifyPhase.mock.results.at(-1)?.value;
  await advance(5_000);
  expect(attempts).toHaveLength(2);
  expect(receipts).toHaveLength(1);
});
