import { isChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { chunkTextForOutbound } from "openclaw/plugin-sdk/text-chunking";
import { expect, it, vi } from "vitest";
import { installMatrixTestRuntime, resetMatrixTestStores } from "../test-runtime.js";
import { reconcileMatrixUnknownSend } from "./delivery-plan.js";
import { MatrixClient } from "./sdk.js";
import { sendMessageMatrix } from "./send.js";

let sequence = 0;
const lease = vi.hoisted(() => ({ client: undefined as MatrixClient | undefined }));
// mock-isolation: Supply the owned SDK client without starting shared-account polling.
vi.mock("./client.js", () => ({
  acquireSharedMatrixClient: () => ({
    client: lease.client,
    role: "transient",
    start: async () => {},
    release: async () => {},
  }),
}));

it.each(["success", "before first", "after first"] as const)(
  "preserves accepted events and stored transaction recovery (%s)",
  async (boundary) => {
    await resetMatrixTestStores();
    const queueId = `fixture-${++sequence}`;
    const text = createPluginRuntimeMock().channel.text;
    text.resolveChunkMode = () => "length";
    text.chunkMarkdownTextWithMode = (value, limit) => chunkTextForOutbound(value, limit);
    installMatrixTestRuntime({ channel: { text } });
    const events = new Map<string, string>();
    const requests: string[] = [];
    let recover = false;
    await withServer(
      (request, response) => {
        const url = request.url ?? "";
        response.setHeader("content-type", "application/json");
        request.resume();
        if (url.includes("/account/whoami")) {
          response.end(JSON.stringify({ user_id: "@bot:example.org", device_id: "fixture" }));
        } else if (url.includes("/state/m.room.encryption")) {
          response
            .writeHead(404)
            .end(JSON.stringify({ errcode: "M_NOT_FOUND", error: "unencrypted" }));
        } else if (request.method === "PUT" && url.includes("/send/m.room.message/")) {
          requests.push(url);
          if (
            !recover &&
            (boundary === "before first" || (boundary === "after first" && requests.length === 2))
          ) {
            response
              .writeHead(413)
              .end(JSON.stringify({ errcode: "M_TOO_LARGE", error: "event rejected" }));
          } else {
            const eventId = events.get(url) ?? `$accepted-${events.size + 1}`;
            events.set(url, eventId);
            response.end(JSON.stringify({ event_id: eventId }));
          }
        } else {
          response
            .writeHead(500)
            .end(JSON.stringify({ errcode: "M_UNKNOWN", error: "unexpected request" }));
        }
      },
      async (url) => {
        const client = new MatrixClient(url, "fixture-token", {
          userId: "@bot:example.org",
          deviceId: "fixture",
          encryption: false,
          autoBootstrapCrypto: false,
          ssrfPolicy: { allowPrivateNetwork: true },
        });
        lease.client = client;
        const cfg = { channels: { matrix: { textChunkLimit: 5 } } };
        const send = () =>
          sendMessageMatrix("!room:example.org", "AAAAA BBBBB", {
            client,
            cfg,
            accountId: "default",
            deliveryQueueId: queueId,
            deliveryPartIndex: 0,
            deliveryPartCount: 1,
          });
        try {
          if (boundary === "success") {
            await expect(send()).resolves.toMatchObject({ messageId: "$accepted-2" });
            expect(events.size).toBe(2);
            return;
          }
          const error: unknown = await send().catch((failure: unknown) => failure);
          if (boundary === "before first") {
            expect(error).toMatchObject({ errcode: "M_TOO_LARGE" });
            expect(isChannelPartialDeliveryError(error)).toBe(false);
            expect(events.size).toBe(0);
            return;
          }
          expect(isChannelPartialDeliveryError(error)).toBe(true);
          expect(error).toMatchObject({
            cause: { errcode: "M_TOO_LARGE" },
            deliveryResult: {
              messageIds: ["$accepted-1"],
              content: "AAAAA",
              visibleReplySent: true,
              receipt: {
                platformMessageIds: ["$accepted-1"],
                primaryPlatformMessageId: "$accepted-1",
              },
            },
          });
          expect(error).not.toHaveProperty("errcode");
          expect(events.size).toBe(1);
          await resetMatrixTestStores();
          recover = true;
          const recovered = await reconcileMatrixUnknownSend({
            cfg,
            queueId,
            channel: "matrix",
            to: "!room:example.org",
            accountId: "default",
            enqueuedAt: 1,
            payloads: [{ text: "AAAAA BBBBB" }],
            retryCount: 0,
          });
          expect(recovered).toMatchObject({
            status: "sent",
            receipt: { platformMessageIds: ["$accepted-1", "$accepted-2"] },
          });
          expect(requests.slice(2)).toEqual(requests.slice(0, 2));
          expect(events.size).toBe(2);
        } finally {
          lease.client = undefined;
          await client.stopWithoutPersist();
        }
      },
    );
  },
);
