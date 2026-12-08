import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMessageReceiptFromOutboundResults } from "../../channels/message/receipt.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import type * as ConfirmedVisibleMessage from "../../sessions/confirmed-visible-message.js";
import type { commitConfirmedVisibleMessage } from "../../sessions/confirmed-visible-message.js";
import { createOutboundTestPlugin, createTestRegistry } from "../../test-utils/channel-plugins.js";
import { deliverOutboundPayloadsCore } from "./deliver-core.js";
import { createUnmodifiedPreparedOutboundBatch } from "./prepared-batch.js";

const mocks = vi.hoisted(() => ({
  commit: vi.fn<typeof commitConfirmedVisibleMessage>(async () => ({ ok: true })),
}));

vi.mock("../../sessions/confirmed-visible-message.js", async (importOriginal) => ({
  ...(await importOriginal<typeof ConfirmedVisibleMessage>()),
  commitConfirmedVisibleMessage: mocks.commit,
}));

describe("confirmed outbound logical payloads", () => {
  beforeEach(() => mocks.commit.mockClear());
  afterEach(() => setActivePluginRegistry(createTestRegistry([])));

  it.each([true, false])(
    "commits a logical payload only when every physical part has an identity (%s)",
    async (confirmed) => {
      const plugin = createOutboundTestPlugin({
        id: "matrix",
        outbound: {
          deliveryMode: "direct",
          sendText: async () => ({ channel: "matrix", messageId: "unused" }),
          sendFormattedText: async () => [
            {
              channel: "matrix",
              messageId: "part-1",
              receipt: createMessageReceiptFromOutboundResults({
                results: [{ channel: "matrix", messageId: "part-1" }],
                threadId: "created-thread",
              }),
            },
            { channel: "matrix", messageId: confirmed ? "part-2" : "" },
          ],
          adoptTargetFromDelivery: ({ result }) =>
            result.receipt?.threadId ? { threadId: result.receipt.threadId } : null,
        },
      });
      setActivePluginRegistry(createTestRegistry([{ pluginId: "matrix", source: "test", plugin }]));
      const payload = { text: "one logical message" };
      const preparedBatch = createUnmodifiedPreparedOutboundBatch([payload]);
      preparedBatch.entries[0]!.sourceIndex = 3;
      const onBatchExternalDeliveryConfirmed = vi.fn();
      const params = {
        cfg: {},
        channel: "matrix",
        to: "!destination:example",
        payloads: [payload],
        preparedBatch,
        onBatchExternalDeliveryConfirmed,
        deliveryQueueId: "durable-queue-id",
        session: { key: "agent:main:source", agentId: "main" },
        assertDirectAdapterHandoff: vi.fn(),
        assertTranscriptCurrent: vi.fn(),
        transcriptRoute: {
          sessionKey: "agent:main:matrix:group:destination",
          baseSessionKey: "agent:main:matrix:group:destination",
          peer: { kind: "group" as const, id: "destination" },
          chatType: "group" as const,
          from: "matrix:destination",
          to: "!destination:example",
        },
        transcriptExpectedGeneration: { sessionKey: "agent:main:source" },
      };
      await deliverOutboundPayloadsCore(params);
      if (confirmed) {
        expect(onBatchExternalDeliveryConfirmed).toHaveBeenCalledOnce();
        expect(mocks.commit).toHaveBeenCalledOnce();
        expect(mocks.commit.mock.calls[0]?.[0]).toMatchObject({
          deliveryId: "durable-queue-id",
          payloadIndex: 3,
          producer: params.session,
          payload,
          to: "!destination:example",
          threadId: "created-thread",
          assertDirectAdapterHandoff: params.assertDirectAdapterHandoff,
          assertCurrent: params.assertTranscriptCurrent,
        });
        expect(mocks.commit.mock.calls[0]?.[0].route).toBeUndefined();
        expect(mocks.commit.mock.calls[0]?.[0].expectedGeneration).toBeUndefined();
      } else {
        expect(onBatchExternalDeliveryConfirmed).not.toHaveBeenCalled();
        expect(mocks.commit).not.toHaveBeenCalled();
      }
    },
  );

  it("confirms batch external delivery before transcript commit settles", async () => {
    const events: string[] = [];
    let releaseCommit = () => {};
    const commitEntered = new Promise<void>((resolve) => {
      mocks.commit.mockImplementationOnce(async () => {
        events.push("commit-start");
        resolve();
        await new Promise<void>((done) => {
          releaseCommit = done;
        });
        events.push("commit-end");
        return { ok: true };
      });
    });
    const plugin = createOutboundTestPlugin({
      id: "matrix",
      outbound: {
        deliveryMode: "direct",
        sendText: async () => ({ channel: "matrix", messageId: "part-1" }),
      },
    });
    setActivePluginRegistry(createTestRegistry([{ pluginId: "matrix", source: "test", plugin }]));
    const payload = { text: "alert delivered" };
    const onBatchExternalDeliveryConfirmed = vi.fn(() => {
      events.push("batch-confirmed");
    });

    const delivery = deliverOutboundPayloadsCore({
      cfg: {},
      channel: "matrix",
      to: "!destination:example",
      payloads: [payload],
      preparedBatch: createUnmodifiedPreparedOutboundBatch([payload]),
      deliveryQueueId: "durable-queue-id",
      session: { key: "agent:main:source", agentId: "main" },
      onBatchExternalDeliveryConfirmed,
    });

    await commitEntered;
    expect(onBatchExternalDeliveryConfirmed).toHaveBeenCalledOnce();
    expect(events).toEqual(["batch-confirmed", "commit-start"]);

    releaseCommit();
    await delivery;
    expect(onBatchExternalDeliveryConfirmed).toHaveBeenCalledOnce();
    expect(events).toEqual(["batch-confirmed", "commit-start", "commit-end"]);
  });

  it("does not confirm batch delivery when a trailing payload returns no delivery identity", async () => {
    let callCount = 0;
    const plugin = createOutboundTestPlugin({
      id: "matrix",
      outbound: {
        deliveryMode: "direct",
        sendText: async () => ({ channel: "matrix", messageId: "unused" }),
        sendFormattedText: async () => {
          callCount += 1;
          return callCount === 1 ? [{ channel: "matrix", messageId: "part-1" }] : [];
        },
      },
    });
    setActivePluginRegistry(createTestRegistry([{ pluginId: "matrix", source: "test", plugin }]));
    const payloads = [{ text: "first" }, { text: "second-missing-identity" }];
    const onBatchExternalDeliveryConfirmed = vi.fn();

    await deliverOutboundPayloadsCore({
      cfg: {},
      channel: "matrix",
      to: "!destination:example",
      payloads,
      preparedBatch: createUnmodifiedPreparedOutboundBatch(payloads),
      onBatchExternalDeliveryConfirmed,
    });

    expect(onBatchExternalDeliveryConfirmed).not.toHaveBeenCalled();
  });

  it("defers uncertain delivery state until request start for wire-reporting adapters", async () => {
    const uncertainEvents: Array<"handoff" | "dispatch"> = [];
    const dispatchMock = vi.fn(async () => undefined);
    const plugin = createOutboundTestPlugin({
      id: "telegram",
      outbound: {
        deliveryMode: "direct",
        reportsPlatformRequestStart: true,
        sendText: async (ctx) => {
          expect(uncertainEvents).toEqual([]);
          await ctx.onPlatformSendDispatch?.();
          expect(uncertainEvents).toEqual([]);
          ctx.onPlatformRequestStart?.();
          expect(uncertainEvents).toEqual(["dispatch"]);
          return { channel: "telegram", messageId: "msg-1" };
        },
      },
    });
    setActivePluginRegistry(createTestRegistry([{ pluginId: "telegram", source: "test", plugin }]));
    const payload = { text: "alert" };

    await deliverOutboundPayloadsCore({
      cfg: {},
      channel: "telegram",
      to: "123456",
      payloads: [payload],
      preparedBatch: createUnmodifiedPreparedOutboundBatch([payload]),
      onPlatformSendDispatch: dispatchMock,
      onPlatformDeliveryUncertain: (reason) => uncertainEvents.push(reason),
    });

    expect(dispatchMock).toHaveBeenCalledOnce();
    expect(uncertainEvents).toEqual(["dispatch"]);
  });

  it("never reports uncertain delivery when a wire-reporting adapter fails pre-wire validation", async () => {
    const uncertainEvents: Array<"handoff" | "dispatch"> = [];
    const plugin = createOutboundTestPlugin({
      id: "telegram",
      outbound: {
        deliveryMode: "direct",
        reportsPlatformRequestStart: true,
        sendText: async () => {
          throw new Error('Telegram bot token missing for account "default"');
        },
      },
    });
    setActivePluginRegistry(createTestRegistry([{ pluginId: "telegram", source: "test", plugin }]));
    const payload = { text: "alert" };

    await expect(
      deliverOutboundPayloadsCore({
        cfg: {},
        channel: "telegram",
        to: "123456",
        payloads: [payload],
        preparedBatch: createUnmodifiedPreparedOutboundBatch([payload]),
        onPlatformDeliveryUncertain: (reason) => uncertainEvents.push(reason),
      }),
    ).rejects.toThrow('Telegram bot token missing for account "default"');

    expect(uncertainEvents).toEqual([]);
  });

  it("reports handoff on entry and dispatch on callback for non-wire-reporting adapters", async () => {
    const uncertainEvents: Array<"handoff" | "dispatch"> = [];
    const plugin = createOutboundTestPlugin({
      id: "signal",
      outbound: {
        deliveryMode: "direct",
        sendText: async (ctx) => {
          expect(uncertainEvents).toEqual(["handoff"]);
          await ctx.onPlatformSendDispatch?.();
          expect(uncertainEvents).toEqual(["handoff", "dispatch"]);
          return { channel: "signal", messageId: "sig-1" };
        },
      },
    });
    setActivePluginRegistry(createTestRegistry([{ pluginId: "signal", source: "test", plugin }]));
    const payload = { text: "alert" };

    await deliverOutboundPayloadsCore({
      cfg: {},
      channel: "signal",
      to: "+15550001111",
      payloads: [payload],
      preparedBatch: createUnmodifiedPreparedOutboundBatch([payload]),
      onPlatformDeliveryUncertain: (reason) => uncertainEvents.push(reason),
    });

    expect(uncertainEvents).toEqual(["handoff", "dispatch"]);
  });
});
