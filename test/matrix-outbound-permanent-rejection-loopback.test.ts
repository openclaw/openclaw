import { createServer } from "node:http";
import { sendDurableMessageBatch } from "openclaw/plugin-sdk/channel-outbound";
import {
  createEmptyPluginRegistry,
  createOutboundTestPlugin,
  createTestRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/channel-test-helpers";
import { drainPendingDeliveries } from "openclaw/plugin-sdk/delivery-queue-runtime";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import {
  closeOpenClawAgentDatabasesForTest,
  closeOpenClawStateDatabaseForTest,
} from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { withStateDirEnv } from "openclaw/plugin-sdk/test-env";
import { expect, it, vi } from "vitest";
import { MatrixClient } from "../extensions/matrix/test-api.js";
import { getDeliveryQueueEntryStatus } from "../src/infra/delivery-queue-sqlite.test-support.js";
import { OUTBOUND_DELIVERY_QUEUE_NAME } from "../src/infra/outbound/delivery-queue-media-staging.js";
import { listenLoopback, readBody, replyJson } from "./telegram-http.test-support.js";

const closeDatabases = () => {
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
};

it("retires a real Matrix send refusal and delivers the next queued entry across database reopen", async () => {
  let sends = 0;
  const server = createServer((request, response) =>
    readBody(request, () => {
      if (request.url?.includes("/send/")) {
        sends += 1;
        replyJson(
          response,
          sends === 1
            ? {
                errcode: "M_FORBIDDEN",
                error: "User @bot:example.org not in room !room:example.org",
              }
            : { event_id: "$later" },
          sends === 1 ? 403 : 200,
        );
      } else {
        replyJson(response, { errcode: "M_NOT_FOUND", error: "No encryption state" }, 404);
      }
    }),
  );
  const transport = await listenLoopback(server);
  try {
    await withStateDirEnv("openclaw-matrix-refusal-", async ({ stateDir }) => {
      const client = new MatrixClient(transport.url, "synthetic-loopback-token", {
        userId: "@bot:example.org",
        deviceId: "FIXTURE",
        ssrfPolicy: { allowPrivateNetwork: true },
      });
      let released = false;
      const plugin = createOutboundTestPlugin({
        id: "matrix",
        outbound: {
          deliveryMode: "direct",
          sendText: async ({ text }) => {
            if (!released) {
              throw new PlatformMessageNotDispatchedError("staged", { cause: undefined });
            }
            return {
              channel: "matrix",
              messageId: await client.sendMessage("!room:example.org", {
                msgtype: "m.text",
                body: text,
              }),
            };
          },
        },
      });
      plugin.config.listAccountIds = () => ["default"];
      setActivePluginRegistry(createTestRegistry([{ pluginId: "matrix", plugin, source: "test" }]));
      const cfg = { channels: { matrix: { enabled: true } } };
      const first = "matrix-loopback-first";
      const later = "matrix-loopback-later";
      try {
        for (const id of [first, later]) {
          const staged = await sendDurableMessageBatch({
            cfg,
            channel: "matrix",
            to: "!room:example.org",
            durability: "required",
            deliveryIntentId: id,
            completionRetention: { idPrefix: "matrix-loopback-", maxAgeMs: 60000, maxEntries: 10 },
            payloads: [{ text: "fixture" }],
          });
          expect(staged.status).toBe("failed");
          expect(
            getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, id, stateDir),
            JSON.stringify(staged),
          ).toBe("pending");
        }
        expect(sends).toBe(0);
        released = true;
        const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
        const drain = () =>
          drainPendingDeliveries({
            cfg,
            stateDir,
            drainKey: "matrix:default",
            logLabel: "Matrix loopback recovery",
            log,
            selectEntry: (entry) => ({ match: entry.channel === "matrix", bypassBackoff: true }),
          });
        await drain();
        expect(sends, JSON.stringify(log.warn.mock.calls)).toBe(2);
        expect(getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, first, stateDir)).toBe(
          "failed",
        );
        expect(getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, later, stateDir)).toBe(
          "completed",
        );
        closeDatabases();
        await drain();
        expect(sends).toBe(2);
        expect(getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, first, stateDir)).toBe(
          "failed",
        );
      } finally {
        client.stop();
        closeDatabases();
        resetPluginRuntimeStateForTest();
        setActivePluginRegistry(createEmptyPluginRegistry());
      }
    });
  } finally {
    await transport.close();
  }
});
