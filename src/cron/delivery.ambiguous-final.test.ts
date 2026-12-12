import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChannelMessageAdapterFromOutbound } from "../channels/message/outbound-bridge.js";
import type { ChannelOutboundAdapter } from "../channels/plugins/types.public.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import {
  PlatformMessageNotDispatchedError,
  type OutboundDeliveryResult,
} from "../infra/outbound/deliver-types.js";
import { deliverOutboundPayloadsInternal } from "../infra/outbound/deliver.js";
import { recoverPendingDeliveries } from "../infra/outbound/delivery-queue-recovery.js";
import { holdAcknowledgementReply } from "../infra/outbound/delivery-queue-worker-reply.test-support.js";
import {
  installDeliveryQueueTmpDirHooks,
  loadPendingDeliveries,
} from "../infra/outbound/delivery-queue.test-helpers.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { closeOpenClawAgentDatabasesForTest } from "../state/openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { createOutboundTestPlugin, createTestRegistry } from "../test-utils/channel-plugins.js";
import { clearCronJobActive, markCronJobActive } from "./active-jobs.js";
import { resolveAdmittedCronCompletionStatus } from "./completion-status.js";
import type { CronCompletionDeliveryFence } from "./delivery-attempt-fence.js";
import { sendCronAnnouncePayloadStrict } from "./delivery.js";
import { makeJob } from "./isolated-agent.test-harness.js";
import { createCronExecutionId } from "./run-id.js";
import { cronTestDeps } from "./service.fixture-builders.test-support.js";
import { CronService } from "./service.js";
import { createCronServiceWithStateForTest } from "./service.test-harness.js";
import type { CronServiceDeps, DeferredCronNotifications } from "./service/state.js";
import * as notificationStore from "./service/store.js";
import { executeJobCore } from "./service/timer-execution.js";
import { finalizeCompletedCronRunOutcomes } from "./service/timer-outcome-finalization.js";
import { loadCronStore, saveCronStore } from "./store.js";
import { recordCronRun } from "./store/run-history.js";
import { readCronRunRecordsInDatabase } from "./store/run-history.kernel.js";
import type { CronRunReceiptDatabase } from "./store/run-receipt-read.js";
import {
  claimCronRunReceiptForTest,
  finishCronRunReceiptAsync,
} from "./store/run-receipt-store.test-support.js";

// Telegram received the request, then the socket closed before its response arrived.
function connectionResetAfterWrite() {
  return Object.assign(new Error("Network request for 'sendMessage' failed!"), {
    cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
  });
}

describe("automation results after an ambiguous transport failure", () => {
  const fixtures = installDeliveryQueueTmpDirHooks();
  beforeEach(() => {
    onDeliveryReceipt.mockClear();
    vi.stubEnv("OPENCLAW_STATE_DIR", fixtures.tmpDir());
  });
  afterEach(() => {
    closeOpenClawAgentDatabasesForTest();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    resetPluginRuntimeStateForTest();
    setActivePluginRegistry(createEmptyPluginRegistry());
  });

  function register(
    cutOffSends = 1,
    sendError: () => Error = connectionResetAfterWrite,
    incomplete = false,
  ) {
    const visible: string[] = [];
    const routed: Array<{ to: string; text: string }> = [];
    let attempts = 0;
    const outbound: ChannelOutboundAdapter = {
      deliveryMode: "direct",
      sendText: async ({ to, text, onPlatformSendDispatch, onDeliveryResult }) => {
        await onPlatformSendDispatch?.();
        if (attempts++ < cutOffSends) {
          throw sendError();
        }
        visible.push(text);
        routed.push({ to, text });
        const result: OutboundDeliveryResult = {
          channel: "matrix",
          messageId: `sent-${attempts}`,
        };
        if (incomplete) {
          await onDeliveryResult?.(result);
          return { channel: "matrix", messageId: "" };
        }
        return result;
      },
    };
    const message = createChannelMessageAdapterFromOutbound({ id: "matrix", outbound });
    const plugin = { ...createOutboundTestPlugin({ id: "matrix", outbound }), message };
    setActivePluginRegistry(createTestRegistry([{ pluginId: "matrix", source: "test", plugin }]));
    return { visible, routed, attempts: () => attempts };
  }

  const job = makeJob({ kind: "agentTurn", message: "Summarize the overnight backups" });
  const onDeliveryReceipt = vi.fn();
  const send = (
    completion: boolean,
    deliveryAttemptFence: CronCompletionDeliveryFence | null = null,
  ) =>
    sendCronAnnouncePayloadStrict({
      deps: {},
      cfg: {},
      agentId: "main",
      jobId: job.id,
      target: { channel: "matrix", to: "!room:example" },
      payload: { text: "Backups finished: 3 of 3 hosts, 41 GB." },
      abortSignal: new AbortController().signal,
      onDeliveryReceipt,
      ...(completion
        ? {
            completion: {
              job,
              runStartedAt:
                deliveryAttemptFence?.standingGrantAuthority?.handle.startedAtMs ??
                job.state.lastRunAtMs ??
                job.state.runningAtMs ??
                1000,
              deliveryAttemptFence,
            },
          }
        : {}),
    });

  function receiptFence(
    handle: ReturnType<typeof claimCronRunReceiptForTest>,
  ): CronCompletionDeliveryFence {
    return {
      assertCurrent() {},
      async beforeAttempt() {},
      standingGrantAuthority: {
        context: captureOpenClawStateWorkerContext(),
        handle,
        assertCurrent() {},
      },
    };
  }

  // Runs the work while skipping its retry backoff and receipt polling.
  async function withoutWaiting<T>(work: Promise<T>): Promise<T> {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const pending = Symbol("pending");
    for (let step = 0; step < 60; step++) {
      if ((await Promise.race([work, Promise.resolve(pending)])) !== pending) {
        break;
      }
      await vi.advanceTimersByTimeAsync(1_000);
    }
    return await work;
  }

  // An uncertain send may already have reached the chat: the result goes out once and the
  // caller reports it as unknown, for run results and failure alerts alike.
  it.each([
    ["an automation result", true],
    ["a failure alert", false],
  ] as const)("does not resend %s whose send may have arrived", async (_name, completion) => {
    const channel = register();
    await expect(withoutWaiting(send(completion))).rejects.toThrow(
      "Network request for 'sendMessage' failed!",
    );
    expect(channel.attempts()).toBe(1);
    expect(onDeliveryReceipt).not.toHaveBeenCalled();
  });

  it("does not call an incomplete live result delivered or replay its accepted part", async () => {
    const channel = register(0, connectionResetAfterWrite, true);
    job.agentId = "main";
    const fence = receiptFence(
      claimCronRunReceiptForTest(path.join(fixtures.tmpDir(), "cron", "jobs.json"), job, 1000),
    );
    await expect(withoutWaiting(send(true, fence))).rejects.toThrow();
    const repeated = await withoutWaiting(send(true, fence)).catch(() => undefined);
    expect(repeated?.status).not.toBe("sent");
    expect(channel.attempts()).toBe(1);
    expect(channel.visible).toEqual(["Backups finished: 3 of 3 hosts, 41 GB."]);
    expect(onDeliveryReceipt).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ messageId: "sent-1" }),
    );
    expect(await loadPendingDeliveries(fixtures.tmpDir())).toMatchObject([
      { recoveryState: "unknown_after_send" },
    ]);
  });

  it("keeps every retry of a send that provably never left", async () => {
    const channel = register(
      3,
      () => new PlatformMessageNotDispatchedError("connect ECONNREFUSED", { cause: undefined }),
    );
    const result = await withoutWaiting(send(true));
    expect(result.status).toBe("sent");
    expect(channel.attempts()).toBe(4);
    expect(channel.visible).toEqual(["Backups finished: 3 of 3 hosts, 41 GB."]);
    expect(onDeliveryReceipt).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ messageId: "sent-4" }),
    );
    expect(await loadPendingDeliveries(fixtures.tmpDir())).toEqual([]);
  });

  it.each([
    "startup-before-ack",
    "ack-before-startup",
    "legacy",
    "newer-pruned",
    "removed",
    "inline-recovery",
  ] as const)("settles only its own live run without replay: %s", async (ordering) => {
    const storePath = path.join(fixtures.tmpDir(), "cron", "jobs.json");
    const otherStore = path.join(fixtures.tmpDir(), "other-cron", "jobs.json");
    const startedAt = Date.now();
    const startup = ordering.includes("startup") || ordering === "legacy";
    const combined = ordering === "startup-before-ack";
    const legacy = ordering === "legacy";
    const ackFirst = ordering === "ack-before-startup" || legacy;
    job.agentId = "main";
    job.enabled = false;
    job.deleteAfterRun = false;
    job.delivery = { mode: "announce", channel: "matrix", to: "!room:example" };
    job.state = startup
      ? { runningAtMs: startedAt }
      : {
          lastRunAtMs: startedAt,
          lastRunStatus: "error",
          lastStatus: "error",
          lastError: "Execution interrupted",
          lastDelivered: false,
          lastDeliveryStatus: "unknown",
          lastDeliveryError: "Destination unavailable",
        };
    await saveCronStore(storePath, { version: 1, jobs: [job] });
    if (combined) {
      await saveCronStore(otherStore, { version: 1, jobs: [structuredClone(job)] });
    }
    const otherBefore = combined ? await loadCronStore(otherStore) : undefined;
    const handle = claimCronRunReceiptForTest(storePath, job, startedAt);
    if (startup) {
      job.state.runningReceiptId = handle.receiptId;
      await saveCronStore(storePath, { version: 1, jobs: [job] }, { stateOnly: true });
    }
    const fence = receiptFence(handle);
    const foreignStateDir = path.join(fixtures.tmpDir(), "foreign-state");
    let foreignBefore: Awaited<ReturnType<typeof loadCronStore>> | undefined;
    if (combined) {
      vi.stubEnv("OPENCLAW_STATE_DIR", foreignStateDir);
      await saveCronStore(storePath, { version: 1, jobs: [job] });
      foreignBefore = await loadCronStore(storePath);
      vi.stubEnv("OPENCLAW_STATE_DIR", fixtures.tmpDir());
      fence.beforeAttempt = async () => {
        vi.stubEnv("OPENCLAW_STATE_DIR", foreignStateDir);
      };
    }
    const channel = register(
      4,
      () => new PlatformMessageNotDispatchedError("connect ECONNREFUSED", { cause: undefined }),
    );
    try {
      await expect(withoutWaiting(send(true, legacy ? null : fence))).rejects.toThrow(
        "connect ECONNREFUSED",
      );
    } finally {
      vi.stubEnv("OPENCLAW_STATE_DIR", fixtures.tmpDir());
    }
    if (!startup) {
      await finishCronRunReceiptAsync({ handle, status: "error", finishedAtMs: startedAt + 1 });
    }
    const pruneReceipt = async () => {
      const newerStartedAt = Date.now();
      for (let offset = 1; offset <= 65; offset++) {
        const newer = claimCronRunReceiptForTest(storePath, job, newerStartedAt + offset);
        await finishCronRunReceiptAsync({
          handle: newer,
          status: "ok",
          finishedAtMs: newerStartedAt + offset + 1,
        });
      }
      expect(
        executeSqliteQuerySync(
          openOpenClawStateDatabase().db,
          getNodeSqliteKysely<CronRunReceiptDatabase>(openOpenClawStateDatabase().db)
            .selectFrom("cron_run_receipts")
            .select("receipt_id")
            .where("receipt_id", "=", handle.receiptId),
        ).rows,
      ).toEqual([]);
    };
    if (ordering === "newer-pruned") {
      await pruneReceipt();
      job.state.lastRunAtMs = startedAt + 1000;
      job.state.lastDeliveryError = "Newer run failed";
      await saveCronStore(storePath, { version: 1, jobs: [job] }, { stateOnly: true });
    } else if (ordering === "removed") {
      await saveCronStore(storePath, { version: 1, jobs: [] });
    }
    const cron = new CronService(cronTestDeps({ storePath }));
    if (!ackFirst) {
      await cron.start();
    }
    try {
      const before = ackFirst ? undefined : await cron.readJob(job.id);
      const historyBefore = readCronRunRecordsInDatabase(openOpenClawStateDatabase().db, job.id);
      if (combined) {
        expect(historyBefore).toMatchObject([{ status: "failed" }]);
        await pruneReceipt();
        expect((await cron.readJob(job.id))?.state.lastDeliveryStatus).toBe("unknown");
      }
      if (ordering === "inline-recovery") {
        expect(before?.state.lastDeliveryStatus).toBe("unknown");
      }
      vi.setSystemTime(Date.now() + 600_001);
      const recover = () =>
        recoverPendingDeliveries({
          cfg: {},
          stateDir: fixtures.tmpDir(),
          deliver: deliverOutboundPayloadsInternal,
          log: { info() {}, warn() {}, error() {} },
        });
      if (combined) {
        const [pending] = await loadPendingDeliveries(fixtures.tmpDir());
        if (!pending) {
          throw new Error("Expected the native pending delivery");
        }
        const reply = holdAcknowledgementReply(pending.id);
        const recovery = recover();
        try {
          await reply.held;
          await reply.lose();
          expect((await recovery).failed).toBe(1);
        } finally {
          reply.restore();
          reply.release();
        }
      } else if (ordering === "inline-recovery") {
        expect(
          await withoutWaiting(
            send(true, {
              ...fence,
              beforeAttempt: async () => {
                expect(await recover()).toMatchObject({ recovered: 1, failed: 0 });
              },
            }),
          ),
        ).toMatchObject({ status: "sent" });
      } else {
        expect(await recover()).toMatchObject({ recovered: 1, failed: 0 });
      }
      expect(readCronRunRecordsInDatabase(openOpenClawStateDatabase().db, job.id)).toEqual(
        historyBefore,
      );
      if (ackFirst) {
        await cron.start();
      }
      const after = await cron.readJob(job.id);
      if (ordering === "removed" || ordering === "newer-pruned") {
        expect(after).toEqual(before);
      } else {
        expect(after?.state).toMatchObject({
          lastRunAtMs: startedAt,
          lastRunStatus: "error",
          lastDelivered: !legacy,
          lastDeliveryStatus: legacy ? "unknown" : "delivered",
        });
        if (!legacy) {
          expect(after?.state.lastDeliveryError).toBeUndefined();
        }
        expect(after?.state.lastError).toBe(
          startup ? "cron: job interrupted by gateway restart" : "Execution interrupted",
        );
      }
      if (combined) {
        expect(await loadCronStore(otherStore)).toEqual(otherBefore);
        vi.stubEnv("OPENCLAW_STATE_DIR", foreignStateDir);
        expect(await loadCronStore(storePath)).toEqual(foreignBefore);
        vi.stubEnv("OPENCLAW_STATE_DIR", fixtures.tmpDir());
      }
      expect(channel.visible).toEqual(["Backups finished: 3 of 3 hosts, 41 GB."]);
      expect(await loadPendingDeliveries(fixtures.tmpDir())).toEqual([]);
      expect((await recover()).recovered).toBe(0);
      expect(channel.attempts()).toBe(5);
    } finally {
      cron.stop();
      await cron.waitForIdle();
    }
  });
  it.each([
    "retargeted",
    "retargeted-adopted-before-finalization",
    "retargeted-adopted-startup",
    "operator-disabled-at",
    "retargeted-live-before-finalization",
  ] as const)("retains confirmed live delivery only for the admitted job: %s", async (ordering) => {
    const storePath = path.join(fixtures.tmpDir(), "cron", "jobs.json");
    const startedAt = Date.now();
    const disabled = ordering === "operator-disabled-at";
    const live = ordering === "retargeted-live-before-finalization";
    const adopted = ordering.includes("adopted") || disabled || live;
    job.agentId = "main";
    job.enabled = adopted;
    job.schedule =
      adopted && !disabled
        ? { kind: "every", everyMs: 86_400_000, anchorMs: startedAt }
        : { kind: "at", at: new Date(startedAt - 1000).toISOString() };
    job.deleteAfterRun = false;
    job.delivery = { mode: "announce", channel: "matrix", to: "!room:example" };
    job.state = adopted
      ? {
          lastRunAtMs: startedAt - 86_400_000,
          lastRunStatus: "ok" as const,
          lastDelivered: true,
          lastDeliveryStatus: "delivered" as const,
          lastDurationMs: 111,
          runningAtMs: startedAt,
        }
      : {
          lastRunAtMs: startedAt,
          lastRunStatus: "ok",
          lastDelivered: false,
          lastDeliveryStatus: "not-delivered",
          lastDeliveryError: "Destination unavailable",
        };
    await saveCronStore(storePath, { version: 1, jobs: [job] });
    const handle = claimCronRunReceiptForTest(storePath, job, startedAt);
    if (adopted) {
      job.state.runningReceiptId = handle.receiptId;
      await saveCronStore(storePath, { version: 1, jobs: [job] }, { stateOnly: true });
    }
    const captured = structuredClone(job);
    const channel = register(
      live ? 0 : 4,
      () => new PlatformMessageNotDispatchedError("connect ECONNREFUSED", { cause: undefined }),
    );
    if (live) {
      expect(await send(true, receiptFence(handle))).toMatchObject({ status: "sent" });
    } else {
      await expect(withoutWaiting(send(true, receiptFence(handle)))).rejects.toThrow(
        "connect ECONNREFUSED",
      );
    }
    const { cron, state } = createCronServiceWithStateForTest(cronTestDeps({ storePath }));
    try {
      if (!adopted) {
        await finishCronRunReceiptAsync({ handle, status: "ok", finishedAtMs: startedAt + 1 });
      }
      await cron.update(
        job.id,
        disabled
          ? { enabled: false }
          : {
              delivery: { mode: "announce", channel: "matrix", to: "!new-room:example" },
            },
      );
      const before = await cron.readJob(job.id);
      expect(before).toBeDefined();
      if (adopted) {
        expect(before?.state).toMatchObject({
          lastRunAtMs: startedAt - 86_400_000,
          lastDelivered: true,
          lastDeliveryStatus: "delivered",
        });
      }
      vi.setSystemTime(Date.now() + 600_001);
      if (!live) {
        expect(
          await recoverPendingDeliveries({
            cfg: {},
            stateDir: fixtures.tmpDir(),
            deliver: deliverOutboundPayloadsInternal,
            log: { info() {}, warn() {}, error() {} },
          }),
        ).toMatchObject({ recovered: 1, failed: 0 });
      }
      expect(channel.visible).toEqual(["Backups finished: 3 of 3 hosts, 41 GB."]);
      if (adopted && !live) {
        expect(await withoutWaiting(send(true, receiptFence(handle)))).toMatchObject({
          status: "sent",
        });
        expect(channel.visible).toEqual(["Backups finished: 3 of 3 hosts, 41 GB."]);
      }
      if (adopted) {
        expect((await cron.readJob(job.id))?.state.runningReceiptId).toBe(handle.receiptId);
        if (ordering === "retargeted-adopted-startup") {
          await recordCronRun({
            storeKey: handle.storeKey,
            jobId: job.id,
            runId: `${createCronExecutionId(job.id, startedAt)}:${handle.receiptId}`,
            startedAt,
            endedAt: startedAt + 1,
            status: "succeeded",
            detail: {
              kind: "cron-run",
              storeKey: handle.storeKey,
              status: "ok",
              completionStatus: "succeeded",
              delivered: true,
              deliveryStatus: "delivered",
              runAtMs: startedAt,
              durationMs: 1,
            },
          });
          await cron.start();
        } else {
          await finalizeCompletedCronRunOutcomes(state, [
            {
              job: captured,
              jobId: job.id,
              runReceipt: handle,
              startedAt,
              endedAt: startedAt + 1,
              status: "ok",
              completionStatus: "succeeded",
              deliveryState: {
                status: "delivered",
                delivered: true,
                failureNotification: { status: "not-requested" },
              },
            },
          ]);
        }
        const current = await cron.readJob(job.id);
        expect(current?.state).toMatchObject({
          lastRunAtMs: startedAt,
          lastRunStatus: "ok",
          lastDelivered: live,
          lastDeliveryStatus: live ? "delivered" : "unknown",
          lastDurationMs: 1,
        });
        const history = readCronRunRecordsInDatabase(openOpenClawStateDatabase().db, job.id);
        expect(history).toHaveLength(1);
        expect(history[0]).toMatchObject({
          status: "succeeded",
          detail: { delivered: true, deliveryStatus: "delivered" },
        });
        expect(current?.state.lastDeliveryError).toBeUndefined();
        expect(current?.enabled).toBe(!disabled);
        expect(current?.state.oneShotEnded).toBe(disabled ? true : undefined);
      } else {
        expect((await cron.readJob(job.id))?.state).toEqual(before?.state);
        expect((await cron.readJob(job.id))?.delivery).toEqual(before?.delivery);
      }
      expect(await loadPendingDeliveries(fixtures.tmpDir())).toEqual([]);
    } finally {
      cron.stop();
      await cron.waitForIdle();
    }
  });
  it.each([true, false])(
    "plans alternate failure alerts from committed delivery proof: ACK=%s",
    async (acknowledged) => {
      const storePath = path.join(fixtures.tmpDir(), "cron", "jobs.json");
      const startedAt = Date.now();
      job.agentId = "main";
      job.enabled = true;
      job.schedule = { kind: "at", at: new Date(startedAt - 1000).toISOString() };
      job.deleteAfterRun = true;
      job.delivery = { mode: "announce", channel: "matrix", to: "!room:example" };
      job.failureAlert = { channel: "matrix", to: "!alerts:example", after: 1, cooldownMs: 0 };
      job.state = { runningAtMs: startedAt };
      await saveCronStore(storePath, { version: 1, jobs: [job] });
      const handle = claimCronRunReceiptForTest(storePath, job, startedAt);
      job.state.runningReceiptId = handle.receiptId;
      await saveCronStore(storePath, { version: 1, jobs: [job] }, { stateOnly: true });
      const captured = structuredClone(job);
      const channel = register(
        4,
        () => new PlatformMessageNotDispatchedError("connect ECONNREFUSED", { cause: undefined }),
      );
      await expect(withoutWaiting(send(true, receiptFence(handle)))).rejects.toThrow(
        "connect ECONNREFUSED",
      );
      vi.setSystemTime(Date.now() + 600_001);
      if (acknowledged) {
        expect(
          await recoverPendingDeliveries({
            cfg: {},
            stateDir: fixtures.tmpDir(),
            deliver: deliverOutboundPayloadsInternal,
            log: { info() {}, warn() {}, error() {} },
          }),
        ).toMatchObject({ recovered: 1, failed: 0 });
      }
      const alertSends: Promise<void>[] = [];
      const committedAtDispatch: Array<{ deliveryStatus: unknown; notificationStatus: unknown }> =
        [];
      const sendCronFailureAlert: NonNullable<CronServiceDeps["sendCronFailureAlert"]> = (
        alert,
      ) => {
        const sending = (async () => {
          const persisted = (await loadCronStore(storePath)).jobs.find((row) => row.id === job.id);
          committedAtDispatch.push({
            deliveryStatus: persisted?.state.lastDeliveryStatus,
            notificationStatus: persisted?.state.lastFailureNotificationDeliveryStatus,
          });
          if (alert.to !== "!alerts:example") {
            throw new Error("Wrong failure-alert destination");
          }
          const result = await sendCronAnnouncePayloadStrict({
            deps: {},
            cfg: {},
            agentId: "main",
            jobId: job.id,
            target: { channel: alert.channel, to: alert.to },
            payload: alert.payload,
            abortSignal: new AbortController().signal,
          });
          expect(result.status).toBe("sent");
          await alert.onDeliverySettled({ delivered: true, status: "delivered" });
        })();
        alertSends.push(sending);
        return sending;
      };
      const { cron, state } = createCronServiceWithStateForTest(
        cronTestDeps({ storePath, cronEnabled: false, sendCronFailureAlert }),
      );
      const queued: DeferredCronNotifications = [];
      const drains: Promise<void>[] = [];
      const postCommit = notificationStore.runPostPersistCronNotifications;
      const observer = vi
        .spyOn(notificationStore, "runPostPersistCronNotifications")
        .mockImplementation((owner, notifications) => {
          queued.push(...structuredClone(notifications ?? []));
          const drain = postCommit(owner, notifications);
          drains.push(drain);
          return drain;
        });
      try {
        await finalizeCompletedCronRunOutcomes(state, [
          {
            job: captured,
            jobId: job.id,
            runReceipt: handle,
            startedAt,
            endedAt: startedAt + 1,
            status: "ok",
            completionStatus: "failed",
            deliveryState: {
              status: "not-delivered",
              delivered: false,
              error: "connect ECONNREFUSED",
              failureNotification: { status: "not-requested" },
            },
          },
        ]);
        expect(drains.length).toBeGreaterThan(0);
        await Promise.all(drains);
        await Promise.all(alertSends);
        const current = await cron.readJob(job.id);
        expect(current?.state).toMatchObject({
          lastRunAtMs: startedAt,
          lastRunStatus: "ok",
          lastDurationMs: 1,
          lastDelivered: acknowledged,
          lastDeliveryStatus: acknowledged ? "delivered" : "not-delivered",
          oneShotEnded: true,
        });
        expect(current?.enabled).toBe(false);
        expect(current?.state.lastDeliveryError).toBe(
          acknowledged ? undefined : "connect ECONNREFUSED",
        );
        expect(readCronRunRecordsInDatabase(openOpenClawStateDatabase().db, job.id)).toMatchObject([
          {
            status: "failed",
            detail: {
              status: "ok",
              completionStatus: "failed",
              delivered: false,
              deliveryStatus: "not-delivered",
            },
          },
        ]);
        expect({
          queued: queued.map((notice) => notice.kind),
          dispatched: channel.routed.filter((message) => message.to === "!alerts:example"),
          committedAtDispatch,
        }).toEqual(
          acknowledged
            ? { queued: [], dispatched: [], committedAtDispatch: [] }
            : {
                queued: ["failure-alert"],
                dispatched: [
                  { to: "!alerts:example", text: expect.stringContaining("delivery failed") },
                ],
                committedAtDispatch: [
                  { deliveryStatus: "not-delivered", notificationStatus: "unknown" },
                ],
              },
        );
      } finally {
        observer.mockRestore();
        cron.stop();
        await cron.waitForIdle();
      }
    },
  );
  it.each([1, 2])(
    "confirms the queued source count, not regenerated input: %s",
    async (sourceCount) => {
      let retry = false;
      const accepted: string[] = [];
      const states: string[] = [];
      const outbound: ChannelOutboundAdapter = {
        deliveryMode: "direct",
        sendText: async ({ text, onPlatformSendDispatch }) => {
          await onPlatformSendDispatch?.();
          if (!retry || (sourceCount === 2 && text === "Original 2")) {
            throw new PlatformMessageNotDispatchedError("controlled recipient refusal", {
              cause: undefined,
              retryable: !retry,
            });
          }
          accepted.push(text);
          return { channel: "matrix", messageId: `accepted-${accepted.length}` };
        },
      };
      const plugin = createOutboundTestPlugin({ id: "matrix", outbound });
      setActivePluginRegistry(createTestRegistry([{ pluginId: "matrix", source: "test", plugin }]));
      const attempt = (texts: string[]) =>
        sendCronAnnouncePayloadStrict({
          deps: {},
          cfg: {},
          agentId: "main",
          jobId: job.id,
          target: { channel: "matrix", to: "!room:example" },
          payload: texts.map((text) => ({ text })),
          abortSignal: new AbortController().signal,
          completion: { job, runStartedAt: 1000, deliveryAttemptFence: null },
          onDeliveryState: (status) => states.push(status),
        });
      await expect(
        withoutWaiting(attempt(Array.from({ length: sourceCount }, (_, i) => `Original ${i + 1}`))),
      ).rejects.toThrow("controlled recipient refusal");
      retry = true;
      states.length = 0;
      const result = withoutWaiting(attempt(sourceCount === 1 ? ["New 1", "New 2"] : ["New 1"]));
      if (sourceCount === 1) {
        await expect(result).resolves.toMatchObject({ status: "sent" });
        expect(states.at(-1)).toBe("delivered");
      } else {
        await expect(result).rejects.toThrow("controlled recipient refusal");
        expect(states).not.toContain("delivered");
      }
      expect(accepted).toEqual(["Original 1"]);
    },
  );
  it.each(["automatic", "retargeted", "operator-disabled"] as const)(
    "source-prep once-trigger late ACK: %s",
    async (edit) => {
      const storePath = path.join(fixtures.tmpDir(), "cron", "jobs.json");
      const startedAt = Date.now();
      Object.assign(job, {
        agentId: "main",
        enabled: true,
        deleteAfterRun: false,
        schedule: { kind: "every", everyMs: 86_400_000, anchorMs: startedAt - 1000 },
        trigger: { script: "return { fire: true };", once: true },
        delivery: { mode: "announce", channel: "matrix", to: "!room:example", bestEffort: true },
        state: { runningAtMs: startedAt },
      });
      delete job.failureAlert;
      await saveCronStore(storePath, { version: 1, jobs: [job] });
      const handle = claimCronRunReceiptForTest(storePath, job, startedAt);
      job.state.runningReceiptId = handle.receiptId;
      await saveCronStore(storePath, { version: 1, jobs: [job] }, { stateOnly: true });
      const captured = structuredClone(job);
      const fence = receiptFence(handle);
      const marker = markCronJobActive(job.id, { agentId: "main" });
      const channel = register(
        4,
        () => new PlatformMessageNotDispatchedError("connect ECONNREFUSED", { cause: undefined }),
      );
      const deliveryState = {
        status: "not-delivered" as const,
        delivered: false,
        error: "connect ECONNREFUSED",
        failureNotification: { status: "not-requested" as const },
      };
      const evaluateCronTrigger = vi.fn(async () => ({ kind: "evaluated" as const, fire: true }));
      const runIsolatedAgentJob = vi.fn(async () => {
        await expect(
          sendCronAnnouncePayloadStrict({
            deps: {},
            cfg: {},
            agentId: "main",
            jobId: job.id,
            target: { channel: "matrix", to: "!room:example" },
            payload: { text: "Once-trigger result" },
            bestEffort: true,
            abortSignal: new AbortController().signal,
            completion: { job: captured, runStartedAt: startedAt, deliveryAttemptFence: fence },
          }),
        ).rejects.toThrow("connect ECONNREFUSED");
        return { status: "ok" as const, delivered: false, deliveryAttempted: true, deliveryState };
      });
      const { cron, state } = createCronServiceWithStateForTest(
        cronTestDeps({
          storePath,
          cronEnabled: false,
          evaluateCronTrigger,
          runIsolatedAgentJob,
        }),
      );
      try {
        const execution = await withoutWaiting(
          executeJobCore(state, captured, undefined, {
            activeJobMarker: marker,
            deliveryAttemptFence: fence,
          }),
        );
        expect(execution).toMatchObject({ status: "ok", triggerEval: { fired: true } });
        expect(evaluateCronTrigger).toHaveBeenCalledOnce();
        expect(runIsolatedAgentJob).toHaveBeenCalledOnce();
        expect(channel.attempts()).toBe(4);
        if (edit === "retargeted") {
          await cron.update(job.id, {
            delivery: {
              mode: "announce",
              channel: "matrix",
              to: "!new-room:example",
              bestEffort: true,
            },
          });
        } else if (edit === "operator-disabled") {
          await cron.update(job.id, { enabled: false });
        }
        const endedAt = Date.now() + 1;
        await finalizeCompletedCronRunOutcomes(state, [
          {
            job: captured,
            jobId: job.id,
            runReceipt: handle,
            activeJobMarker: marker,
            startedAt,
            endedAt,
            status: "ok",
            triggerEval: execution.triggerEval,
            completionStatus: resolveAdmittedCronCompletionStatus(
              captured,
              "ok",
              deliveryState.status,
            ),
            deliveryState,
          },
        ]);
        const before = await cron.readJob(job.id);
        expect(before).toMatchObject({
          enabled: false,
          state: {
            lastRunAtMs: startedAt,
            lastRunStatus: "ok",
            lastTriggerFireAtMs: endedAt,
            lastDelivered: false,
            lastDeliveryStatus: "not-delivered",
          },
        });
        vi.setSystemTime(Date.now() + 600_001);
        expect(
          await recoverPendingDeliveries({
            cfg: {},
            stateDir: fixtures.tmpDir(),
            deliver: deliverOutboundPayloadsInternal,
            log: { info() {}, warn() {}, error() {} },
          }),
        ).toMatchObject({ recovered: 1, failed: 0 });
        expect(channel.visible).toEqual(["Once-trigger result"]);
        const after = await cron.readJob(job.id);
        expect(after).toMatchObject({
          enabled: false,
          state: {
            lastRunAtMs: startedAt,
            lastRunStatus: "ok",
            lastDelivered: edit === "automatic",
            lastDeliveryStatus: edit === "automatic" ? "delivered" : "not-delivered",
          },
        });
        expect(after?.delivery).toEqual(before?.delivery);
        if (edit === "automatic") {
          const rearmed = await cron.update(job.id, { enabled: true });
          expect(rearmed.enabled).toBe(true);
          expect(rearmed.state.oneShotEnded).toBeUndefined();
          expect(rearmed.state.nextRunAtMs).toBeTypeOf("number");
        }
      } finally {
        clearCronJobActive(job.id, marker);
        cron.stop();
        await cron.waitForIdle();
        delete job.trigger;
      }
    },
  );
});
