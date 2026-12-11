import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChannelMessageAdapterFromOutbound } from "../channels/message/outbound-bridge.js";
import { sendDurableMessageBatchCore } from "../channels/message/runtime.js";
import type { ChannelPlugin } from "../channels/plugins/types.plugin.js";
import type { ChannelOutboundAdapter } from "../channels/plugins/types.public.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import {
  PlatformMessageNotDispatchedError,
  type OutboundDeliveryResult,
} from "../infra/outbound/deliver-types.js";
import { deliverOutboundPayloadsInternal } from "../infra/outbound/deliver.js";
import { OUTBOUND_DELIVERY_QUEUE_NAME } from "../infra/outbound/delivery-queue-namespaces.js";
import { recoverPendingDeliveries } from "../infra/outbound/delivery-queue-recovery.js";
import { holdAcknowledgementReply } from "../infra/outbound/delivery-queue-worker-reply.test-support.js";
import {
  installDeliveryQueueTmpDirHooks,
  loadPendingDeliveries,
  readQueuedEntry,
} from "../infra/outbound/delivery-queue.test-helpers.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { closeOpenClawAgentDatabasesForTest } from "../state/openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { createOutboundTestPlugin, createTestRegistry } from "../test-utils/channel-plugins.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import type { CronCompletionDeliveryFence } from "./delivery-attempt-fence.js";
import { sendCronAnnouncePayloadStrict } from "./delivery.js";
import { makeJob } from "./isolated-agent.test-harness.js";
import {
  buildDirectCronDeliveryIdempotencyKey,
  readDirectCronDeliveryReceipt,
} from "./isolated-agent/delivery-dispatch-policy.js";
import { cronRunRecordStoreKey } from "./run-history-detail.js";
import { projectCronRunHistoryPage } from "./run-history.js";
import { createCronExecutionId, DIRECT_CRON_DELIVERY_COMPLETION_RETENTION } from "./run-id.js";
import { cronTestDeps } from "./service.fixture-builders.test-support.js";
import { CronService } from "./service.js";
import {
  getCronJobsStoreRevision,
  loadCronStore,
  noteCronJobsStoreCommit,
  saveCronStore,
} from "./store.js";
import { cronStoreKey } from "./store/key.js";
import { recordCronRun } from "./store/run-history.js";
import { readCronRunRecordsInDatabase } from "./store/run-history.kernel.js";
import type { CronRunHistoryWrite } from "./store/run-history.types.js";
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

  it.each([
    ["same topic", "live", "987654", 71, "telegram", false, true],
    ["missing thread live", "live", "987654", undefined, "telegram", false, true],
    ["missing thread recovery", "replay", "987654", undefined, "telegram", false, true],
    ["changed target", "live", "987655", undefined, "telegram", true, false],
    ["wrong channel", "replay", "987654", 71, "matrix", false, false],
    ["wrong chat recovery", "replay", "987655", 71, "telegram", false, false],
    ["wrong thread", "live", "987654", 72, "telegram", false, false],
    ["different topic", "live", "987654:topic:72", undefined, "telegram", false, false],
  ] as const)(
    "uses native topic placement for %s without replay",
    async (_name, mode, chat, thread, channel, mutateTarget, confirmed) => {
      const requestThread = thread === undefined ? undefined : 71;
      const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
        pluginId: "telegram",
        artifactBasename: "api.ts",
      });
      let attempts = 0;
      const outbound: ChannelOutboundAdapter = {
        deliveryMode: "direct",
        sendText: async ({ onPlatformSendDispatch, onDeliveryResult }) => {
          if (mode === "replay" && attempts++ < 4) {
            throw new PlatformMessageNotDispatchedError("connect ECONNREFUSED", {
              cause: undefined,
            });
          }
          if (mode === "live") {
            attempts++;
          }
          await onPlatformSendDispatch?.();
          const result: OutboundDeliveryResult = {
            channel,
            messageId: "1",
            target: { kind: "chat", id: chat },
            receipt: {
              sourceResults: [{ channel, messageId: "1" }],
              primaryPlatformMessageId: "1",
              platformMessageIds: ["1"],
              parts: [
                {
                  platformMessageId: "1",
                  kind: "text",
                  index: 0,
                  ...(thread === undefined ? {} : { threadId: String(thread) }),
                },
              ],
              ...(thread === undefined ? {} : { threadId: String(thread) }),
              sentAt: Date.now(),
            },
          };
          if (mutateTarget) {
            await onDeliveryResult?.(result);
            result.target = { kind: "chat", id: "987654" };
          }
          return result;
        },
      };
      const plugin = {
        ...telegramPlugin,
        outbound,
        message: createChannelMessageAdapterFromOutbound({ id: "telegram", outbound }),
      };
      setActivePluginRegistry(
        createTestRegistry([{ pluginId: "telegram", source: "test", plugin }]),
      );
      const storePath = path.join(fixtures.tmpDir(), "cron", "jobs.json");
      const startedAt = Date.now();
      job.agentId = "main";
      job.state = {
        lastRunAtMs: startedAt,
        lastRunStatus: "ok",
        lastDelivered: false,
        lastDeliveryStatus: "unknown",
      };
      await saveCronStore(storePath, { version: 1, jobs: [job] });
      const handle = claimCronRunReceiptForTest(storePath, job, startedAt);
      const sendTopic = () =>
        sendCronAnnouncePayloadStrict({
          deps: {},
          cfg: {},
          agentId: "main",
          jobId: job.id,
          target: { channel: "telegram", to: "987654:topic:71", threadId: requestThread },
          payload: { text: "Backups finished." },
          abortSignal: new AbortController().signal,
          completion: { job, runStartedAt: startedAt, deliveryAttemptFence: receiptFence(handle) },
        });
      if (mode === "replay") {
        await expect(withoutWaiting(sendTopic())).rejects.toThrow("connect ECONNREFUSED");
        vi.setSystemTime(Date.now() + 600_001);
        expect(
          await recoverPendingDeliveries({
            cfg: {},
            stateDir: fixtures.tmpDir(),
            deliver: deliverOutboundPayloadsInternal,
            log: { info() {}, warn() {}, error() {} },
          }),
        ).toMatchObject({ recovered: 1, failed: 0 });
      } else if (confirmed) {
        expect(await withoutWaiting(sendTopic())).toMatchObject({ status: "sent" });
      } else {
        await expect(withoutWaiting(sendTopic())).rejects.toThrow("could not be confirmed");
      }
      expect((await loadCronStore(storePath)).jobs[0]?.state.lastDelivered).toBe(confirmed);
      expect(await withoutWaiting(sendTopic())).toMatchObject({
        status: confirmed ? "sent" : "suppressed",
      });
      expect(attempts).toBe(mode === "replay" ? 5 : 1);
      expect(await loadPendingDeliveries(fixtures.tmpDir())).toEqual([]);
    },
  );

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
    "physical-custody",
    "pruned-history",
    "pruned-ack-before-history",
    "scoped-lost-ack-reply",
    "successful",
    "inline-recovery",
    "legacy-pending-before-startup",
    "removed",
    "cancelled",
    "scoped-ack-before-startup",
    "startup-before-ack",
    "incomplete-before-startup",
  ] as const)("settles recovered delivery only for its own live run: %s", async (current) => {
    const storePath = path.join(fixtures.tmpDir(), "cron", "jobs.json");
    const startedAt = Date.now();
    const loseAckReply = current === "scoped-lost-ack-reply";
    const pruned = current.startsWith("pruned-");
    const lateHistory = current.endsWith("ack-before-history");
    const startup = current.includes("startup");
    const ackFirst = current.endsWith("before-startup");
    const incomplete = current.startsWith("incomplete");
    const legacy = current.startsWith("legacy");
    const restoresDelivery =
      current === "physical-custody" ||
      loseAckReply ||
      current === "successful" ||
      current === "inline-recovery" ||
      (startup && !incomplete && !legacy);
    const completedExecution = current === "successful" || lateHistory;
    const executionError = completedExecution
      ? undefined
      : "cron: job interrupted by gateway restart";
    const deliveryError = executionError ?? "Destination unavailable";
    job.agentId = "main";
    job.enabled = false;
    job.delivery = { mode: "announce", channel: "matrix", to: "!room:example" };
    job.state = {
      lastRunAtMs: startedAt,
      lastRunStatus: completedExecution ? "ok" : "error",
      lastStatus: completedExecution ? "ok" : "error",
      lastError: executionError,
      lastDelivered: false,
      lastDeliveryStatus: completedExecution ? "not-delivered" : "unknown",
      lastDeliveryError: deliveryError,
    };
    if (startup) {
      job.state = { runningAtMs: startedAt };
    }
    await saveCronStore(storePath, { version: 1, jobs: [job] });
    const handle = claimCronRunReceiptForTest(storePath, job, startedAt);
    const nativeReceipt = {
      receiptId: handle.receiptId,
      storeKey: handle.storeKey,
      jobId: handle.jobId,
      startedAtMs: handle.startedAtMs,
    };
    if (startup) {
      job.state.runningReceiptId = handle.receiptId;
      await saveCronStore(storePath, { version: 1, jobs: [job] }, { stateOnly: true });
    }
    const otherStore =
      current === "successful" || current.startsWith("scoped-") || pruned
        ? path.join(fixtures.tmpDir(), "other-cron", "jobs.json")
        : undefined;
    if (otherStore) {
      const otherJob = structuredClone(job);
      delete otherJob.state.runningReceiptId;
      await saveCronStore(otherStore, { version: 1, jobs: [otherJob] });
      claimCronRunReceiptForTest(otherStore, otherJob, startedAt);
    }
    const otherBefore = otherStore ? await loadCronStore(otherStore) : undefined;
    const historyDetail = {
      kind: "cron-run",
      storeKey: cronStoreKey(storePath),
      status: completedExecution ? "ok" : "error",
      completionStatus: "failed",
      delivered: false,
      deliveryStatus: completedExecution ? "not-delivered" : "unknown",
      deliveryError,
      runId: "public-request",
      runAtMs: startedAt,
      durationMs: 1,
    };
    const historyWrite: CronRunHistoryWrite = {
      storeKey: cronStoreKey(storePath),
      jobId: job.id,
      runId: `${createCronExecutionId(job.id, startedAt)}:${handle.receiptId}:public-request`,
      agentId: "main",
      startedAt,
      endedAt: startedAt + 1,
      status: "failed",
      error: executionError,
      summary: "Backups finished: 3 of 3 hosts, 41 GB.",
      detail: historyDetail,
    };
    const otherHistoryWrite = otherStore
      ? {
          ...historyWrite,
          storeKey: cronStoreKey(otherStore),
          detail: { ...historyDetail, storeKey: cronStoreKey(otherStore) },
        }
      : undefined;
    const history = () => readCronRunRecordsInDatabase(openOpenClawStateDatabase().db, job.id);
    if (!startup && !lateHistory) {
      await recordCronRun(historyWrite);
    }
    if (otherHistoryWrite) {
      await recordCronRun(otherHistoryWrite);
    }
    const historyBefore = history();
    const fence = receiptFence(handle);
    const foreignStateDir =
      current === "physical-custody" ? path.join(fixtures.tmpDir(), "foreign-state") : undefined;
    if (foreignStateDir) {
      vi.stubEnv("OPENCLAW_STATE_DIR", foreignStateDir);
      await saveCronStore(storePath, { version: 1, jobs: [job] });
      vi.stubEnv("OPENCLAW_STATE_DIR", fixtures.tmpDir());
      fence.beforeAttempt = async () => {
        vi.stubEnv("OPENCLAW_STATE_DIR", foreignStateDir);
      };
    }
    const controller = new AbortController();
    const channel = register(
      legacy ? 1 : 4,
      () => {
        const error = new PlatformMessageNotDispatchedError("connect ECONNREFUSED", {
          cause: undefined,
        });
        if (current === "cancelled") {
          controller.abort(error);
        }
        return error;
      },
      incomplete,
    );
    if (legacy) {
      const result = await withoutWaiting(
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
          signal: controller.signal,
        }),
      );
      expect(result.status).toBe("failed");
    } else {
      try {
        await expect(withoutWaiting(send(true, fence, controller.signal))).rejects.toThrow(
          "connect ECONNREFUSED",
        );
      } finally {
        vi.stubEnv("OPENCLAW_STATE_DIR", fixtures.tmpDir());
      }
    }
    const [pending] = await loadPendingDeliveries(fixtures.tmpDir());
    if (current !== "cancelled") {
      expect(pending?.cronRunReceipt).toEqual(legacy ? undefined : nativeReceipt);
      if (legacy) {
        expect(pending?.transcriptProvenance).toBeUndefined();
      }
    }
    if (!startup) {
      await finishCronRunReceiptAsync({
        handle,
        status: completedExecution ? "ok" : "interrupted",
        finishedAtMs: startedAt + 1,
        error: executionError,
      });
    }
    if (pruned) {
      for (let offset = 1; offset <= 65; offset += 1) {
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
      ).toHaveLength(0);
    }
    if (lateHistory || pruned) {
      job.state.lastRunAtMs = startedAt + 1000;
      job.state.lastDeliveryError = "newer run failed";
      await saveCronStore(storePath, { version: 1, jobs: [job] }, { stateOnly: true });
    } else if (current === "removed") {
      await saveCronStore(storePath, { version: 1, jobs: [] });
    }
    const cron = new CronService(cronTestDeps({ storePath }));
    if (!ackFirst) {
      await cron.start();
    }
    try {
      if (current === "successful") {
        job.state.runningAtMs = startedAt + 1000;
        await saveCronStore(storePath, { version: 1, jobs: [job] }, { stateOnly: true });
      }
      const cachedStores = [
        handle.storeKey,
        ...(otherHistoryWrite ? [otherHistoryWrite.storeKey] : []),
      ];
      for (const storeKey of cachedStores) {
        noteCronJobsStoreCommit(storeKey);
      }
      const before = ackFirst ? undefined : await cron.readJob(job.id);
      const cacheRevisions = cachedStores.map((storeKey) => ({
        storeKey,
        revision: getCronJobsStoreRevision(storeKey),
      }));
      vi.setSystemTime(Date.now() + 600_001);
      const recover = () =>
        recoverPendingDeliveries({
          cfg: {},
          stateDir: fixtures.tmpDir(),
          deliver: deliverOutboundPayloadsInternal,
          log: { info() {}, warn() {}, error() {} },
        });
      let recovered: Awaited<ReturnType<typeof recoverPendingDeliveries>> | undefined;
      if (loseAckReply) {
        if (!pending) {
          throw new Error("Expected the native pending delivery");
        }
        const reply = holdAcknowledgementReply(pending.id);
        const recovery = recover();
        try {
          await reply.held;
          await reply.lose();
          recovered = await recovery;
          expect(reply.attempts()).toBe(1);
          expect(recovered.failed).toBe(1);
        } finally {
          reply.restore();
          reply.release();
        }
      } else if (current === "inline-recovery") {
        const result = await withoutWaiting(
          send(true, {
            ...fence,
            beforeAttempt: async () => {
              recovered = await recover();
            },
          }),
        );
        expect(result).toEqual({ status: "sent", payloads: [] });
      } else {
        recovered = await recover();
      }
      expect(recovered?.recovered).toBe(current === "cancelled" || loseAckReply ? 0 : 1);
      expect(
        cacheRevisions
          .filter(({ storeKey, revision }) => getCronJobsStoreRevision(storeKey) !== revision)
          .map(({ storeKey }) => storeKey),
        "confirmed ACK invalidates only its committed partition; uncertain replies invalidate conservatively",
      ).toEqual(
        loseAckReply ? cachedStores : restoresDelivery && !ackFirst ? [handle.storeKey] : [],
      );
      expect(channel.visible).toEqual(
        current === "cancelled" ? [] : ["Backups finished: 3 of 3 hosts, 41 GB."],
      );
      expect(await loadPendingDeliveries(fixtures.tmpDir())).toEqual([]);
      if (legacy && ackFirst) {
        const attempts = channel.attempts();
        expect(await withoutWaiting(send(true, fence))).toMatchObject({
          status: "suppressed",
          reason: "adapter_returned_no_identity",
        });
        expect(channel.attempts()).toBe(attempts);
      }
      if (ackFirst && pending) {
        const expectedReceipt = incomplete || legacy ? undefined : nativeReceipt;
        expect(
          (await readDirectCronDeliveryReceipt(pending.id, OUTBOUND_DELIVERY_QUEUE_NAME))
            .cronRunReceipt,
        ).toEqual(expectedReceipt);
        await closeStateDatabaseForTest();
        expect(readQueuedEntry(fixtures.tmpDir(), pending.id).cronRunReceipt).toEqual(
          expectedReceipt,
        );
      }
      if (ackFirst) {
        await cron.start();
      }
      if (lateHistory) {
        await recordCronRun(historyWrite);
      }
      const after = await cron.readJob(job.id);
      if (restoresDelivery) {
        expect(after?.state).toMatchObject({
          lastRunAtMs: startedAt,
          lastRunStatus: completedExecution ? "ok" : "error",
          lastDelivered: true,
          lastDeliveryStatus: "delivered",
        });
        expect(after?.enabled).toBe(false);
        expect(after?.state.lastError).toBe(executionError);
        expect(after?.state.lastDeliveryError).toBeUndefined();
        expect((await loadCronStore(storePath)).jobs[0]?.state).toEqual(after?.state);
      } else if (startup) {
        expect(after?.state).toMatchObject({ lastDelivered: false, lastDeliveryStatus: "unknown" });
      } else {
        expect(after).toEqual(before);
      }
      if (otherStore) {
        expect(await loadCronStore(otherStore)).toEqual(otherBefore);
      }
      if (foreignStateDir) {
        vi.stubEnv("OPENCLAW_STATE_DIR", foreignStateDir);
        try {
          expect((await loadCronStore(storePath)).jobs[0]?.state).toEqual(job.state);
          expect(await loadPendingDeliveries(foreignStateDir)).toEqual([]);
        } finally {
          vi.stubEnv("OPENCLAW_STATE_DIR", fixtures.tmpDir());
        }
      }
      if (current === "successful") {
        expect(after?.state.runningAtMs).toBe(startedAt + 1000);
      }
      const delivered = !incomplete && !legacy && current !== "cancelled";
      const records = history();
      expect(records).toHaveLength(otherStore ? 2 : 1);
      const ownHistory = records.filter(
        (row) => cronRunRecordStoreKey(row) === historyWrite.storeKey,
      );
      expect(ownHistory).toHaveLength(1);
      const [entry] = projectCronRunHistoryPage(ownHistory, {
        storeKey: historyWrite.storeKey,
      }).entries;
      expect(entry).toMatchObject({
        status: completedExecution ? "ok" : "error",
        completionStatus: completedExecution && delivered ? "succeeded" : "failed",
        error: executionError,
        delivered,
        deliveryStatus: delivered ? "delivered" : historyDetail.deliveryStatus,
        deliveryError: delivered ? undefined : deliveryError,
      });
      expect(ownHistory[0]).toMatchObject({
        status: completedExecution && delivered ? "succeeded" : "failed",
        error: executionError,
      });
      const confirmedDetail = {
        ...historyDetail,
        completionStatus: completedExecution ? "succeeded" : "failed",
        delivered: true,
        deliveryStatus: "delivered",
        deliveryError: undefined,
      };
      for (const previous of historyBefore) {
        const updated = records.find((row) => row.id === previous.id);
        const own = cronRunRecordStoreKey(previous) === historyWrite.storeKey;
        expect(updated).toEqual({
          ...previous,
          status: delivered && own && completedExecution ? "succeeded" : previous.status,
          detail: delivered && own ? confirmedDetail : previous.detail,
        });
      }
      if (current === "successful") {
        const attempts = channel.attempts();
        expect(await withoutWaiting(send(true, fence))).toMatchObject({ status: "sent" });
        expect((await recover()).recovered).toBe(0);
        expect(channel.attempts()).toBe(attempts);
      }
    } finally {
      cron.stop();
      await cron.waitForIdle();
    }
  });
});
