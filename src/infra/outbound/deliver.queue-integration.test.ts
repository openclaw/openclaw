import fs from "node:fs/promises";
import path from "node:path";
import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { TrustedMessageAuditEvent } from "../../audit/message-audit-events.js";
import { onTrustedMessageAuditEventForTest as onTrustedMessageAuditEvent } from "../../audit/message-audit-events.test-support.js";
import { setReplyPayloadMetadata } from "../../auto-reply/reply-payload.js";
import type { CommandReplyPages } from "../../channels/message/command-reply-pages.types.js";
import { createChannelIngressQueue } from "../../channels/message/ingress-queue.js";
import { bindIngressReplyHandoff } from "../../channels/message/ingress-reply-handoff.js";
import { createMessageReceiptFromOutboundResults } from "../../channels/message/receipt.js";
import { sendDurableMessageBatchCore } from "../../channels/message/send.js";
import type { ChannelOutboundAdapter } from "../../channels/plugins/types.public.js";
import { isChannelPartialDeliveryError } from "../../channels/turn/partial-delivery-error.js";
import type { OpenClawConfig } from "../../config/config.js";
import { registerInternalHook, unregisterInternalHook } from "../../hooks/internal-hooks.js";
import { createEmptyPluginRegistry } from "../../plugins/registry.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { createOutboundTestPlugin, createTestRegistry } from "../../test-utils/channel-plugins.js";
import { createInitialDeliveryProducerClaim } from "../delivery-queue-sqlite-claim.kernel.js";
import { captureDeliveryQueueStateContext } from "../delivery-queue-sqlite.js";
import { updateDeliveryQueueEntryInDatabase } from "../delivery-queue-sqlite.kernel.js";
import { getDeliveryQueueEntryStatus } from "../delivery-queue-sqlite.test-support.js";
import { isOutboundDeliveryError, PlatformMessageNotDispatchedError } from "./deliver-types.js";
import {
  boundedCronCompletionRetention,
  drainMatrixReconnect,
  matrixOutboundForQueueTest,
} from "./deliver.queue-integration.test-support.js";
import { collectEntrySpoolPaths, stageQueuePayloadMedia } from "./delivery-queue-media-spool.js";
import { OUTBOUND_DELIVERY_QUEUE_NAME } from "./delivery-queue-media-staging.js";
import {
  recoverLiveFinalDelivery,
  recoverPendingDeliveries,
  type DeliverFn,
} from "./delivery-queue-recovery.js";
import {
  claimDeliveryPlatformSendAttempt,
  reserveDeliveryAttempt,
  markDeliveryPlatformSendDispatched,
  enqueueDeliveryOnce,
} from "./delivery-queue-storage.js";
import {
  loadPendingDeliveries,
  createRecoveryLog,
  installDeliveryQueueTmpDirHooks,
} from "./delivery-queue.test-helpers.js";
import {
  acceptedPreparedOutboundEntries,
  createUnmodifiedPreparedOutboundBatch,
} from "./prepared-batch.js";

let deliverOutboundPayloads: typeof import("./deliver.js").deliverOutboundPayloads;

type DeliveryParams = Parameters<typeof deliverOutboundPayloads>[0];
function matrixRequest(params: Omit<DeliveryParams, "cfg" | "channel" | "to">): DeliveryParams {
  return { cfg: {}, channel: "matrix", to: "!room:example", ...params };
}
function deliverMatrix(params: Omit<DeliveryParams, "cfg" | "channel" | "to">) {
  return deliverOutboundPayloads(matrixRequest(params));
}

const plain = (plainText: string) => ({
  plainText,
  sourceText: plainText,
  sourceTextMode: "markdown" as const,
});

function useTelegramAdapter(outbound: ChannelOutboundAdapter) {
  setActivePluginRegistry(
    createTestRegistry([
      {
        pluginId: "telegram",
        source: "test",
        plugin: createOutboundTestPlugin({ id: "telegram", outbound }),
      },
    ]),
  );
}

describe("durable outbound queue delivery", () => {
  const fixtures = installDeliveryQueueTmpDirHooks();
  let tmpDir: string;

  beforeAll(async () => {
    ({ deliverOutboundPayloads } = await import("./deliver.js"));
  });

  beforeEach(() => {
    tmpDir = fixtures.tmpDir();
    process.env.OPENCLAW_STATE_DIR = tmpDir;
    setActivePluginRegistry(
      createTestRegistry([
        {
          pluginId: "matrix",
          source: "test",
          plugin: createOutboundTestPlugin({ id: "matrix", outbound: matrixOutboundForQueueTest }),
        },
      ]),
    );
  });

  afterEach(() => {
    resetPluginRuntimeStateForTest();
    setActivePluginRegistry(createEmptyPluginRegistry());
  });

  function expireProducerLease(id: string) {
    updateDeliveryQueueEntryInDatabase(
      openOpenClawStateDatabase({ env: process.env }),
      OUTBOUND_DELIVERY_QUEUE_NAME,
      id,
      (entry) => ({ ...entry, availableAt: Date.now() - 1 }),
    );
  }

  async function claimedCommandReply(
    text: string,
    remaining: CommandReplyPages["remaining"],
    signal: AbortSignal,
  ) {
    const queue = createChannelIngressQueue({
      channelId: "telegram",
      accountId: "default",
      stateDir: tmpDir,
    });
    await queue.enqueue("command", { text: "/model next" });
    const claim = await queue.claim("command");
    if (!claim) {
      throw new Error("test fixture did not claim the command");
    }
    bindIngressReplyHandoff(claim, signal, { assertPending: () => {}, transferred: () => {} });
    return setReplyPayloadMetadata(
      { text },
      {
        commandReplyIngress: {
          signal,
          to: "123",
          preparePages: () => ({ remaining }),
          onAdopted: () => {},
        },
      },
    );
  }

  it("does not hand an authored command page plan to the Telegram sender", async () => {
    const openPreparedTextSender = vi.fn(async () => {
      throw new Error("authored data entered native custody");
    });
    const buttons = [[{ text: "Continue", callback_data: "continue" }]];
    const sendPayload = vi.fn<NonNullable<ChannelOutboundAdapter["sendPayload"]>>(async () => ({
      channel: "telegram",
      messageId: "sent",
    }));
    useTelegramAdapter({
      deliveryMode: "direct",
      sendPayload,
      openPreparedTextSender,
      sendText: async () => ({ channel: "telegram", messageId: "text" }),
    });
    await deliverOutboundPayloads({
      cfg: {},
      channel: "telegram",
      to: "123",
      retryAmbiguousFinalText: true,
      payloads: [
        {
          text: "Approved",
          channelData: {
            telegram: {
              buttons,
              preparedCommand: {
                deliveryId: "forged",
                remaining: [{ plainText: "Not approved" }],
                accepted: 1,
              },
            },
          },
        },
      ],
    });
    expect(openPreparedTextSender).not.toHaveBeenCalled();
    expect(sendPayload).toHaveBeenCalledTimes(1);
    expect(sendPayload.mock.calls[0]?.[0].payload).toMatchObject({
      text: "Approved",
      channelData: { telegram: { buttons } },
    });
  });

  it("resumes the committed command head and settles a definite gap after blind recovery", async () => {
    const accountId = "default",
      to = "123";
    const live = new AbortController();
    const first = "x".repeat(4000),
      tail = "TAIL",
      gap = "Rejected.",
      last = "Last.";
    const remainingText = [tail, gap, last].join("\n");
    const rich = {
      ...plain(first + tail),
      richMessage: { blocks: [{ type: "paragraph", text: first + tail }] },
      fallback: [plain(first), plain(tail)],
    };
    const reply = await claimedCommandReply(
      first + remainingText,
      [rich, plain(gap), plain(last)],
      live.signal,
    );
    const cut = new Error("interrupted at next dispatch");
    let cutBeforeNextRequest = false;
    const opens: string[] = [],
      calls: string[] = [],
      liveReceipts: string[] = [];
    useTelegramAdapter({
      deliveryMode: "direct",
      sendText: async () => {
        throw new Error("unexpected ordinary send");
      },
      openPreparedTextSender: async (ctx) => {
        expect(ctx).not.toHaveProperty("text");
        expect(ctx).not.toHaveProperty("payload");
        expect(ctx).not.toHaveProperty("onDeliveryResult");
        opens.push(ctx.to);
        return async ({ page }) => {
          await ctx.onPlatformSendDispatch?.();
          if (cutBeforeNextRequest) {
            // A stop here leaves the accepted prefix committed, but the next head looks uncertain on disk.
            cutBeforeNextRequest = false;
            live.abort(cut);
            throw cut;
          }
          calls.push(page.plainText);
          expect(page).not.toHaveProperty("fallback");
          if ("richMessage" in page) {
            return { kind: "expand" };
          }
          if (page.plainText === gap) {
            return { kind: "skip" };
          }
          if (page.plainText === first) {
            return {
              kind: "sent",
              result: { channel: "telegram", messageId: "41" },
              afterCheckpoint: async () => {
                cutBeforeNextRequest = true;
              },
            };
          }
          if (page.plainText === tail || page.plainText === last) {
            return {
              kind: "sent",
              result: { channel: "telegram", messageId: page.plainText === tail ? "42" : "44" },
            };
          }
          throw new Error("adapter-injected fallback reached the transport");
        };
      },
    });
    const events: TrustedMessageAuditEvent[] = [];
    const messageSent = vi.fn();
    registerInternalHook("message:sent", messageSent);
    const unsubscribe = onTrustedMessageAuditEvent((event) => events.push(event));
    try {
      await expect(
        deliverOutboundPayloads({
          cfg: {},
          channel: "telegram",
          accountId,
          to,
          payloads: [reply],
          session: { key: "agent:main:telegram:direct:123" },
          retryAmbiguousFinalText: true,
          abortSignal: live.signal,
          onDeliveryResult: (r) => {
            liveReceipts.push(r.messageId);
          },
        }),
      ).rejects.toThrow(cut.message);
      expect(calls).toEqual([first + tail, first]);
      expect(liveReceipts).toEqual(["41"]);
      const [pending] = await loadPendingDeliveries(tmpDir);
      if (!pending) {
        throw new Error("checkpointed reply lost before restart");
      }
      expect(pending).toMatchObject({
        recoveryState: "send_attempt_started",
        preparedBatch: {
          entries: [
            {
              payload: { text: remainingText },
              preparedText: {
                accepted: 1,
                lastMessageId: "41",
                remaining: [plain(tail), plain(gap), plain(last)],
              },
            },
          ],
        },
        renderedBatchPlan: { items: [{ text: remainingText }] },
      });
      // Expire only the lease. Preserve the real worker's dispatch evidence and retry counts.
      expireProducerLease(pending.id);
      const { deliverOutboundPayloadsInternal } = await import("./deliver.js");
      const summary = await recoverPendingDeliveries(
        { cfg: {}, stateDir: tmpDir, log: createRecoveryLog(), deliver: deliverOutboundPayloads },
        deliverOutboundPayloadsInternal,
      );
      expect(summary).toMatchObject({ failed: 1, recovered: 0 });
      expect(calls).toEqual([first + tail, first, tail, gap, last]);
      expect(opens).toHaveLength(2); // One transport context per live/recovered logical attempt.
      expect(messageSent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ context: expect.objectContaining({ success: false }) }),
      );
      expect(await loadPendingDeliveries(tmpDir)).toHaveLength(0);
      expect(
        events.map((e) => e.outcome).filter((o) => o !== "queued" && o !== "platform_started"),
      ).toEqual(["failed"]);
    } finally {
      unregisterInternalHook("message:sent", messageSent);
      unsubscribe();
    }
  });

  it("continues an undispatched suffix after a receipt observer throws on the last paid attempt", async () => {
    const id = "paid-command";
    const options = {
      cfg: {},
      log: createRecoveryLog(),
      stateDir: tmpDir,
      deliver: deliverOutboundPayloads,
    };
    const initial = createInitialDeliveryProducerClaim();
    const preparedBatch = createUnmodifiedPreparedOutboundBatch([{ text: "ONE\nTWO" }]);
    acceptedPreparedOutboundEntries(preparedBatch)[0]!.preparedText = {
      accepted: 0,
      remaining: [plain("ONE"), plain("TWO")],
    };
    await enqueueDeliveryOnce(
      {
        channel: "telegram",
        to: "123",
        preparedBatch,
        initialProducerClaim: initial,
        retryAmbiguousFinalText: true,
      },
      id,
      tmpDir,
    );
    await reserveDeliveryAttempt(id, 2, tmpDir, initial.producerClaimId);
    await markDeliveryPlatformSendDispatched(id, tmpDir, undefined, initial.producerClaimId);
    expireProducerLease(id);
    const calls: Array<[string, number]> = [];
    useTelegramAdapter({
      deliveryMode: "direct",
      sendText: vi.fn(),
      openPreparedTextSender:
        async (ctx) =>
        async ({ page }) => {
          await ctx.onPlatformSendDispatch?.();
          const [pending] = await loadPendingDeliveries(tmpDir);
          calls.push([page.plainText, pending!.attemptCount]);
          return {
            kind: "sent",
            result: { channel: "telegram", messageId: page.plainText === "ONE" ? "41" : "42" },
          };
        },
    });
    const { deliverOutboundPayloadsInternal } = await import("./deliver.js");
    const context = captureDeliveryQueueStateContext(tmpDir);
    const first = await recoverLiveFinalDelivery(
      {
        ...options,
        entryId: id,
        deliver: (p) =>
          deliverOutboundPayloadsInternal(
            {
              ...p,
              onDeliveryResult: async (result) => {
                await p.onDeliveryResult?.(result);
                throw new Error("receipt observer unavailable");
              },
            },
            context,
          ),
      },
      context,
    );
    expect(first).toMatchObject({
      status: "failed",
      error: { message: "receipt observer unavailable" },
    });
    expect(calls).toEqual([["ONE", 2]]);
    expect(await loadPendingDeliveries(tmpDir)).toMatchObject([
      { id, attemptCount: 2, preparedBatch: { entries: [{ payload: { text: "TWO" } }] } },
    ]);
    expireProducerLease(id);
    const resumed = await recoverPendingDeliveries(options, deliverOutboundPayloadsInternal);
    expect(resumed).toMatchObject({ recovered: 1, failed: 0 });
    expect(calls).toEqual([
      ["ONE", 2],
      ["TWO", 2],
    ]);
    expect(await loadPendingDeliveries(tmpDir)).toEqual([]);
  });

  it("preserves a provider receipt when another claim wins before the page checkpoint", async () => {
    const sent = vi.fn(),
      afterCheckpoint = vi.fn();
    let replacement: string | undefined;
    useTelegramAdapter({
      deliveryMode: "direct",
      sendText: vi.fn(),
      openPreparedTextSender:
        async (ctx) =>
        async ({ page }) => {
          await ctx.onPlatformSendDispatch?.();
          sent(page.plainText);
          const result = { channel: "telegram", messageId: "73" };
          const receipt = createMessageReceiptFromOutboundResults({ results: [result] });
          const [pending] = await loadPendingDeliveries(tmpDir);
          if (!pending?.platformSendAttemptId) {
            throw new Error("missing dispatched native head");
          }
          expireProducerLease(pending.id);
          replacement = await claimDeliveryPlatformSendAttempt(
            pending.id,
            tmpDir,
            pending.platformSendStartedAt,
            pending.platformSendAttemptId,
            undefined,
            true,
            2,
          );
          if (!replacement) {
            throw new Error("fixture did not replace the claim");
          }
          return { kind: "sent", result: { ...result, receipt }, afterCheckpoint };
        },
    });
    const remaining = [plain("ONE"), plain("TWO")];
    const reply = await claimedCommandReply("ONE\nTWO", remaining, new AbortController().signal);
    const result = await sendDurableMessageBatchCore({
      cfg: {},
      channel: "telegram",
      to: "123",
      accountId: "default",
      payloads: [reply],
      retryAmbiguousFinalText: true,
      onDeliveryResult: afterCheckpoint,
    });
    expect(sent.mock.calls).toEqual([["ONE"]]);
    expect(afterCheckpoint).not.toHaveBeenCalled();
    expect(await loadPendingDeliveries(tmpDir)).toMatchObject([
      {
        producerClaimId: replacement,
        preparedBatch: { entries: [{ preparedText: { accepted: 0, remaining } }] },
      },
    ]);
    expect(result).toMatchObject({
      status: "partial_failed",
      results: [{ messageId: "73" }],
      receipt: { platformMessageIds: ["73"] },
      payloadOutcomes: [{ status: "failed", stage: "queue" }],
    });
    if (result.status !== "partial_failed") {
      throw new Error("missing acceptance evidence");
    }
    expect(
      collectNestedErrorCandidates(result.error).find(isChannelPartialDeliveryError)
        ?.deliveryResult,
    ).toMatchObject({
      visibleReplySent: true,
      messageIds: ["73"],
      receipt: { platformMessageIds: ["73"] },
    });
  });

  it("never lets startup or reconnect impersonate a permanent live producer", async () => {
    const deliveryIntentId = "permanent-matrix-active-producer";
    await enqueueDeliveryOnce(
      {
        channel: "matrix",
        to: "!room:example",
        payloads: [{ text: "the original permanent producer owns this send" }],
        queuePolicy: "required",
        completionRetention: "permanent",
        requiresProducerClaim: true,
        maxRetries: 1,
      },
      deliveryIntentId,
      tmpDir,
    );
    const producerClaimId = await claimDeliveryPlatformSendAttempt(deliveryIntentId, tmpDir);
    if (!producerClaimId) {
      throw new Error("test invariant: permanent live producer must claim the stable row");
    }
    await reserveDeliveryAttempt(deliveryIntentId, 1, tmpDir, producerClaimId);
    const deliver = vi.fn<DeliverFn>(async () => []);

    await drainMatrixReconnect({ deliver, stateDir: tmpDir });
    await recoverPendingDeliveries({
      cfg: {} as OpenClawConfig,
      deliver,
      log: createRecoveryLog(),
      stateDir: tmpDir,
    });

    expect(deliver).not.toHaveBeenCalled();
    expect((await loadPendingDeliveries(tmpDir))[0]).toMatchObject({
      id: deliveryIntentId,
      recoveryState: "producer_claimed",
      producerClaimId,
      attemptCount: 1,
    });
  });

  it("retains permanent receipts when stable delivery is intentionally suppressed", async () => {
    const sendMatrix = vi.fn();
    const liveIntentId = "permanent-matrix-suppressed-live";

    await expect(
      deliverMatrix({
        payloads: [{ text: "" }],
        deps: { matrix: sendMatrix },
        queuePolicy: "required",
        deliveryIntentId: liveIntentId,
        completionRetention: "permanent",
        reusePendingDeliveryIntent: true,
      }),
    ).resolves.toEqual([]);
    expect(getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, liveIntentId, tmpDir)).toBe(
      "completed",
    );

    const recoveryIntentId = "permanent-matrix-suppressed-recovery";
    await enqueueDeliveryOnce(
      {
        channel: "matrix",
        to: "!room:example",
        payloads: [{ text: "" }],
        queuePolicy: "required",
        completionRetention: "permanent",
      },
      recoveryIntentId,
      tmpDir,
    );
    await drainMatrixReconnect({ deliver: vi.fn<DeliverFn>(async () => []), stateDir: tmpDir });
    expect(
      getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, recoveryIntentId, tmpDir),
    ).toBe("completed");
    expect(sendMatrix).not.toHaveBeenCalled();
  });

  it("never completes recovered Matrix batches when any platform send lacks an identity", async () => {
    const deliveryIntentId = "cron-direct-delivery:v1:recovered-matrix-partial-no-identity";
    await enqueueDeliveryOnce(
      {
        channel: "matrix",
        to: "!room:example",
        payloads: [{ text: "confirmed recipient message" }, { text: "ambiguous message" }],
        queuePolicy: "required",
        completionRetention: boundedCronCompletionRetention,
      },
      deliveryIntentId,
      tmpDir,
    );
    const sendMatrix = vi
      .fn()
      .mockResolvedValueOnce({ messageId: "confirmed-recovered-message" })
      .mockResolvedValueOnce({});
    const deliver = vi.fn<DeliverFn>(async (params) =>
      deliverOutboundPayloads({ ...params, deps: { matrix: sendMatrix } }),
    );

    await drainMatrixReconnect({ deliver, stateDir: tmpDir });

    expect(sendMatrix).toHaveBeenCalledTimes(2);
    expect((await loadPendingDeliveries(tmpDir))[0]).toMatchObject({
      id: deliveryIntentId,
      recoveryState: "unknown_after_send",
      retryCount: 1,
    });
    expect(
      getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, deliveryIntentId, tmpDir),
    ).toBe("pending");

    await drainMatrixReconnect({ deliver, stateDir: tmpDir });
    expect(sendMatrix).toHaveBeenCalledTimes(2);
    expect(
      getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, deliveryIntentId, tmpDir),
    ).not.toBe("completed");
  });

  it("reuses durable Matrix media after regenerated producer files disappear", async () => {
    const deliveryIntentId = "cron-direct-delivery:v1:immutable-staged-matrix-media";
    const originalSource = path.join(tmpDir, "original-stable-media.ogg");
    const originalBytes = "original durable Matrix attachment";
    await fs.writeFile(originalSource, originalBytes);
    const staged = await stageQueuePayloadMedia({
      payloads: [{ text: "original queue-owned caption", mediaUrl: originalSource }],
      mediaAccess: { localRoots: [tmpDir] },
      maxBytes: 1024 * 1024,
      stateDir: tmpDir,
    });
    if (staged.status !== "staged") {
      throw new Error("test invariant: original producer media must be durably staged");
    }
    const spoolPath = staged.artifacts[0];
    if (!spoolPath) {
      throw new Error("test invariant: original media must have a queue-owned spool artifact");
    }
    await enqueueDeliveryOnce(
      {
        channel: "matrix",
        to: "!room:example",
        payloads: staged.payloads,
        queuePolicy: "required",
        completionRetention: boundedCronCompletionRetention,
      },
      deliveryIntentId,
      tmpDir,
      staged.mediaStageId,
    );
    const pending = (await loadPendingDeliveries(tmpDir))[0];
    expect(
      collectEntrySpoolPaths(
        pending
          ? acceptedPreparedOutboundEntries(pending.preparedBatch).map((entry) => entry.payload)
          : [],
        tmpDir,
      ),
    ).toEqual([spoolPath]);
    await fs.rm(originalSource);

    let deliveredBytes: string | undefined;
    const sendMatrix = vi.fn(
      async (_to: string, _text: string, options?: Record<string, unknown>) => {
        if (typeof options?.mediaUrl !== "string") {
          throw new Error("test invariant: Matrix must receive the original staged attachment");
        }
        deliveredBytes = await fs.readFile(options.mediaUrl, "utf8");
        return { messageId: "immutable-staged-matrix-message" };
      },
    );

    await expect(
      deliverMatrix({
        payloads: [
          {
            text: "regenerated caption must never replace queue custody",
            mediaUrl: path.join(tmpDir, "missing-regenerated-producer-media.ogg"),
          },
        ],
        deps: { matrix: sendMatrix },
        queuePolicy: "required",
        deliveryIntentId,
        completionRetention: boundedCronCompletionRetention,
        reusePendingDeliveryIntent: true,
      }),
    ).resolves.toMatchObject([{ messageId: "immutable-staged-matrix-message" }]);

    expect(sendMatrix).toHaveBeenCalledOnce();
    expect(sendMatrix).toHaveBeenCalledWith(
      "!room:example",
      "original queue-owned caption",
      expect.objectContaining({ mediaUrl: spoolPath }),
    );
    expect(deliveredBytes).toBe(originalBytes);
    expect(
      getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, deliveryIntentId, tmpDir),
    ).toBe("completed");
    await expect(fs.stat(spoolPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("retains a completed stable receipt after fully successful best-effort delivery", async () => {
    const sendMatrix = vi.fn().mockResolvedValue({ messageId: "stable-best-effort-message" });
    const deliveryIntentId = "cron-direct-delivery:v1:best-effort-stable-completion";
    const params = matrixRequest({
      payloads: [{ text: "best-effort send once" }],
      deps: { matrix: sendMatrix },
      bestEffort: true,
      queuePolicy: "best_effort" as const,
      deliveryIntentId,
      completionRetention: boundedCronCompletionRetention,
      reusePendingDeliveryIntent: true,
    });

    await expect(deliverOutboundPayloads(params)).resolves.toMatchObject([
      { messageId: "stable-best-effort-message" },
    ]);
    expect(
      getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, deliveryIntentId, tmpDir),
    ).toBe("completed");
    await expect(deliverOutboundPayloads(params)).resolves.toEqual([]);
    expect(sendMatrix).toHaveBeenCalledOnce();
  });

  it("holds one live claim while concurrent producers reuse a stable pending intent", async () => {
    let resolveSend!: (value: { messageId: string }) => void;
    const { promise: sendStarted, resolve: notifySendStarted } = createDeferred();
    const sendMatrix = vi.fn(
      () =>
        new Promise<{ messageId: string }>((resolve) => {
          resolveSend = resolve;
          notifySendStarted();
        }),
    );
    const deliveryIntentId = "cron-direct-delivery:v1:concurrent-stable-completion";
    const params = matrixRequest({
      payloads: [{ text: "send exactly once" }],
      deps: { matrix: sendMatrix },
      queuePolicy: "required" as const,
      deliveryIntentId,
      completionRetention: boundedCronCompletionRetention,
      reusePendingDeliveryIntent: true,
    });

    const first = deliverOutboundPayloads(params);
    await sendStarted;
    const recoveryDeliver = vi.fn<DeliverFn>(async () => []);
    await drainMatrixReconnect({ deliver: recoveryDeliver, stateDir: tmpDir });
    expect(recoveryDeliver).not.toHaveBeenCalled();
    expect(sendMatrix).toHaveBeenCalledOnce();
    const concurrentReplay = deliverOutboundPayloads(params);
    expect(sendMatrix).toHaveBeenCalledOnce();
    resolveSend({ messageId: "concurrent-stable-message" });
    await expect(first).resolves.toMatchObject([{ messageId: "concurrent-stable-message" }]);
    await expect(concurrentReplay).resolves.toEqual([]);
    expect(
      getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, deliveryIntentId, tmpDir),
    ).toBe("completed");
  });

  it("never acknowledges route-only metadata as a platform message identity", async () => {
    const sendMatrix = vi.fn().mockResolvedValue({ messageId: "", toJid: "!route-only:example" });
    const deliveryIntentId = "cron-direct-delivery:v1:no-platform-identity";
    const params = matrixRequest({
      payloads: [{ text: "provider returned no message identity" }],
      deps: { matrix: sendMatrix },
      queuePolicy: "required" as const,
      deliveryIntentId,
      completionRetention: boundedCronCompletionRetention,
      reusePendingDeliveryIntent: true,
    });

    await expect(deliverOutboundPayloads(params)).resolves.toEqual([]);
    expect(
      getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, deliveryIntentId, tmpDir),
    ).toBe("pending");
    expect((await loadPendingDeliveries(tmpDir))[0]).toMatchObject({
      id: deliveryIntentId,
      recoveryState: "unknown_after_send",
    });
    await expect(deliverOutboundPayloads(params)).rejects.toThrow(
      `Stable delivery intent is already queued: ${deliveryIntentId}`,
    );
    expect(sendMatrix).toHaveBeenCalledOnce();
  });

  it("never completes live Matrix batches when any platform send lacks an identity", async () => {
    const sendMatrix = vi
      .fn()
      .mockResolvedValueOnce({ messageId: "confirmed-live-message" })
      .mockResolvedValueOnce({});
    const deliveryIntentId = "cron-direct-delivery:v1:live-matrix-partial-no-identity";
    const params = matrixRequest({
      payloads: [{ text: "confirmed recipient message" }, { text: "ambiguous message" }],
      deps: { matrix: sendMatrix },
      queuePolicy: "required" as const,
      deliveryIntentId,
      completionRetention: boundedCronCompletionRetention,
      reusePendingDeliveryIntent: true,
    });

    await expect(deliverOutboundPayloads(params)).rejects.toThrow(
      "platform send returned no delivery identity for part of the delivery batch",
    );
    expect(sendMatrix).toHaveBeenCalledTimes(2);
    expect((await loadPendingDeliveries(tmpDir))[0]).toMatchObject({
      id: deliveryIntentId,
      recoveryState: "unknown_after_send",
      retryCount: 1,
    });
    expect(
      getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, deliveryIntentId, tmpDir),
    ).toBe("pending");

    await expect(deliverOutboundPayloads(params)).rejects.toThrow(
      `Stable delivery intent is already queued: ${deliveryIntentId}`,
    );
    expect(sendMatrix).toHaveBeenCalledTimes(2);
    expect(
      getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, deliveryIntentId, tmpDir),
    ).not.toBe("completed");
  });

  it("removes an unsent queue intent when the caller cancels after publication", async () => {
    const controller = new AbortController();
    const sendMatrix = vi.fn();

    await expect(
      deliverMatrix({
        payloads: [{ text: "cancel before provider dispatch" }],
        deps: { matrix: sendMatrix },
        queuePolicy: "required",
        abortSignal: controller.signal,
        onDeliveryIntent: () =>
          controller.abort(new DOMException("Operator cancelled delivery", "AbortError")),
      }),
    ).rejects.toMatchObject({ message: "Operation aborted", queueCustody: "released" });

    expect(sendMatrix).not.toHaveBeenCalled();
    expect(await loadPendingDeliveries(tmpDir)).toEqual([]);
  });

  it("retries a stable delivery intent only after a proven pre-dispatch failure", async () => {
    const notDispatchedError = new PlatformMessageNotDispatchedError(
      "provider disconnected before dispatch",
      { cause: new Error("connect ECONNREFUSED") },
    );
    const sendMatrix = vi
      .fn()
      .mockRejectedValueOnce(notDispatchedError)
      .mockResolvedValueOnce({ messageId: "recovered-stable-message" });
    const deliveryIntentId = "cron-direct-delivery:v1:safe-retry";
    const params = matrixRequest({
      payloads: [{ text: "safe retry" }],
      deps: { matrix: sendMatrix },
      queuePolicy: "required" as const,
      deliveryIntentId,
      completionRetention: boundedCronCompletionRetention,
      reusePendingDeliveryIntent: true,
    });

    await expect(deliverOutboundPayloads(params)).rejects.toThrow(
      "provider disconnected before dispatch",
    );
    expect((await loadPendingDeliveries(tmpDir))[0]).toMatchObject({
      id: deliveryIntentId,
      retryCount: 1,
    });
    expect((await loadPendingDeliveries(tmpDir))[0]?.recoveryState).toBeUndefined();
    await expect(deliverOutboundPayloads(params)).resolves.toMatchObject([
      { messageId: "recovered-stable-message" },
    ]);
    expect(
      getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, deliveryIntentId, tmpDir),
    ).toBe("completed");
    expect(sendMatrix).toHaveBeenCalledTimes(2);
  });

  it("does not retain a pre-send suppression across an ambiguous crash boundary", async () => {
    const auditEvents: TrustedMessageAuditEvent[] = [];
    const unsubscribe = onTrustedMessageAuditEvent((event) => auditEvents.push(event));
    const sendMatrix = vi.fn().mockRejectedValueOnce(new Error("ambiguous provider failure"));

    await expect(
      deliverMatrix({
        payloads: [{ text: "NO_REPLY" }, { text: "visible" }],
        deps: { matrix: sendMatrix },
        queuePolicy: "required",
      }),
    ).rejects.toThrow("ambiguous provider failure");

    const beforeDrain = await loadPendingDeliveries(tmpDir);
    expect(beforeDrain).toHaveLength(1);
    expect(beforeDrain[0]?.recoveryState).toBe("unknown_after_send");

    const deliver = vi.fn<DeliverFn>(async () => {});
    await drainMatrixReconnect({ deliver, stateDir: tmpDir });
    unsubscribe();

    expect(deliver).not.toHaveBeenCalled();
    expect(auditEvents.map((event) => event.outcome)).toEqual([
      "queued",
      "queued",
      "platform_started",
      "unknown",
      "unknown",
    ]);
    expect(auditEvents.slice(-2).map((event) => event.resultCount)).toEqual([0, 0]);
  });

  const attemptProvenNotSentSend = async (
    error: Error,
    thrown: string,
    extra: Partial<Parameters<typeof deliverOutboundPayloads>[0]>,
  ) => {
    const failure = await deliverMatrix({
      payloads: [{ text: "first" }],
      deps: { matrix: vi.fn().mockRejectedValueOnce(error) },
      queuePolicy: "required",
      ...extra,
    }).catch((caught: unknown) => caught);
    expect(failure).toMatchObject({ message: expect.stringContaining(thrown) });
    return failure;
  };

  const connectRefusedError = () =>
    Object.assign(new Error("connect ECONNREFUSED"), {
      code: "ECONNREFUSED",
      syscall: "connect",
    });

  it.each([["a proven pre-connect failure", connectRefusedError(), "ECONNREFUSED"]])(
    "dead-letters a caller-owned entry after %s",
    async (_label, error, thrown) => {
      const failure = await attemptProvenNotSentSend(error, thrown, {
        deliveryRetryOwner: "caller",
      });
      expect(isOutboundDeliveryError(failure) && failure.queueCustody).toBe("released");

      // The caller received the proven-not-sent error and owns the retry; a
      // pending row here is what produced duplicate sends.
      expect(await loadPendingDeliveries(tmpDir)).toHaveLength(0);

      const recoverySendMatrix = vi.fn();
      const deliver = vi.fn<DeliverFn>(async (params) =>
        deliverOutboundPayloads({ ...params, deps: { matrix: recoverySendMatrix } }),
      );
      await drainMatrixReconnect({ deliver, stateDir: tmpDir });

      expect(deliver).not.toHaveBeenCalled();
      expect(recoverySendMatrix).not.toHaveBeenCalled();
    },
  );

  it.each([["a caller that only reports the failure", {}]])(
    "replays %s after a proven pre-connect failure clears send evidence",
    async (_label, extra) => {
      const failure = await attemptProvenNotSentSend(connectRefusedError(), "ECONNREFUSED", extra);
      expect(isOutboundDeliveryError(failure) && failure.queueCustody).toBe("held");

      // Neither entry has a caller that resends: reusable intents belong to the
      // queue, and CLI/RPC callers only report the error. Both must stay pending
      // with cleared send evidence so recovery can replay them.
      const beforeDrain = await loadPendingDeliveries(tmpDir);
      expect(beforeDrain).toHaveLength(1);
      expect(beforeDrain[0]).toMatchObject({
        retryCount: 1,
        lastError: expect.stringContaining("ECONNREFUSED"),
      });
      expect(beforeDrain[0]?.recoveryState).toBeUndefined();
      expect(beforeDrain[0]?.platformSendStartedAt).toBeUndefined();

      const recoverySendMatrix = vi.fn().mockResolvedValueOnce({ messageId: "recovered" });
      const deliver = vi.fn<DeliverFn>(async (params) =>
        deliverOutboundPayloads({ ...params, deps: { matrix: recoverySendMatrix } }),
      );
      await drainMatrixReconnect({ deliver, stateDir: tmpDir });

      expect(deliver).toHaveBeenCalledOnce();
      expect(recoverySendMatrix).toHaveBeenCalledOnce();
      expect(await loadPendingDeliveries(tmpDir)).toHaveLength(0);
    },
  );
});
