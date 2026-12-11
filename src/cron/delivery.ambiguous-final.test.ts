import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChannelMessageAdapterFromOutbound } from "../channels/message/outbound-bridge.js";
import { sendDurableMessageBatchCore } from "../channels/message/runtime.js";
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
import type { CronCompletionDeliveryFence } from "./delivery-attempt-fence.js";
import { sendCronAnnouncePayloadStrict } from "./delivery.js";
import { makeJob } from "./isolated-agent.test-harness.js";
import { buildDirectCronDeliveryIdempotencyKey } from "./isolated-agent/delivery-dispatch-policy.js";
import { createCronExecutionId, DIRECT_CRON_DELIVERY_COMPLETION_RETENTION } from "./run-id.js";
import { cronTestDeps } from "./service.fixture-builders.test-support.js";
import { CronService } from "./service.js";
import { createCronServiceWithStateForTest } from "./service.test-harness.js";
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
    let attempts = 0;
    const outbound: ChannelOutboundAdapter = {
      deliveryMode: "direct",
      sendText: async ({ text, onPlatformSendDispatch, onDeliveryResult }) => {
        await onPlatformSendDispatch?.();
        if (attempts++ < cutOffSends) {
          throw sendError();
        }
        visible.push(text);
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
    return { visible, attempts: () => attempts };
  }

  const job = makeJob({ kind: "agentTurn", message: "Summarize the overnight backups" });
  const onDeliveryReceipt = vi.fn();
  const send = (
    completion: boolean,
    deliveryAttemptFence: CronCompletionDeliveryFence | null = null,
    abortSignal = new AbortController().signal,
  ) =>
    sendCronAnnouncePayloadStrict({
      deps: {},
      cfg: {},
      agentId: "main",
      jobId: job.id,
      target: { channel: "matrix", to: "!room:example" },
      payload: [
        { text: "Internal reasoning", isReasoning: true },
        { text: "Backups finished: 3 of 3 hosts, 41 GB." },
      ],
      abortSignal,
      onDeliveryReceipt,
      ...(completion
        ? {
            completion: {
              job,
              runStartedAt:
                deliveryAttemptFence?.standingGrantAuthority?.handle.startedAtMs ??
                job.state.lastRunAtMs ??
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
    await expect(withoutWaiting(send(true, fence))).resolves.toMatchObject({
      status: "suppressed",
      reason: "adapter_returned_no_identity",
    });
    expect(channel.attempts()).toBe(1);
    expect(channel.visible).toEqual(["Backups finished: 3 of 3 hosts, 41 GB."]);
    expect(onDeliveryReceipt).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ messageId: "sent-1" }),
    );
    expect(await loadPendingDeliveries(fixtures.tmpDir())).toEqual([]);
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
    "successful",
    "startup-before-ack",
    "ack-before-startup",
    "legacy",
    "pruned",
    "newer-pruned",
    "removed",
    "lost-ack-reply",
    "physical-custody",
    "inline-recovery",
  ] as const)("settles only its own live run without replay: %s", async (ordering) => {
    const storePath = path.join(fixtures.tmpDir(), "cron", "jobs.json");
    const otherStore = path.join(fixtures.tmpDir(), "other-cron", "jobs.json");
    const startedAt = Date.now();
    const startup = ordering.includes("startup") || ordering === "legacy";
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
    await saveCronStore(otherStore, { version: 1, jobs: [structuredClone(job)] });
    const otherBefore = await loadCronStore(otherStore);
    const handle = claimCronRunReceiptForTest(storePath, job, startedAt);
    if (startup) {
      job.state.runningReceiptId = handle.receiptId;
      await saveCronStore(storePath, { version: 1, jobs: [job] }, { stateOnly: true });
    }
    if (ordering === "successful") {
      await recordCronRun({
        storeKey: handle.storeKey,
        jobId: job.id,
        runId: `${createCronExecutionId(job.id, startedAt)}:${handle.receiptId}`,
        startedAt,
        endedAt: startedAt + 1,
        status: "failed",
        error: "Execution interrupted",
        detail: {
          kind: "cron-run",
          storeKey: handle.storeKey,
          status: "error",
          delivered: false,
          deliveryStatus: "unknown",
          deliveryError: "Destination unavailable",
        },
      });
    }
    const historyBefore =
      ordering === "successful"
        ? readCronRunRecordsInDatabase(openOpenClawStateDatabase().db, job.id)
        : undefined;
    const fence = receiptFence(handle);
    const foreignStateDir = path.join(fixtures.tmpDir(), "foreign-state");
    if (ordering === "physical-custody") {
      vi.stubEnv("OPENCLAW_STATE_DIR", foreignStateDir);
      await saveCronStore(storePath, { version: 1, jobs: [job] });
      vi.stubEnv("OPENCLAW_STATE_DIR", fixtures.tmpDir());
      fence.beforeAttempt = async () => {
        vi.stubEnv("OPENCLAW_STATE_DIR", foreignStateDir);
      };
    }
    const channel = register(
      legacy ? 1 : 4,
      () => new PlatformMessageNotDispatchedError("connect ECONNREFUSED", { cause: undefined }),
    );
    if (legacy) {
      expect(
        await withoutWaiting(
          sendDurableMessageBatchCore({
            cfg: {},
            channel: "matrix",
            to: "!room:example",
            session: { agentId: "main" },
            payloads: [{ text: "Backups finished: 3 of 3 hosts, 41 GB." }],
            deliveryIntentId: buildDirectCronDeliveryIdempotencyKey({
              jobId: job.id,
              runStartedAt: startedAt,
              delivery: { channel: "matrix", to: "!room:example" },
            }),
            completionRetention: DIRECT_CRON_DELIVERY_COMPLETION_RETENTION,
            reusePendingDeliveryIntent: true,
            durability: "required",
          }),
        ),
      ).toMatchObject({ status: "failed" });
    } else {
      try {
        await expect(withoutWaiting(send(true, fence))).rejects.toThrow("connect ECONNREFUSED");
      } finally {
        vi.stubEnv("OPENCLAW_STATE_DIR", fixtures.tmpDir());
      }
    }
    const [pending] = await loadPendingDeliveries(fixtures.tmpDir());
    expect(pending?.cronRunReceipt).toEqual(
      legacy
        ? undefined
        : {
            receiptId: handle.receiptId,
            storeKey: handle.storeKey,
            jobId: handle.jobId,
            startedAtMs: handle.startedAtMs,
            configRevision: handle.configRevision,
          },
    );
    if (!startup) {
      await finishCronRunReceiptAsync({ handle, status: "error", finishedAtMs: startedAt + 1 });
    }
    if (ordering.endsWith("pruned")) {
      for (let offset = 1; offset <= 65; offset++) {
        const newer = claimCronRunReceiptForTest(storePath, job, startedAt + offset);
        await finishCronRunReceiptAsync({
          handle: newer,
          status: "ok",
          finishedAtMs: startedAt + offset + 1,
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
      if (ordering === "newer-pruned") {
        job.state.lastRunAtMs = startedAt + 1000;
        job.state.lastDeliveryError = "Newer run failed";
        await saveCronStore(storePath, { version: 1, jobs: [job] }, { stateOnly: true });
      }
    } else if (ordering === "removed") {
      await saveCronStore(storePath, { version: 1, jobs: [] });
    }
    const cron = new CronService(cronTestDeps({ storePath }));
    if (!ackFirst) {
      await cron.start();
    }
    try {
      const before = ackFirst ? undefined : await cron.readJob(job.id);
      vi.setSystemTime(Date.now() + 600_001);
      const recover = () =>
        recoverPendingDeliveries({
          cfg: {},
          stateDir: fixtures.tmpDir(),
          deliver: deliverOutboundPayloadsInternal,
          log: { info() {}, warn() {}, error() {} },
        });
      if (ordering === "lost-ack-reply") {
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
      expect(await loadCronStore(otherStore)).toEqual(otherBefore);
      if (ordering === "physical-custody") {
        vi.stubEnv("OPENCLAW_STATE_DIR", foreignStateDir);
        expect((await loadCronStore(storePath)).jobs[0]?.state).toEqual(job.state);
        vi.stubEnv("OPENCLAW_STATE_DIR", fixtures.tmpDir());
      }
      if (historyBefore) {
        expect(readCronRunRecordsInDatabase(openOpenClawStateDatabase().db, job.id)).toEqual(
          historyBefore,
        );
      }
      expect(channel.visible).toEqual(["Backups finished: 3 of 3 hosts, 41 GB."]);
      expect(await loadPendingDeliveries(fixtures.tmpDir())).toEqual([]);
      expect((await recover()).recovered).toBe(0);
      expect(channel.attempts()).toBe(legacy ? 2 : 5);
    } finally {
      cron.stop();
      await cron.waitForIdle();
    }
  });
  it.each([
    "normal-finalization",
    "retargeted",
    "retargeted-before-finalization",
    "retargeted-adopted-before-finalization",
    "retargeted-adopted-startup",
  ] as const)("retains confirmed live delivery only for the admitted job: %s", async (ordering) => {
    const storePath = path.join(fixtures.tmpDir(), "cron", "jobs.json");
    const startedAt = Date.now();
    const normalFinalization = ordering !== "retargeted";
    job.agentId = "main";
    job.enabled = normalFinalization;
    job.schedule = { kind: "at", at: new Date(startedAt - 1000).toISOString() };
    job.deleteAfterRun = false;
    job.delivery = { mode: "announce", channel: "matrix", to: "!room:example" };
    job.state = normalFinalization
      ? { runningAtMs: startedAt }
      : {
          lastRunAtMs: startedAt,
          lastRunStatus: "ok",
          lastDelivered: false,
          lastDeliveryStatus: "not-delivered",
          lastDeliveryError: "Destination unavailable",
        };
    await saveCronStore(storePath, { version: 1, jobs: [job] });
    const handle = claimCronRunReceiptForTest(storePath, job, startedAt);
    if (normalFinalization) {
      job.state.runningReceiptId = handle.receiptId;
      await saveCronStore(storePath, { version: 1, jobs: [job] }, { stateOnly: true });
    }
    const captured = structuredClone(job);
    const channel = register(
      4,
      () => new PlatformMessageNotDispatchedError("connect ECONNREFUSED", { cause: undefined }),
    );
    await expect(withoutWaiting(send(true, receiptFence(handle)))).rejects.toThrow(
      "connect ECONNREFUSED",
    );
    const { cron, state } = createCronServiceWithStateForTest(cronTestDeps({ storePath }));
    try {
      if (ordering !== "normal-finalization") {
        if (!normalFinalization) {
          await finishCronRunReceiptAsync({ handle, status: "ok", finishedAtMs: startedAt + 1 });
        }
        await cron.update(job.id, {
          delivery: { mode: "announce", channel: "matrix", to: "!new-room:example" },
        });
      }
      const before = await cron.readJob(job.id);
      expect(before).toBeDefined();
      vi.setSystemTime(Date.now() + 600_001);
      expect(
        await recoverPendingDeliveries({
          cfg: {},
          stateDir: fixtures.tmpDir(),
          deliver: deliverOutboundPayloadsInternal,
          log: { info() {}, warn() {}, error() {} },
        }),
      ).toMatchObject({ recovered: 1, failed: 0 });
      expect(channel.visible).toEqual(["Backups finished: 3 of 3 hosts, 41 GB."]);
      const adopted = ordering.includes("adopted");
      if (adopted) {
        expect(await withoutWaiting(send(true, receiptFence(handle)))).toMatchObject({
          status: "sent",
        });
        expect(channel.visible).toEqual(["Backups finished: 3 of 3 hosts, 41 GB."]);
      }
      if (normalFinalization) {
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
              completionStatus: adopted ? "succeeded" : "failed",
              deliveryState: {
                status: adopted ? "delivered" : "not-delivered",
                delivered: adopted,
                error: adopted ? undefined : "connect ECONNREFUSED",
                failureNotification: { status: "not-requested" },
              },
            },
          ]);
        }
        expect((await cron.readJob(job.id))?.state).toMatchObject({
          lastRunAtMs: startedAt,
          lastRunStatus: "ok",
        });
        expect((await cron.readJob(job.id))?.state.lastDelivered).toBe(
          adopted ? undefined : ordering === "normal-finalization",
        );
        expect((await cron.readJob(job.id))?.state.lastDeliveryStatus).toBe(
          adopted ? undefined : ordering === "normal-finalization" ? "delivered" : "not-delivered",
        );
        if (adopted) {
          const history = readCronRunRecordsInDatabase(openOpenClawStateDatabase().db, job.id);
          expect(history).toHaveLength(1);
          expect(history[0]).toMatchObject({
            status: "succeeded",
            detail: { delivered: true, deliveryStatus: "delivered" },
          });
        }
        expect((await cron.readJob(job.id))?.state.lastDeliveryError).toBe(
          ordering === "normal-finalization" || adopted ? undefined : "connect ECONNREFUSED",
        );
        expect((await cron.readJob(job.id))?.enabled).toBe(false);
        expect((await cron.readJob(job.id))?.state.oneShotEnded).toBe(true);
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
});
