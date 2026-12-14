import { describe, expect, it, vi } from "vitest";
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
  await vi.waitFor(() => expect(delivered.length).toBeGreaterThan(0), { timeout: 2_000 });
  await new Promise((resolve) => setTimeout(resolve, 80));
  return delivered;
}

describe("WhatsApp inbound debounce", () => {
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
});
