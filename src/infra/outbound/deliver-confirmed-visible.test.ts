import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMessageReceiptFromOutboundResults } from "../../channels/message/receipt.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import type * as ConfirmedVisibleMessage from "../../sessions/confirmed-visible-message.js";
import type { commitConfirmedVisibleMessage } from "../../sessions/confirmed-visible-message.js";
import { createOutboundTestPlugin, createTestRegistry } from "../../test-utils/channel-plugins.js";
import { deliverOutboundPayloadsCore } from "./deliver-core.js";
import { routeFixture } from "./outbound-session.test-helpers.js";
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

  it.each(["message", "address"] as const)(
    "records only the resolved thread for each payload with %s addressing",
    async (threadAddressing) => {
      const sent: (string | null | undefined)[] = [];
      const plugin = createOutboundTestPlugin({
        id: "slack",
        outbound: {
          deliveryMode: "direct",
          sendText: async ({ replyToId }) => {
            sent.push(replyToId);
            const result = { channel: "slack", messageId: String(sent.length) };
            if (replyToId !== "222.333") {
              return result;
            }
            return {
              ...result,
              receipt: createMessageReceiptFromOutboundResults({
                results: [result],
                threadId: "333.444",
              }),
            };
          },
        },
      });
      plugin.threading = { threadAddressing };
      setActivePluginRegistry(createTestRegistry([{ pluginId: "slack", source: "test", plugin }]));
      const payloads = [
        { text: "first" },
        { text: "second" },
        { text: "third", replyToId: "222.333" },
      ];
      const route = routeFixture({
        sessionKey: "agent:main:slack:channel:c12345678:thread:111.222",
        baseSessionKey: "agent:main:slack:channel:c12345678",
        to: "channel:C12345678",
        threadId: "111.222",
      });
      await deliverOutboundPayloadsCore({
        cfg: {},
        channel: "slack",
        to: "channel:C12345678",
        payloads,
        preparedBatch: createUnmodifiedPreparedOutboundBatch(payloads),
        reply: { source: "implicit", replyToId: "111.222", mode: "first" },
        transcriptRoute: route,
        transcriptExpectedGeneration: { sessionKey: route.sessionKey },
      });
      expect(mocks.commit.mock.calls[0]?.[0].expectedGeneration?.sessionKey).toBe(route.sessionKey);
      expect(mocks.commit.mock.calls[0]?.[0].route).toBe(route);
      expect(mocks.commit.mock.calls[2]?.[0].route).toBe(
        threadAddressing === "message" ? undefined : route,
      );
      expect(sent).toEqual(["111.222", undefined, "222.333"]);
      expect(mocks.commit.mock.calls.map(([params]) => params.threadId)).toEqual(
        threadAddressing === "message"
          ? ["111.222", undefined, "333.444"]
          : [undefined, undefined, undefined],
      );
    },
  );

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
      const params = {
        cfg: {},
        channel: "matrix",
        to: "!destination:example",
        payloads: [payload],
        preparedBatch,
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
        expect(mocks.commit).not.toHaveBeenCalled();
      }
    },
  );
});
