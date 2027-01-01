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
  createRecoveryLog,
  installDeliveryQueueTmpDirHooks,
  loadPendingDeliveries,
} from "../infra/outbound/delivery-queue.test-helpers.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { closeOpenClawAgentDatabasesForTest } from "../state/openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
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
import type { CronServiceDeps } from "./service/state.js";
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
  receiptFenceForTest,
} from "./store/run-receipt-store.test-support.js";

function connectionResetAfterWrite() {
  return Object.assign(new Error("Network request for 'sendMessage' failed!"), {
    cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
  });
}

describe("automation results after an ambiguous transport failure", () => {
  const fixtures = installDeliveryQueueTmpDirHooks();
  let storePath: string;
  let job: ReturnType<typeof makeJob>;
  beforeEach(() => {
    storePath = path.join(fixtures.tmpDir(), "cron", "jobs.json");
    job = makeJob({ kind: "agentTurn", message: "Summarize the overnight backups" });
    job.agentId = "main";
    job.deleteAfterRun = false;
    job.delivery = { mode: "announce", channel: "matrix", to: "!room:example" };
    onDeliveryReceipt.mockClear();
    onDeliveryState.mockClear();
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

  const readHistory = () => readCronRunRecordsInDatabase(openOpenClawStateDatabase().db, job.id);
  const onDeliveryReceipt = vi.fn();
  const onDeliveryState = vi.fn();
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
      onDeliveryState,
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

  function connectionRefused() {
    return new PlatformMessageNotDispatchedError("connect ECONNREFUSED", { cause: undefined });
  }

  async function saveAndClaimRun(startedAt: number) {
    await saveCronStore(storePath, { version: 1, jobs: [job] });
    const handle = claimCronRunReceiptForTest(storePath, job, startedAt);
    if (job.state.runningAtMs !== undefined) {
      job.state.runningReceiptId = handle.receiptId;
      await saveCronStore(storePath, { version: 1, jobs: [job] }, { stateOnly: true });
    }
    return handle;
  }

  const failedDelivery = {
    status: "not-delivered",
    delivered: false,
    error: "connect ECONNREFUSED",
    failureNotification: { status: "not-requested" },
  } as const;

  function recover() {
    return recoverPendingDeliveries({
      cfg: {},
      stateDir: fixtures.tmpDir(),
      deliver: deliverOutboundPayloadsInternal,
      log: createRecoveryLog(),
    });
  }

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
    const fence = receiptFenceForTest(claimCronRunReceiptForTest(storePath, job, 1000));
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

  it("delivers a failure alert only once across direct retries and queue recovery", async () => {
    const channel = register(1, connectionRefused);
    const [initial] = await Promise.allSettled([withoutWaiting(send(false))]);
    vi.setSystemTime(Date.now() + 600_001);
    expect(await recover()).toMatchObject({ recovered: 1, failed: 0 });
    expect(channel.visible).toEqual(["Backups finished: 3 of 3 hosts, 41 GB."]);
    expect(initial).toMatchObject({
      status: "rejected",
      reason: { message: "connect ECONNREFUSED" },
    });
    expect(onDeliveryState).toHaveBeenLastCalledWith("unknown");
    expect(channel.attempts()).toBe(2);
    expect(await loadPendingDeliveries(fixtures.tmpDir())).toEqual([]);
  });

  it("keeps every retry of a send that provably never left", async () => {
    const channel = register(3, connectionRefused);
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
    const otherStore = path.join(fixtures.tmpDir(), "other-cron", "jobs.json");
    const startedAt = Date.now();
    const startup = ordering.includes("startup") || ordering === "legacy";
    const combined = ordering === "startup-before-ack";
    const legacy = ordering === "legacy";
    const ackFirst = ordering === "ack-before-startup" || legacy;
    job.enabled = false;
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
    if (combined) {
      await saveCronStore(otherStore, { version: 1, jobs: [structuredClone(job)] });
    }
    const otherBefore = combined ? await loadCronStore(otherStore) : undefined;
    const handle = await saveAndClaimRun(startedAt);
    openOpenClawStateDatabase()
      .db.prepare("UPDATE cron_run_receipts SET delivery_attempt_state = ? WHERE receipt_id = ?")
      .run(legacy ? "unknown" : "started", handle.receiptId);
    const fence = receiptFenceForTest(handle);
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
    const channel = register(4, connectionRefused);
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
      const historyBefore = readHistory();
      if (combined) {
        expect(historyBefore).toMatchObject([{ status: "failed" }]);
        await pruneReceipt();
        expect((await cron.readJob(job.id))?.state.lastDeliveryStatus).toBe("unknown");
      }
      if (ordering === "inline-recovery") {
        expect(before?.state.lastDeliveryStatus).toBe("unknown");
      }
      vi.setSystemTime(Date.now() + 600_001);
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
      expect(readHistory()).toEqual(historyBefore);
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
    "retargeted-adopted-before-finalization",
    "retargeted-adopted-startup",
    "operator-disabled-at",
    "retargeted-live-before-finalization",
  ] as const)("retains confirmed live delivery only for the admitted job: %s", async (ordering) => {
    const startedAt = Date.now();
    const disabled = ordering === "operator-disabled-at";
    const live = ordering === "retargeted-live-before-finalization";
    job.schedule = disabled
      ? { kind: "at", at: new Date(startedAt - 1000).toISOString() }
      : { kind: "every", everyMs: 86_400_000, anchorMs: startedAt };
    job.state = {
      lastRunAtMs: startedAt - 86_400_000,
      lastRunStatus: "ok",
      lastDelivered: true,
      lastDeliveryStatus: "delivered",
      lastDurationMs: 111,
      runningAtMs: startedAt,
    };
    const handle = await saveAndClaimRun(startedAt);
    const captured = structuredClone(job);
    const channel = register(live ? 0 : 4, connectionRefused);
    if (live) {
      expect(await send(true, receiptFenceForTest(handle))).toMatchObject({ status: "sent" });
    } else {
      await expect(withoutWaiting(send(true, receiptFenceForTest(handle)))).rejects.toThrow(
        "connect ECONNREFUSED",
      );
    }
    const { cron, state } = createCronServiceWithStateForTest(cronTestDeps({ storePath }));
    try {
      await cron.update(
        job.id,
        disabled
          ? { enabled: false }
          : {
              delivery: { mode: "announce", channel: "matrix", to: "!new-room:example" },
            },
      );
      const before = await cron.readJob(job.id);
      expect(before?.state).toMatchObject({
        lastRunAtMs: startedAt - 86_400_000,
        lastDelivered: true,
        lastDeliveryStatus: "delivered",
      });
      if (!live) {
        vi.setSystemTime(Date.now() + 600_001);
        expect(await recover()).toMatchObject({ recovered: 1, failed: 0 });
        expect(channel.visible).toEqual(["Backups finished: 3 of 3 hosts, 41 GB."]);
        expect(await withoutWaiting(send(true, receiptFenceForTest(handle)))).toMatchObject({
          status: "sent",
        });
      }
      expect(channel.visible).toEqual(["Backups finished: 3 of 3 hosts, 41 GB."]);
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
      expect(readHistory()).toMatchObject([
        {
          status: "succeeded",
          detail: { delivered: true, deliveryStatus: "delivered" },
        },
      ]);
      expect(current?.state.lastDeliveryError).toBeUndefined();
      expect(current?.enabled).toBe(!disabled);
      expect(current?.state.oneShotEnded).toBe(disabled ? true : undefined);
      expect(await loadPendingDeliveries(fixtures.tmpDir())).toEqual([]);
    } finally {
      cron.stop();
      await cron.waitForIdle();
    }
  });
  it.each([true, false])(
    "plans alternate failure alerts from committed delivery proof: ACK=%s",
    async (acknowledged) => {
      const startedAt = Date.now();
      job.schedule = { kind: "at", at: new Date(startedAt - 1000).toISOString() };
      job.deleteAfterRun = true;
      job.failureAlert = { channel: "matrix", to: "!alerts:example", after: 1, cooldownMs: 0 };
      job.state = { runningAtMs: startedAt };
      const handle = await saveAndClaimRun(startedAt);
      const captured = structuredClone(job);
      const channel = register(4, connectionRefused);
      await expect(withoutWaiting(send(true, receiptFenceForTest(handle)))).rejects.toThrow(
        "connect ECONNREFUSED",
      );
      vi.setSystemTime(Date.now() + 600_001);
      if (acknowledged) {
        expect(await recover()).toMatchObject({ recovered: 1, failed: 0 });
      }
      const committedAtDispatch: Array<{ deliveryStatus: unknown; notificationStatus: unknown }> =
        [];
      const sendCronFailureAlert = vi.fn<NonNullable<CronServiceDeps["sendCronFailureAlert"]>>(
        async (alert) => {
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
        },
      );
      const { cron, state } = createCronServiceWithStateForTest(
        cronTestDeps({ storePath, cronEnabled: false, sendCronFailureAlert }),
      );
      const observer = vi.spyOn(notificationStore, "runPostPersistCronNotifications");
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
            deliveryState: failedDelivery,
          },
        ]);
        expect(observer).toHaveBeenCalled();
        await Promise.all(observer.mock.results.map(({ value }) => value));
        await Promise.all(sendCronFailureAlert.mock.results.map(({ value }) => value));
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
        expect(readHistory()).toMatchObject([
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
          queued: observer.mock.calls.flatMap(
            ([, notices]) => notices?.map(({ kind }) => kind) ?? [],
          ),
          dispatched: channel.routed.filter((message) => message.to === "!alerts:example"),
          committedAtDispatch,
        }).toEqual(
          acknowledged
            ? { queued: [], dispatched: [], committedAtDispatch: [] }
            : {
                queued: ["failure-alert"],
                dispatched: [
                  {
                    to: "!alerts:example",
                    text: expect.stringContaining(
                      "finished, but OpenClaw couldn’t deliver the result.",
                    ),
                  },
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
      const startedAt = Date.now();
      Object.assign(job, {
        schedule: { kind: "every", everyMs: 86_400_000, anchorMs: startedAt - 1000 },
        trigger: { script: "return { fire: true };", once: true },
        delivery: { mode: "announce", channel: "matrix", to: "!room:example", bestEffort: true },
        state: { runningAtMs: startedAt },
      });
      const handle = await saveAndClaimRun(startedAt);
      const captured = structuredClone(job);
      const fence = receiptFenceForTest(handle);
      const marker = markCronJobActive(job.id, { agentId: "main" });
      const channel = register(4, connectionRefused);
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
        return {
          status: "ok" as const,
          delivered: false,
          deliveryAttempted: true,
          deliveryState: failedDelivery,
        };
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
              failedDelivery.status,
            ),
            deliveryState: failedDelivery,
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
        expect(await recover()).toMatchObject({ recovered: 1, failed: 0 });
        expect(channel.visible).toEqual(["Once-trigger result"]);
        const after = await cron.readJob(job.id);
        expect(after?.enabled).toBe(false);
        expect(after?.delivery).toEqual(before?.delivery);
        expect(await loadPendingDeliveries(fixtures.tmpDir())).toEqual([]);
        if (edit === "automatic") {
          expect(after?.state).toMatchObject({
            lastRunAtMs: startedAt,
            lastRunStatus: "ok",
            lastDelivered: true,
            lastDeliveryStatus: "delivered",
          });
          const rearmed = await cron.update(job.id, { enabled: true });
          expect(rearmed.enabled).toBe(true);
          expect(rearmed.state.oneShotEnded).toBeUndefined();
          expect(rearmed.state.nextRunAtMs).toBeTypeOf("number");
        } else {
          expect(after?.state).toEqual(before?.state);
        }
      } finally {
        clearCronJobActive(job.id, marker);
        cron.stop();
        await cron.waitForIdle();
      }
    },
  );

  it("preserves Slack workspace qualification on confirmed Enterprise announcement receipts", async () => {
    const { createMessageReceiptFromOutboundResults, listMessageReceiptSourceTargets } =
      await import("../channels/message/receipt.js");
    const { captureDeliveryPlacementEvidence, deliveryPlacementMatchesContext } =
      await import("../infra/outbound/delivery-placement-evidence.js");
    let seq = 0;
    const outbound: ChannelOutboundAdapter = {
      deliveryMode: "direct",
      sendText: async ({ accountId, to, onPlatformSendDispatch }) => {
        await onPlatformSendDispatch?.();
        seq += 1;
        const messageId = `1700.${seq}`;
        const isEnterpriseChannel = accountId === "enterprise" && to === "team:T123:channel:D789";
        const isEnterpriseUser = accountId === "enterprise" && to === "team:T123:user:U456";
        const receipt = createMessageReceiptFromOutboundResults({
          results: [
            {
              channel: "slack",
              messageId,
              channelId: "D789",
              ...(isEnterpriseChannel || isEnterpriseUser
                ? { meta: { qualifiedTarget: "team:T123:channel:D789" } }
                : {}),
            },
          ],
          kind: "text",
        });
        const deliveryResult = {
          channel: "slack",
          messageId,
          target: {
            kind: "channel" as const,
            id: "D789",
          },
          receipt,
        };
        if (isEnterpriseChannel || isEnterpriseUser) {
          expect(listMessageReceiptSourceTargets(deliveryResult)).toEqual(["D789"]);
          const placement = captureDeliveryPlacementEvidence(deliveryResult, "slack");
          expect(placement.targets).toEqual(["D789"]);
          expect(deliveryPlacementMatchesContext(placement, { channel: "slack", to: "D789" })).toBe(
            true,
          );
        }
        return deliveryResult;
      },
    };
    const message = createChannelMessageAdapterFromOutbound({ id: "slack", outbound });
    const plugin = { ...createOutboundTestPlugin({ id: "slack", outbound }), message };
    setActivePluginRegistry(createTestRegistry([{ pluginId: "slack", source: "test", plugin }]));

    const enterpriseDirectReceipts: Array<{
      channel: string;
      to?: string;
      accountId?: string;
      messageId?: string;
    }> = [];
    await sendCronAnnouncePayloadStrict({
      deps: {},
      cfg: {},
      agentId: "main",
      jobId: job.id,
      target: { channel: "slack", accountId: "enterprise", to: "team:T123:channel:D789" },
      payload: { text: "Enterprise briefing ready." },
      bestEffort: true,
      abortSignal: new AbortController().signal,
      onDeliveryReceipt: (receipt) => enterpriseDirectReceipts.push(receipt),
    }).catch(() => undefined);
    expect(enterpriseDirectReceipts).toEqual([
      {
        channel: "slack",
        to: "team:T123:channel:D789",
        accountId: "enterprise",
        threadId: undefined,
        messageId: "1700.1",
      },
    ]);

    const enterpriseUserReceipts: Array<{
      channel: string;
      to?: string;
      accountId?: string;
      messageId?: string;
    }> = [];
    await sendCronAnnouncePayloadStrict({
      deps: {},
      cfg: {},
      agentId: "main",
      jobId: job.id,
      target: { channel: "slack", accountId: "enterprise", to: "team:T123:user:U456" },
      payload: { text: "Enterprise user DM briefing ready." },
      bestEffort: true,
      abortSignal: new AbortController().signal,
      onDeliveryReceipt: (receipt) => enterpriseUserReceipts.push(receipt),
    }).catch(() => undefined);
    expect(enterpriseUserReceipts).toEqual([
      {
        channel: "slack",
        to: "team:T123:channel:D789",
        accountId: "enterprise",
        threadId: undefined,
        messageId: "1700.2",
      },
    ]);

    const workspaceReceipts: Array<{
      channel: string;
      to?: string;
      accountId?: string;
      messageId?: string;
    }> = [];
    const workspaceResult = await sendCronAnnouncePayloadStrict({
      deps: {},
      cfg: {},
      agentId: "main",
      jobId: job.id,
      target: { channel: "slack", accountId: "work", to: "D789" },
      payload: { text: "Workspace briefing ready." },
      abortSignal: new AbortController().signal,
      onDeliveryReceipt: (receipt) => workspaceReceipts.push(receipt),
    });
    expect(workspaceResult.status).toBe("sent");
    expect(workspaceReceipts).toEqual([
      {
        channel: "slack",
        to: "D789",
        accountId: "work",
        threadId: undefined,
        messageId: "1700.3",
      },
    ]);
  });
});
