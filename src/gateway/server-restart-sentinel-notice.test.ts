import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ChannelMessageAdapterShape,
  ChannelMessageDurableFinalAdapter,
} from "../channels/message/types.js";
import type { ChannelOutboundAdapter } from "../channels/plugins/types.public.js";
import { resetConfigRuntimeState, setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import { captureDeliveryQueueStateContext } from "../infra/delivery-queue-sqlite.js";
import {
  getDeliveryQueueEntryStatus,
  seedDeliveryQueueEntry,
} from "../infra/delivery-queue-sqlite.test-support.js";
import { runOutboundDeliveryInternal } from "../infra/outbound/deliver-queue.js";
import { PlatformMessageNotDispatchedError } from "../infra/outbound/deliver-types.js";
import { attachOutboundDeliveryCommitHook } from "../infra/outbound/delivery-commit-hooks.js";
import { OUTBOUND_DELIVERY_QUEUE_NAME } from "../infra/outbound/delivery-queue-media-staging.js";
import * as queue from "../infra/outbound/delivery-queue-storage.js";
import * as runs from "../infra/update-run-ledger.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import * as admission from "../process/gateway-work-admission.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import * as stateDb from "../state/openclaw-state-db.js";
import { claimOpenClawStateOwnership } from "../state/openclaw-state-ownership-operations.js";
import { createOutboundTestPlugin, createTestRegistry } from "../test-utils/channel-plugins.js";
import { captureEnv, setTestEnvValue } from "../test-utils/env.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import { normalizeSessionDeliveryState } from "../utils/delivery-context.shared.js";
import { createRequestGate } from "./server-methods.request-gate.test-support.js";

const {
  sendDurableMessageBatch: sendBatch,
  recoveryDeliver: recover,
  hookRunner: hooks,
  ...mocks
} = vi.hoisted(() => ({
  sendDurableMessageBatch: vi.fn(),
  recoveryDeliver: vi.fn(),
  resolveOutboundChannelMessageAdapter: vi.fn<() => ChannelMessageAdapterShape | undefined>(),
  sleep: vi.fn(async () => {}),
  hookRunner: {
    hasHooks: vi.fn((name?: string) => name === "message_sent"),
    runMessageSending: vi.fn(async () => undefined),
    runMessageSent: vi.fn(async () => undefined),
  },
}));

// mock-isolation: Keep real queue ownership while replacing external transport.
vi.mock("../channels/message/runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../channels/message/runtime.js")>()),
  sendDurableMessageBatchCore: sendBatch,
}));

// mock-isolation: Control recovery outcomes without sending external messages.
vi.mock("../infra/outbound/deliver.js", () => ({
  deliverOutboundPayloadsInternal: recover,
}));

vi.mock("../infra/outbound/channel-resolution.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/outbound/channel-resolution.js")>()),
  resolveOutboundChannelMessageAdapter: mocks.resolveOutboundChannelMessageAdapter,
}));

vi.mock("../utils/sleep.js", () => ({ sleep: mocks.sleep }));
// mock-isolation: Observe test hooks without invoking installed plugin hooks.
vi.mock("../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: () => hooks,
}));

const { deliverRestartSentinelNotice, enqueueRestartSentinelNotice, sendGatewayLifecycleNotice } =
  await import("./server-restart-sentinel-notice.js");

type DeliveryRequest = {
  deliveryQueueId?: string;
  deliveryQueueStateDir?: string;
  onMessageSentEvent?: (
    event: { success: boolean; content: string; messageId?: string },
    sourceIndex: number,
  ) => void;
};

const noticeRequest = (channel = "whatsapp", to = "+15550002") => ({
  cfg: {},
  channel,
  to,
  message: "restart complete",
  sessionKey: "agent:main:main",
  revision: 123,
});
function useMatrixPlugin(sendText: ChannelOutboundAdapter["sendText"]) {
  const id = "matrix";
  setActivePluginRegistry(
    createTestRegistry([
      {
        pluginId: id,
        source: "test",
        plugin: createOutboundTestPlugin({ id, outbound: { deliveryMode: "direct", sendText } }),
      },
    ]),
  );
}
async function useRealDelivery() {
  const { sendDurableMessageBatchCore } = await import("../channels/message/send.js");
  sendBatch.mockImplementation(sendDurableMessageBatchCore);
  recover.mockImplementation(runOutboundDeliveryInternal);
}
function capturedCustody(stateDir: string, owner: string) {
  setTestEnvValue("OPENCLAW_SUPERVISOR_MODE", "external");
  claimOpenClawStateOwnership(owner, { env: process.env });
  return captureDeliveryQueueStateContext(stateDir);
}
const notDispatched = (retryable: boolean) =>
  new PlatformMessageNotDispatchedError("synthetic transport failure", {
    cause: new Error("not dispatched"),
    retryable,
  });

describe("restart sentinel notice recovery", () => {
  let envSnapshot: ReturnType<typeof captureEnv> | undefined;
  let stateDir = "";
  const tempDirs = useSessionStoreTempDirs(afterAll, "openclaw-restart-notice-");
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    admission.resetGatewayWorkAdmission();
    resetPluginRuntimeStateForTest();
    await stateDb.closeOpenClawStateDatabaseAsync();
    stateDb.closeOpenClawStateDatabaseForTest();
    resetConfigRuntimeState();
    envSnapshot?.restore();
    envSnapshot = undefined;
  });

  beforeEach(() => {
    stateDb.closeOpenClawStateDatabaseForTest();
    stateDir = tempDirs.make();
    envSnapshot = captureEnv(["OPENCLAW_STATE_DIR", "OPENCLAW_SUPERVISOR_MODE"]);
    setTestEnvValue("OPENCLAW_STATE_DIR", stateDir);
    sendBatch.mockReset();
    recover.mockReset();
    mocks.resolveOutboundChannelMessageAdapter.mockReset();
    mocks.sleep.mockClear();
    hooks.hasHooks.mockClear();
    hooks.hasHooks.mockImplementation((name?: string) => name === "message_sent");
    hooks.runMessageSending.mockReset();
    hooks.runMessageSending.mockResolvedValue(undefined);
    hooks.runMessageSent.mockClear();
  });

  async function enqueueNotice(): Promise<string> {
    const queued = await enqueueRestartSentinelNotice(noticeRequest());
    return queued.id;
  }

  async function deliverNotice(queueId: string): Promise<void> {
    await deliverRestartSentinelNotice({
      ...noticeRequest(),
      deps: {},
      summary: "restart summary",
      queueId,
    });
  }

  async function markAttempt(request: unknown): Promise<void> {
    const { deliveryQueueId, deliveryQueueStateDir } = request as DeliveryRequest;
    if (!deliveryQueueId) {
      throw new Error("expected durable delivery queue id");
    }
    await queue.markDeliveryPlatformSendAttemptStarted(deliveryQueueId, deliveryQueueStateDir);
  }

  function queueStatus(queueId: string): string | undefined {
    return getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, queueId, stateDir);
  }

  async function sendLifecycleNotice(deliveryIntentId: string, matrix = false) {
    const { delivered } = await sendGatewayLifecycleNotice({
      cfg: {},
      deps: {},
      channel: matrix ? "matrix" : "whatsapp",
      to: matrix ? "!operator:example" : "+15550002",
      message: "update starting",
      ...(matrix ? {} : { sessionKey: "agent:main:main" }),
      deliveryIntentId,
    });
    return delivered;
  }

  it.each(["owner", "owner-crash", "suppressed", "non-owner", "no-owners", "control-ui"] as const)(
    "sends the four update milestones only to a configured owner (%s)",
    async (destination) => {
      const { createUpdateRunNotifier } = await import("./update-run-notice.runtime.js");
      const permitted = ["owner", "owner-crash", "suppressed"].includes(destination);
      useMatrixPlugin(async () => ({ channel: "matrix", messageId: "notice" }));
      sendBatch.mockImplementation(async (request) => {
        await markAttempt(request);
        return {
          status: destination === "suppressed" ? "suppressed" : "sent",
          results: [{ channel: "matrix", messageId: "notice" }],
        };
      });
      const ownerAllowFrom = destination === "no-owners" ? [] : ["matrix:@owner:example.org"];
      const cfg = { commands: { ownerAllowFrom } };
      setRuntimeConfigSnapshot(cfg);
      const sessionKey = "agent:main:matrix:direct:contact";
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey },
        {
          sessionId: "update-contact",
          updatedAt: 1,
          delivery: normalizeSessionDeliveryState({
            context: {
              channel: "matrix",
              to: permitted ? "@owner:example.org" : "@contact:example.org",
            },
          }),
        },
      );
      let run = runs.createUpdateRun({
        trigger: destination === "control-ui" ? "control-ui" : "chat",
        before: { version: "2026.9.1" },
        target: { version: "2026.9.2" },
        origin: destination === "control-ui" ? {} : { sessionKey },
      });
      const notify = await createUpdateRunNotifier(run, () => cfg, {});
      await notify(run, "ack");
      await notify(run, "ack");
      for (const phase of ["staging", "validating", "activating"] as const) {
        run = runs.recordUpdateRunPhase(run.runId, phase);
        await notify(run, "activating");
      }
      await notify(run, "activating");
      run = runs.recordUpdateRunPhase(run.runId, "verifying");
      run = runs.recordUpdateRunVerification(run.runId, {
        booted: true,
        runningVersion: "2026.9.2",
      });
      const successor = await createUpdateRunNotifier(run, () => cfg, {});
      await successor(run, "verifying");
      await successor(run, "verifying");
      run = runs.finishUpdateRun(run.runId, {
        status: "succeeded",
        after: { version: "2026.9.2" },
      });
      if (destination === "owner-crash") {
        const writes = await import("../infra/update-run-write.async.js");
        const receipt = vi
          .spyOn(writes, "recordUpdateRunVerificationAsync")
          .mockRejectedValueOnce(new Error("Gateway exited before history receipt"));
        try {
          await expect(successor(run, "finished")).rejects.toThrow(
            "Gateway exited before history receipt",
          );
        } finally {
          receipt.mockRestore();
        }
        const unreconciled = runs.getUpdateRun(run.runId)!;
        expect(unreconciled.verification.noticeDelivered).not.toBe(true);
        const recovered = await createUpdateRunNotifier(unreconciled, () => cfg, {});
        expect(await recovered(unreconciled, "finished")).toEqual({
          delivered: false,
          owned: true,
        });
      } else {
        await successor(run, "finished");
      }
      await notify(run, "finished");
      expect(sendBatch).toHaveBeenCalledTimes(permitted ? 4 : 0);
      expect(runs.getUpdateRun(run.runId)?.verification.noticeDelivered).toBe(
        destination === "owner" ? true : permitted ? undefined : false,
      );
      for (const kind of ["ack", "activating", "verifying", "finished"]) {
        const intent = await queue.findDeliveryIntentOwner(`update-run-${kind}:${run.runId}`);
        if (permitted) {
          expect(intent).toMatchObject({ status: "completed" });
        } else {
          expect(intent).toBeNull();
        }
      }
      expect(recover).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "keeps exhausted completion custody without a new send (settlement pending=%s)",
    async (settlementPending) => {
      const { createUpdateRunNotifier } = await import("./update-run-notice.runtime.js");
      const run = runs.createUpdateRun({ trigger: "chat" });
      runs.recordUpdateRunStep(run.runId, { step: "notice:ack", status: "completed" });
      const finished = runs.finishUpdateRun(run.runId, { status: "succeeded" });
      const id = `update-run-finished:${run.runId}`;
      seedDeliveryQueueEntry({
        queueName: OUTBOUND_DELIVERY_QUEUE_NAME,
        stateDir,
        status: "failed",
        entry: {
          id,
          enqueuedAt: Date.now(),
          retryCount: 3,
          ...(settlementPending ? { recoveryState: "settlement_pending" } : {}),
        },
      });
      const notify = await createUpdateRunNotifier(
        finished,
        () => ({}),
        {},
        {
          kind: "none",
          reason: "old route is unavailable",
        },
      );
      expect(await notify(finished, "finished")).toEqual({ delivered: false, owned: true });
      expect(runs.getUpdateRun(run.runId)).toEqual(finished);
      expect(await notify(finished, "finished")).toEqual({ delivered: false, owned: true });
      expect(sendBatch).not.toHaveBeenCalled();
      expect(recover).not.toHaveBeenCalled();
      expect(queueStatus(id)).toBe("failed");
    },
  );

  it.each(["previous", null] as const)(
    "reports a skipped acknowledgement after permanent dispatch rejection for %s",
    async (ownerId) => {
      const { createUpdateRunNotifier } = await import("./update-run-notice.runtime.js");
      await useRealDelivery();
      const cfg = { commands: { ownerAllowFrom: ["matrix:@owner:example.org"] } };
      const deliveryContext = {
        channel: "matrix",
        to: "@owner:example.org",
        accountId: "default",
        threadId: "89",
      };
      const noticeThread = { ...deliveryContext, ownerId };
      const run = runs.createUpdateRun({
        trigger: "chat",
        origin: { deliveryContext, noticeThread },
      });
      let endpoint: string | null = ownerId;
      mocks.resolveOutboundChannelMessageAdapter.mockReturnValue({
        durableFinal: {
          admitDeferredDelivery: () => ({
            status: "allowed",
            prepareDeliveryThreadOwner: () => endpoint,
          }),
        },
      });
      hooks.hasHooks.mockImplementation(
        (name) => name === "message_sending" || name === "message_sent",
      );
      hooks.runMessageSending.mockImplementationOnce(async () => {
        endpoint = "replacement";
        return undefined;
      });
      const attempts: unknown[] = [];
      useMatrixPlugin(async ({ threadOwnerId }) => {
        attempts.push({ threadOwnerId, endpoint });
        throw notDispatched(false);
      });
      const notify = await createUpdateRunNotifier(run, () => cfg, {});
      const expected = { delivered: false, owned: false, skipped: true };
      expect(await notify(run, "ack")).toEqual(expected);
      expect(attempts).toEqual([{ threadOwnerId: ownerId, endpoint: "replacement" }]);
      const id = "update-run-ack:" + run.runId;
      expect(queueStatus(id)).toBe("failed");
      stateDb.closeOpenClawStateDatabaseForTest();
      const persisted = runs.getUpdateRun(run.runId);
      if (!persisted) {
        throw new Error("missing acknowledged update");
      }
      expect(persisted.verification.noticeDelivered).toBeUndefined();
      expect(persisted.steps).toContainEqual(
        expect.objectContaining({
          step: "notice:ack",
          status: "skipped",
          detail: expect.stringContaining("before dispatch"),
        }),
      );
      const again = await createUpdateRunNotifier(persisted, () => cfg, {});
      expect(await again(persisted, "ack")).toEqual(expected);
      expect(sendBatch).toHaveBeenCalledOnce();
      expect(hooks.runMessageSent).toHaveBeenCalledOnce();
    },
  );

  it("keeps the promised completion after recovery rejects a queued acknowledgement", async () => {
    const { createUpdateRunNotifier } = await import("./update-run-notice.runtime.js");
    const { drainPendingDeliveriesCore } =
      await import("../infra/outbound/delivery-queue-recovery.js");
    await useRealDelivery();
    const cfg = { commands: { ownerAllowFrom: ["matrix:@owner:example.org"] } };
    const deliveryContext = {
      channel: "matrix",
      to: "@owner:example.org",
      accountId: "default",
      threadId: "89",
    };
    const run = runs.createUpdateRun({ trigger: "chat", origin: { deliveryContext } });
    const sendText = vi
      .fn()
      .mockRejectedValueOnce(notDispatched(true))
      .mockRejectedValueOnce(notDispatched(false))
      .mockResolvedValue({ channel: "matrix", messageId: "completed" });
    useMatrixPlugin(sendText);
    const id = "update-run-ack:" + run.runId;
    const notify = await createUpdateRunNotifier(run, () => cfg, {});
    expect(await notify(run, "ack")).toEqual({ delivered: false, owned: true });
    expect(queueStatus(id)).toBe("pending");
    expect(runs.getUpdateRun(run.runId)?.steps).toContainEqual(
      expect.objectContaining({ step: "notice:ack", status: "completed" }),
    );
    await drainPendingDeliveriesCore({
      cfg,
      stateDir,
      drainKey: id,
      logLabel: "update acknowledgement",
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      deliver: runOutboundDeliveryInternal,
      selectEntry: (entry) => ({ match: entry.id === id, bypassBackoff: true }),
    });
    expect(queueStatus(id)).toBe("failed");
    stateDb.closeOpenClawStateDatabaseForTest();
    const saved = runs.getUpdateRun(run.runId);
    if (!saved) {
      throw new Error("Missing queued update");
    }
    const successor = await createUpdateRunNotifier(saved, () => cfg, {});
    expect(await successor(saved, "ack")).toEqual({
      delivered: false,
      owned: false,
      skipped: true,
    });
    expect(saved.steps).toContainEqual(
      expect.objectContaining({ step: "notice:ack:delivery", status: "skipped" }),
    );
    expect(saved.steps).toContainEqual(
      expect.objectContaining({ step: "notice:ack", status: "completed" }),
    );
    expect(saved.verification.noticeDelivered).toBeUndefined();
    expect(sendText).toHaveBeenCalledTimes(2);
    const finished = runs.finishUpdateRun(run.runId, { status: "succeeded" });
    expect(await successor(finished, "finished")).toEqual({ delivered: true, owned: true });
    expect(sendText).toHaveBeenCalledTimes(3);
    expect(runs.getUpdateRun(run.runId)?.verification.noticeDelivered).toBe(true);
  });

  it("does not acknowledge an exhausted queue entry", async () => {
    const { createUpdateRunNotifier } = await import("./update-run-notice.runtime.js");
    useMatrixPlugin(async () => ({ channel: "matrix", messageId: "notice" }));
    const cfg = { commands: { ownerAllowFrom: ["matrix:@owner:example.org"] } };
    const run = runs.createUpdateRun({
      trigger: "chat",
      origin: {
        deliveryContext: {
          channel: "matrix",
          to: "@owner:example.org",
          accountId: "default",
        },
      },
    });
    seedDeliveryQueueEntry({
      queueName: OUTBOUND_DELIVERY_QUEUE_NAME,
      stateDir,
      status: "failed",
      entry: { id: `update-run-ack:${run.runId}`, enqueuedAt: Date.now(), retryCount: 3 },
    });
    const notify = await createUpdateRunNotifier(run, () => cfg, {});
    expect(await notify(run, "ack")).toEqual({ delivered: false, owned: false });
    expect(runs.getUpdateRun(run.runId)?.steps).not.toContainEqual(
      expect.objectContaining({ step: "notice:ack", status: "completed" }),
    );
    expect(sendBatch).not.toHaveBeenCalled();
  });

  it.each(["sent", "suppressed", "failed", "throw", "ack-failed"] as const)(
    "reports %s lifecycle delivery without starting inline recovery",
    async (outcome) => {
      const queueId = `update-run-ack:${outcome}`;
      if (outcome === "ack-failed") {
        vi.spyOn(queue, "ackDelivery").mockRejectedValueOnce(
          new Error("queue acknowledgement unavailable"),
        );
      }
      sendBatch.mockImplementationOnce(async () => {
        if (outcome === "throw") {
          throw new Error("transport unavailable");
        }
        return outcome === "failed"
          ? { status: outcome, error: new Error("transport unavailable") }
          : {
              status: outcome === "ack-failed" ? "sent" : outcome,
              results:
                outcome === "suppressed" ? [] : [{ channel: "whatsapp", messageId: "ack-1" }],
            };
      });
      const sent = outcome === "sent" || outcome === "ack-failed";
      await expect(sendLifecycleNotice(queueId)).resolves.toBe(sent);
      expect(sendBatch).toHaveBeenCalledOnce();
      expect(recover).not.toHaveBeenCalled();
      expect(queueStatus(queueId)).toBe(
        outcome === "sent" || outcome === "suppressed" ? "completed" : "pending",
      );
      if (outcome === "ack-failed") {
        expect(await queue.loadPendingDelivery(queueId)).toMatchObject({
          recoveryState: "unknown_after_send",
        });
      }
    },
  );

  it.each(["send", "after-commit"] as const)(
    "bounds a blocked %s while its work owner retains settlement",
    async (phase) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const queueId = `update-run-ack:${phase}-timeout`;
      const gate = createRequestGate();
      const work = new AsyncWorkScope();
      const result = { channel: "whatsapp" as const, messageId: "late-ack" };
      if (phase === "send") {
        sendBatch.mockImplementationOnce(async () => {
          await gate.pause();
          return { status: "sent", results: [result] };
        });
      } else {
        sendBatch.mockResolvedValueOnce({
          status: "sent",
          results: [attachOutboundDeliveryCommitHook(result, gate.pause)],
        });
      }
      let settled = false;
      const send = work
        .track(() => sendLifecycleNotice(queueId))
        .finally(() => {
          settled = true;
        });
      await gate.entered;
      let drained = false;
      let draining: Promise<void> | undefined;
      try {
        if (phase === "after-commit") {
          expect(queueStatus(queueId)).toBe("completed");
        }
        await vi.advanceTimersByTimeAsync(9_999);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await expect(send).resolves.toBe(phase === "after-commit");
        expect(queueStatus(queueId)).toBe(phase === "send" ? "pending" : "completed");
        draining = work.drain().then(() => {
          drained = true;
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(drained).toBe(false);
      } finally {
        gate.release();
        await (draining ?? work.drain());
        if (phase === "send") {
          await vi.waitFor(() => expect(queueStatus(queueId)).toBe("completed"));
        }
      }
      expect(recover).not.toHaveBeenCalled();
    },
  );

  it("finishes a real durable send under the admitted RPC root after restart admission closes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await useRealDelivery();
    const gate = createRequestGate();
    const sendText = vi.fn(async () => {
      await gate.pause();
      return { channel: "matrix" as const, messageId: "ack-during-drain" };
    });
    useMatrixPlugin(sendText);
    const root = admission.tryBeginGatewayRootWorkAdmission("ws:update.run");
    if (!root) {
      throw new Error("expected update RPC root admission");
    }
    const queueId = "update-run-ack:admitted-root";
    const send = root
      .run(async () => {
        admission.markGatewayRestartDraining();
        return await sendLifecycleNotice(queueId, true);
      })
      .finally(root.release);
    try {
      await gate.entered;
      expect(admission.isGatewayWorkAdmissionClosed()).toBe(true);
      expect(admission.tryBeginGatewayRootWorkAdmission("unrelated")).toBeNull();
      expect(admission.getActiveGatewayRootWorkCount()).toBe(1);
      expect(await queue.loadPendingDelivery(queueId)).not.toBeNull();
    } finally {
      gate.release();
    }

    await expect(send).resolves.toBe(true);
    expect(sendText).toHaveBeenCalledOnce();
    expect(await queue.loadPendingDelivery(queueId)).toBeNull();
    expect(queueStatus(queueId)).toBe("completed");
    expect(admission.getActiveGatewayRootWorkCount()).toBe(0);
  });

  it.each(["enqueue", "preparation", "transport"] as const)(
    "retains notice custody through %s when ambient state and supervisor change",
    async (phase) => {
      const context = capturedCustody(stateDir, "notice-custody-fixture");
      const replacement = tempDirs.make();
      const gate = createRequestGate();
      hooks.hasHooks.mockImplementation((name?: string) => name === "message_sending");
      hooks.runMessageSending.mockImplementationOnce(async () => {
        if (phase !== "transport") {
          await gate.pause();
        }
        return undefined;
      });
      const sendText = vi.fn(async () => {
        if (phase === "transport") {
          await gate.pause();
        }
        return { channel: "matrix" as const, messageId: "retained-notice" };
      });
      if (phase !== "enqueue") {
        await useRealDelivery();
        useMatrixPlugin(sendText);
      }
      const queueId = "lifecycle-retained-context";
      const pending = phase === "enqueue" ? enqueueNotice() : sendLifecycleNotice(queueId, true);
      await gate.entered;
      setTestEnvValue("OPENCLAW_STATE_DIR", replacement);
      setTestEnvValue("OPENCLAW_SUPERVISOR_MODE", "");
      gate.release();
      const result = await pending;
      if (phase === "enqueue") {
        if (typeof result !== "string") {
          throw new Error("Expected the queued notice id");
        }
        expect(await queue.loadPendingDelivery(result, undefined, context)).toMatchObject({
          to: "+15550002",
          maxRetries: 45,
          completionRetention: "permanent",
        });
        expect(await queue.loadPendingDelivery(result, replacement)).toBeNull();
        expect(sendBatch).not.toHaveBeenCalled();
      } else {
        expect(result).toBe(true);
        expect(sendText).toHaveBeenCalledOnce();
        expect(await queue.findDeliveryIntentOwner(queueId, undefined, context)).toMatchObject({
          status: "completed",
        });
        expect(await queue.loadPendingDelivery(queueId, replacement)).toBeNull();
      }
    },
  );

  it.each(["retry recovery", "permanent rejection"] as const)(
    "retains explicitly captured restart custody through %s",
    async (outcome) => {
      await useRealDelivery();
      const context = capturedCustody(stateDir, "restart-recovery-fixture");
      const sendText = vi
        .fn()
        .mockRejectedValueOnce(notDispatched(outcome === "retry recovery"))
        .mockResolvedValue({ channel: "matrix", messageId: "recovered-context" });
      useMatrixPlugin(sendText);
      const request = noticeRequest("matrix", "!operator:example");
      const queued = await enqueueRestartSentinelNotice(request, context);
      const replacement = tempDirs.make();
      setTestEnvValue("OPENCLAW_STATE_DIR", replacement);
      setTestEnvValue("OPENCLAW_SUPERVISOR_MODE", "");
      await expect(
        deliverRestartSentinelNotice(
          { ...request, deps: {}, summary: "synthetic restart", queueId: queued.id },
          context,
        ),
      ).resolves.toBe(false);
      expect(sendText).toHaveBeenCalledTimes(outcome === "retry recovery" ? 2 : 1);
      expect(await queue.findDeliveryIntentOwner(queued.id, undefined, context)).toMatchObject({
        status: outcome === "retry recovery" ? "completed" : "failed",
      });
      expect(await queue.loadPendingDelivery(queued.id, replacement)).toBeNull();
    },
  );

  it.each(["original-endpoint", null, "alias-endpoint"] as const)(
    "settles a pinned completion rejected during immediate delivery for %s",
    async (ownerId) => {
      await useRealDelivery();
      const resolvedTo = ownerId === "alias-endpoint" ? "!resolved:example" : undefined;
      const route = {
        channel: "matrix",
        to: resolvedTo ? "#operator:example" : "!operator:example",
        accountId: "work",
        threadId: "89",
      };
      const noticeThread = { ...route, ownerId, resolvedTo };
      const run = runs.createUpdateRun({
        trigger: "chat",
        origin: { deliveryContext: route, noticeThread },
      });
      runs.finishUpdateRun(run.runId, { status: "succeeded" });
      const id = "update-run-finished:" + run.runId;
      let endpoint: string | null = ownerId;
      mocks.resolveOutboundChannelMessageAdapter.mockReturnValue({
        durableFinal: {
          admitDeferredDelivery: () => ({
            status: "allowed",
            prepareDeliveryThreadOwner: () => endpoint,
            ...(resolvedTo ? { resolveNoticeRecipient: async () => resolvedTo } : {}),
          }),
        },
      });
      hooks.hasHooks.mockImplementation(
        (name) => name === "message_sending" || name === "message_sent",
      );
      hooks.runMessageSending.mockImplementationOnce(async () => {
        endpoint = "replacement";
        return undefined;
      });
      const attempts: unknown[] = [];
      useMatrixPlugin(async ({ threadOwnerId, to }) => {
        attempts.push({ threadOwnerId, endpoint, to });
        throw notDispatched(false);
      });
      const request = {
        ...route,
        noticeThread,
        cfg: {},
        deps: {},
        message: "finished",
        deliveryIntentId: id,
      };
      expect(await sendGatewayLifecycleNotice(request)).toEqual({
        delivered: false,
        rejectionReason: expect.stringContaining("before dispatch"),
      });
      expect(attempts).toEqual([
        { threadOwnerId: ownerId, endpoint: "replacement", to: resolvedTo ?? route.to },
      ]);
      expect(queueStatus(id)).toBe("failed");
      expect(hooks.runMessageSent).toHaveBeenCalledOnce();
      stateDb.closeOpenClawStateDatabaseForTest();
      expect(runs.getUpdateRun(run.runId)?.verification.noticeDelivered).toBe(false);
      expect(await sendGatewayLifecycleNotice(request)).toEqual({ delivered: false });
      expect(sendBatch).toHaveBeenCalledOnce();
      expect(hooks.runMessageSent).toHaveBeenCalledOnce();
    },
  );

  it("preserves an uncertain completion when a later part is rejected", async () => {
    const route = { channel: "matrix", to: "!operator:example" };
    const run = runs.createUpdateRun({ trigger: "chat", origin: { deliveryContext: route } });
    runs.finishUpdateRun(run.runId, { status: "succeeded" });
    const id = "update-run-finished:" + run.runId;
    useMatrixPlugin(async () => ({ channel: "matrix", messageId: "partial" }));
    sendBatch.mockResolvedValueOnce({
      status: "partial_failed",
      results: [{ channel: "matrix", messageId: "partial" }],
      sentBeforeError: true,
      error: notDispatched(false),
    });
    expect(await sendLifecycleNotice(id, true)).toBe(false);
    expect(await queue.loadPendingDelivery(id)).toMatchObject({
      recoveryState: "unknown_after_send",
    });
    expect(runs.getUpdateRun(run.runId)?.verification.noticeDelivered).toBeUndefined();
    expect(hooks.runMessageSent).not.toHaveBeenCalled();
  });

  it.each([
    { kind: "restart", owner: "original-endpoint" },
    { kind: "update", owner: null },
  ])("retains the live thread owner through a $kind notice", async ({ kind, owner }) => {
    useMatrixPlugin(async () => ({ channel: "matrix", messageId: "notice" }));
    let endpoint = owner;
    const prepareDeliveryThreadOwner = vi.fn(async () => endpoint);
    const admit = vi.fn<NonNullable<ChannelMessageDurableFinalAdapter["admitDeferredDelivery"]>>(
      () => ({ status: "allowed", prepareDeliveryThreadOwner }),
    );
    mocks.resolveOutboundChannelMessageAdapter.mockReturnValue({
      durableFinal: { admitDeferredDelivery: admit },
    });
    hooks.hasHooks.mockImplementation((name) => name === "message_sending");
    hooks.runMessageSending.mockImplementationOnce(async () => {
      endpoint = "replacement-endpoint";
      return undefined;
    });
    const { captureLifecycleNoticeThread } =
      await import("../infra/outbound/lifecycle-notice-route.js");
    const target = {
      channel: "matrix",
      to: "!operator:example",
      accountId: "work",
      threadId: "89",
    };
    const noticeThread = await captureLifecycleNoticeThread({}, target);
    expect(noticeThread).toEqual({ ...target, ownerId: owner });
    expect(prepareDeliveryThreadOwner).toHaveBeenCalledOnce();
    admit.mockClear();
    prepareDeliveryThreadOwner.mockClear();
    const notice = {
      noticeThread,
      ...noticeRequest(target.channel, target.to),
      ...target,
      deliveryIntentId: "owned-notice",
    };
    const observed: unknown[] = [];
    sendBatch.mockImplementationOnce(
      async (request: DeliveryRequest & { preparedBatch?: unknown }) => {
        const pending = await queue.loadPendingDelivery(notice.deliveryIntentId);
        observed.push(pending?.preparedBatch, request.preparedBatch);
        await markAttempt(request);
        return { status: "sent", results: [{ channel: "matrix", messageId: "notice" }] };
      },
    );
    if (kind === "restart") {
      const queued = await enqueueRestartSentinelNotice(notice);
      await deliverRestartSentinelNotice({
        ...notice,
        deps: {},
        summary: "restart",
        queueId: queued.id,
      });
    } else {
      await sendGatewayLifecycleNotice({ ...notice, deps: {} });
    }
    expect(admit).toHaveBeenCalledExactlyOnceWith({
      cfg: notice.cfg,
      channel: notice.channel,
      to: notice.to,
      accountId: notice.accountId,
      threadId: notice.threadId,
      phase: "live",
    });
    expect(prepareDeliveryThreadOwner).toHaveBeenCalledOnce();
    expect(hooks.runMessageSending).toHaveBeenCalledOnce();
    const expected = { deliveryBindingsApplied: true, deliveryThreadOwnerId: owner };
    expect(observed).toMatchObject([expected, expected]);
  });

  it.each([
    { scenario: "bot changed", saved: "bot-a", current: "bot-b" },
    { scenario: "custom server removed", saved: "custom", current: null },
    { scenario: "custom server added", saved: null, current: "custom" },
    { scenario: "missing capture", saved: undefined, current: null },
    { scenario: "another topic", saved: "bot-a", current: "bot-a", moved: true },
  ])(
    "rejects an unconfirmed notice before queue preparation ($scenario)",
    async ({ saved, current, moved }) => {
      useMatrixPlugin(async () => ({ channel: "matrix", messageId: "notice" }));
      hooks.hasHooks.mockImplementation((name) => name === "message_sending");
      mocks.resolveOutboundChannelMessageAdapter.mockReturnValue({
        durableFinal: {
          admitDeferredDelivery: () => ({
            status: "allowed",
            prepareDeliveryThreadOwner: () => current,
          }),
        },
      });
      const target = {
        channel: "matrix",
        to: "!operator:example",
        accountId: "work",
        threadId: "89",
      };
      const deliveryIntentId = "unconfirmed-notice";
      const notice = {
        ...noticeRequest(target.channel, target.to),
        ...target,
        deliveryIntentId,
        noticeThread: saved === undefined ? undefined : { ...target, ownerId: saved },
        threadId: moved ? "90" : target.threadId,
      };
      expect(await enqueueRestartSentinelNotice(notice)).toMatchObject({
        created: false,
        rejectionReason: expect.stringContaining("original notice thread"),
      });
      expect(await queue.findDeliveryIntentOwner(deliveryIntentId)).toMatchObject({
        namespace: "preparing",
        status: "completed",
      });
      expect(await queue.loadPendingDelivery(deliveryIntentId)).toBeNull();
      expect(hooks.runMessageSending).not.toHaveBeenCalled();
      expect(sendBatch).not.toHaveBeenCalled();
    },
  );

  it("keeps a failed capture unverified when the next bot becomes available", async () => {
    useMatrixPlugin(async () => ({ channel: "matrix", messageId: "notice" }));
    const target = {
      channel: "matrix",
      to: "!operator:example",
      accountId: "work",
      threadId: "89",
    };
    const prepare = vi
      .fn<() => string>()
      .mockImplementationOnce(() => {
        throw new Error("unavailable bot");
      })
      .mockReturnValue("new-bot");
    mocks.resolveOutboundChannelMessageAdapter.mockReturnValue({
      durableFinal: {
        admitDeferredDelivery: () => ({ status: "allowed", prepareDeliveryThreadOwner: prepare }),
      },
    });
    const { captureLifecycleNoticeThread } =
      await import("../infra/outbound/lifecycle-notice-route.js");
    const noticeThread = await captureLifecycleNoticeThread({}, target);
    expect(noticeThread).toEqual(target);
    const result = await enqueueRestartSentinelNotice({
      ...noticeRequest(),
      ...target,
      noticeThread,
    });
    expect(result).toMatchObject({
      created: false,
      rejectionReason: expect.stringContaining("original notice thread"),
    });
    expect(prepare).toHaveBeenCalledOnce();
    expect(await queue.loadPendingDelivery(result.id)).toBeNull();
  });

  it.each([null, "bot-a"])(
    "persists notice owner %s from the update ledger through the restart handoff",
    async (ownerId) => {
      const { resolveUpdateRestartNoticeMeta } = await import("../infra/update-restart-notice.js");
      const deliveryContext = {
        channel: "matrix",
        to: "!operator:example",
        accountId: "work",
        threadId: "89",
      };
      const noticeThread = { ...deliveryContext, ownerId };
      const run = runs.createUpdateRun({
        trigger: "chat",
        origin: { sessionKey: "agent:main:example", deliveryContext, noticeThread },
      });
      const { toPublicUpdateRun } = await import("../infra/update-run-record.js");
      expect(toPublicUpdateRun(run).origin).not.toHaveProperty("noticeThread");
      const saved = runs.getUpdateRun(run.runId);
      expect(saved?.origin.noticeThread).toEqual(noticeThread);
      expect(resolveUpdateRestartNoticeMeta(saved, {})).toMatchObject({ noticeThread });
      expect(
        resolveUpdateRestartNoticeMeta(saved, { sessionKey: "agent:main:elsewhere" }),
      ).not.toHaveProperty("noticeThread");
    },
  );

  it("settles a rejected notice before modifiers or queue publication", async () => {
    hooks.hasHooks.mockImplementation((name) => name === "message_sending");
    const reject = vi.fn(() => ({
      status: "permanent_rejection" as const,
      reason: "unavailable account",
    }));
    mocks.resolveOutboundChannelMessageAdapter.mockReturnValue({
      durableFinal: { admitDeferredDelivery: reject },
    });
    const deliveryIntentId = "rejected-notice";
    const notice = { ...noticeRequest(), deliveryIntentId };
    const [first, waiting] = await Promise.all([
      enqueueRestartSentinelNotice(notice),
      enqueueRestartSentinelNotice(notice),
    ]);
    expect(first).toEqual({
      id: deliveryIntentId,
      created: false,
      rejectionReason: "unavailable account",
    });
    expect(waiting).toEqual(first);
    expect(reject).toHaveBeenCalledOnce();
    expect(await queue.findDeliveryIntentOwner(deliveryIntentId)).toMatchObject({
      namespace: "preparing",
      status: "completed",
    });
    mocks.resolveOutboundChannelMessageAdapter.mockReset();
    expect(await enqueueRestartSentinelNotice(notice)).toMatchObject({
      id: deliveryIntentId,
      created: false,
      rejectionReason: expect.any(String),
    });
    expect(hooks.runMessageSending).not.toHaveBeenCalled();
    expect(await queue.loadPendingDelivery(deliveryIntentId)).toBeNull();
    expect(sendBatch).not.toHaveBeenCalled();
  });

  it.each(["permanent", "transient"])(
    "settles a %s update notice decision across gateway starts",
    async (mode) => {
      const { createUpdateRunNotifier } = await import("./update-run-notice.runtime.js");
      useMatrixPlugin(async () => ({ channel: "matrix", messageId: "notice" }));
      const cfg = { commands: { ownerAllowFrom: ["matrix:@owner:example.org"] } };
      const run = runs.createUpdateRun({
        trigger: "chat",
        origin: {
          deliveryContext: { channel: "matrix", to: "@owner:example.org", accountId: "default" },
        },
      });
      runs.recordUpdateRunStep(run.runId, { step: "notice:ack", status: "completed" });
      const finished = runs.finishUpdateRun(run.runId, { status: "succeeded" });
      const id = `update-run-finished:${run.runId}`;
      const rejected = mode === "permanent";
      mocks.resolveOutboundChannelMessageAdapter.mockReturnValue({
        durableFinal: {
          admitDeferredDelivery: () => {
            if (rejected) {
              return { status: "permanent_rejection", reason: "account unavailable" };
            }
            throw new Error("temporary preparation failure");
          },
        },
      });
      const notify = await createUpdateRunNotifier(finished, () => cfg, {});
      expect(await notify(finished, "finished")).toEqual({ delivered: false, owned: rejected });
      expect(await queue.findDeliveryIntentOwner(id)).toMatchObject({
        namespace: "preparing",
        status: rejected ? "completed" : "pending",
      });
      expect(runs.getUpdateRun(run.runId)?.verification.noticeDelivered).toBe(
        rejected ? false : undefined,
      );
      expect(sendBatch).not.toHaveBeenCalled();
      mocks.resolveOutboundChannelMessageAdapter.mockReset();
      sendBatch.mockImplementation(async (request) => {
        await markAttempt(request);
        return { status: "sent", results: [{ channel: "matrix", messageId: "notice" }] };
      });
      const restored = runs.getUpdateRun(run.runId)!;
      const next = await createUpdateRunNotifier(restored, () => cfg, {});
      expect(await next(restored, "finished")).toEqual({ delivered: !rejected, owned: true });
      expect(sendBatch).toHaveBeenCalledTimes(rejected ? 0 : 1);
      expect(runs.getUpdateRun(run.runId)?.verification.noticeDelivered).toBe(!rejected);
    },
  );

  it("serializes stable notice preparation before modifiers can run twice", async () => {
    hooks.hasHooks.mockImplementation((name?: string) => name === "message_sending");
    const gate = createRequestGate();
    hooks.runMessageSending.mockImplementationOnce(async () => {
      await gate.pause();
      return undefined;
    });
    const request = noticeRequest();

    const first = enqueueRestartSentinelNotice(request);
    const pending = [first];
    try {
      await Promise.race([gate.entered, first]);
      expect(hooks.runMessageSending).toHaveBeenCalledOnce();
      let secondSettled = false;
      const second = enqueueRestartSentinelNotice(request).finally(() => {
        secondSettled = true;
      });
      pending.push(second);
      await Promise.resolve();
      expect(secondSettled).toBe(false);
      expect(hooks.runMessageSending).toHaveBeenCalledOnce();
      gate.release();
      const id = "restart-sentinel-notice:agent:main:main:123";
      await expect(first).resolves.toEqual({ id, created: true });
      await expect(second).resolves.toEqual({ id, created: false });
      await expect(enqueueRestartSentinelNotice(request)).resolves.toEqual(await second);
      expect(hooks.runMessageSending).toHaveBeenCalledOnce();
    } finally {
      gate.release();
      await Promise.allSettled(pending);
    }
  });

  it.each(["sent", "ambiguous", "exhausted"] as const)(
    "settles restart notice %s delivery before publishing terminal hooks",
    async (outcome) => {
      const queueId = await enqueueNotice();
      const statusesAtHook: Array<string | undefined> = [];
      hooks.runMessageSent.mockImplementationOnce(async () => {
        statusesAtHook.push(queueStatus(queueId));
      });
      const failure = () =>
        outcome === "ambiguous" ? new Error("platform outcome unknown") : notDispatched(true);
      sendBatch.mockImplementationOnce(async (request: DeliveryRequest) => {
        await markAttempt(request);
        if (outcome !== "sent") {
          return { status: "failed", error: failure() };
        }
        request.onMessageSentEvent?.(
          { success: true, content: "restart complete", messageId: "notice-1" },
          0,
        );
        return { status: "sent", results: [{ channel: "whatsapp", messageId: "notice-1" }] };
      });
      if (outcome === "exhausted") {
        recover.mockImplementation(async (request) => {
          await markAttempt(request);
          throw failure();
        });
      }
      await deliverNotice(queueId);
      expect(sendBatch).toHaveBeenCalledOnce();
      expect(recover).toHaveBeenCalledTimes(outcome === "exhausted" ? 44 : 0);
      expect(await queue.loadPendingDelivery(queueId)).toBeNull();
      expect(queueStatus(queueId)).toBe(outcome === "sent" ? "completed" : "failed");
      if (outcome === "sent") {
        await vi.waitFor(() => expect(hooks.runMessageSent).toHaveBeenCalledOnce());
        expect(statusesAtHook).toEqual(["completed"]);
      }
    },
  );
});
