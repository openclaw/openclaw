import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import * as whatsappRuntime from "../runtime.js";
import { createWhatsAppInboundMessageDebouncer } from "./message-debounce.js";
import { createTestWebInboundMessage } from "./test-message.test-helper.js";

const JID = "1@s.whatsapp.net";

async function deliver(
  entries: ReadonlyArray<{ id: string; forwarded?: true }>,
): Promise<Array<{ body: string; forwarded?: true }>> {
  const delivered: Array<{ body: string; forwarded?: true }> = [];
  const debouncer = createWhatsAppInboundMessageDebouncer({
    resolveDebounceMs: () => 20,
    markRead: vi.fn(async () => {}),
    onError: vi.fn(),
    onPendingWorkChanged: () => {},
    onMessage: async (msg) => {
      delivered.push({ body: msg.payload.body, forwarded: msg.forwarded });
    },
  });
  for (const [index, { id, forwarded }] of entries.entries()) {
    await debouncer.enqueue({
      ...createTestWebInboundMessage({
        event: { id, timestamp: index + 1 },
        payload: { body: id },
        admission: { conversation: { id: JID } },
      }),
      forwarded,
      receiveOrder: index + 1,
      readReceipt: { remoteJid: JID, id },
    });
  }
  await vi.waitFor(() => expect(delivered.length).toBeGreaterThanOrEqual(entries.length), {
    timeout: 2_000,
  });
  return delivered;
}

describe("WhatsApp inbound debounce", () => {
  it.each([
    ["What is the order number? Answer unknown if missing.", false],
    ["What is the order number? Answer N/A if missing.", false],
    ["See https://example.test/orders/8431", false],
    ["Which order is in /orders/8431?", false],
    ["/status", true],
    ["@bot /stop!!!", true],
    ["//fresh", true],
    ["@Orders /new", true],
    ["What is the order number? Answer N/A if missing.", false, "quoted"],
    ["What is the order number? Answer N/A if missing.", false, "native"],
  ])("orders follow-ups: %s, %s, %s", async (body, command, mediaOrigin?: string) => {
    const runtime = vi
      .spyOn(whatsappRuntime, "getWhatsAppChannelRuntime")
      .mockReturnValue(createPluginRuntimeMock().channel);
    onTestFinished(() => runtime.mockRestore());
    const delivered: Array<{ body: string; images?: Array<string | undefined> }> = [];
    const debouncer = createWhatsAppInboundMessageDebouncer({
      resolveDebounceMs: () => undefined,
      resolveConfig: () => ({
        messages: { groupChat: { mentionPatterns: ["@bot"] } },
        session: { resetTriggers: ["//fresh"] },
        ...(body === "@Orders /new" && {
          agents: {
            entries: {
              main: {},
              orders: { groupChat: { mentionPatterns: ["@Orders"] } },
            },
          },
          bindings: [
            {
              agentId: "orders",
              match: { channel: "whatsapp", peer: { kind: "group", id: "order-group@g.us" } },
            },
          ],
        }),
      }),
      markRead: async () => {},
      onError: (error) => {
        throw error;
      },
      onPendingWorkChanged: () => {},
      onMessage: async (msg) => {
        delivered.push({
          body: msg.payload.body,
          images: msg.payload.albumMedia?.map((media) => media.messageId),
        });
      },
    });
    try {
      for (const index of [0, 1]) {
        await debouncer.enqueue({
          ...createTestWebInboundMessage({
            event: { id: `photo-${index}` },
            payload: {
              body: index === 0 ? "Order 8431" : "",
              media: { path: `/photo-${index}.png`, type: "image/png" },
            },
            admission: { conversation: { id: "order-group@g.us", kind: "group" } },
          }),
          album: { id: "album", index, header: false },
        });
      }
      await debouncer.enqueue(
        createTestWebInboundMessage({
          payload: {
            body,
            media: mediaOrigin ? { path: "/follow-up.png", type: "image/png" } : undefined,
            channelStructuredContext:
              mediaOrigin === "native"
                ? [{ label: "WhatsApp media", type: "media", payload: { kind: "image" } }]
                : undefined,
          },
          quote: mediaOrigin
            ? { id: "photo-1", body: "<media:image>", media: { kind: "image" } }
            : undefined,
          admission: { conversation: { id: "order-group@g.us", kind: "group" } },
        }),
      );
      const album = { body: "Order 8431", images: ["photo-0", "photo-1"] };
      const question = { body, images: undefined };
      const bypassAlbum = command || mediaOrigin === "native";
      expect(delivered).toEqual(bypassAlbum ? [question] : [album, question]);
      await debouncer.drain();
      expect(delivered).toEqual(bypassAlbum ? [question, album] : [album, question]);
    } finally {
      await debouncer.drain();
    }
  });

  it.each([
    [
      "a forward followed by direct text",
      [{ id: "forwarded", forwarded: true as const }, { id: "direct" }],
      [
        { body: "forwarded", forwarded: true },
        { body: "direct", forwarded: undefined },
      ],
    ],
    [
      "direct text followed by a forward",
      [{ id: "direct" }, { id: "forwarded", forwarded: true as const }],
      [
        { body: "direct", forwarded: undefined },
        { body: "forwarded", forwarded: true },
      ],
    ],
  ])("keeps %s as two turns with their own forwarding status", async (_label, input, expected) => {
    expect(await deliver(input)).toEqual(expected);
  });

  it("marks every batched history part of a forwarded batch", async () => {
    const batches: Array<ReadonlyArray<{ id?: string; forwarded?: true }> | undefined> = [];
    const debouncer = createWhatsAppInboundMessageDebouncer({
      resolveDebounceMs: () => 20,
      markRead: vi.fn(async () => {}),
      onError: vi.fn(),
      onPendingWorkChanged: () => {},
      onMessage: async (msg) => {
        batches.push(msg.group?.batchedMessages);
      },
    });
    for (const [index, id] of ["forwarded-1", "forwarded-2"].entries()) {
      await debouncer.enqueue({
        ...createTestWebInboundMessage({
          event: { id, timestamp: index + 1 },
          payload: { body: id },
          admission: { conversation: { id: JID, kind: "group" } },
        }),
        forwarded: true,
        receiveOrder: index + 1,
        readReceipt: { remoteJid: JID, id },
      });
    }
    await vi.waitFor(() => expect(batches).toHaveLength(1), { timeout: 2_000 });

    expect(batches[0]?.map(({ id, forwarded }) => [id, forwarded])).toEqual([
      ["forwarded-1", true],
      ["forwarded-2", true],
    ]);
  });

  it("lets a withdrawal reach a forwarded text still inside the debounce window", async () => {
    const delivered: string[] = [];
    const debouncer = createWhatsAppInboundMessageDebouncer({
      resolveDebounceMs: () => 300,
      markRead: vi.fn(async () => {}),
      onError: vi.fn(),
      onPendingWorkChanged: () => {},
      onMessage: async (msg) => {
        delivered.push(msg.payload.body);
      },
    });
    const message = (revision?: "revoke") => ({
      ...createTestWebInboundMessage({
        event: { id: "forwarded", timestamp: revision ? 2 : 1, ...(revision ? { revision } : {}) },
        payload: { body: revision ? "" : "forwarded" },
        admission: { conversation: { id: JID } },
        platform: { sender: { jid: JID } },
      }),
      ...(revision ? {} : { forwarded: true as const }),
      receiveOrder: revision ? 2 : 1,
      readReceipt: { remoteJid: JID, id: "forwarded" },
    });
    await debouncer.enqueue(message());
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
    expect(delivered).toEqual([]);
    await debouncer.enqueue(message("revoke"));
    await debouncer.drain();
    expect(delivered).toEqual([]);
  });
});
