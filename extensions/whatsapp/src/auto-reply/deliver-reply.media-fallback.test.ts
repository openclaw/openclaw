import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { loadWebMedia } from "openclaw/plugin-sdk/web-media";
import { expect, it, vi } from "vitest";
import { createTestWebInboundMessage } from "../inbound/test-message.test-helper.js";
import {
  createWhatsAppReplyTransportContext,
  deliverWebReply,
  type WhatsAppReplyTransportContext,
} from "./deliver-reply.js";

vi.mock("openclaw/plugin-sdk/web-media", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/web-media")>()),
  loadWebMedia: vi.fn(),
}));

function attemptReply(
  sendMedia: WhatsAppReplyTransportContext["sendMedia"],
  retryable: boolean | "when_connected" = true,
) {
  const offline = new PlatformMessageNotDispatchedError("No active socket", {
    cause: new Error(),
    retryable,
  });
  const reply = vi.fn().mockRejectedValue(offline);
  const msg = createTestWebInboundMessage({ platform: { sendMedia, reply } });
  const delivery = deliverWebReply({
    replyResult: { text: "caption", mediaUrl: "https://example.com/photo.jpg" },
    transport: createWhatsAppReplyTransportContext(msg),
    maxMediaBytes: 1024,
    textLimit: 200,
    replyLogger: { info: vi.fn(), warn: vi.fn() },
  });

  return { delivery, reply, offline };
}

function loadImage() {
  vi.mocked(loadWebMedia).mockResolvedValueOnce({
    buffer: Buffer.from("image"),
    contentType: "image/jpeg",
    kind: "image",
  });
}

it.each([
  { media: "when_connected", fallback: "when_connected", retryable: "when_connected" },
  { media: "when_connected", fallback: true, retryable: true },
  { media: true, fallback: "when_connected", retryable: true },
  { media: true, fallback: true, retryable: true },
  { media: false, fallback: true, retryable: false },
  { media: true, fallback: false, retryable: false },
] as const)(
  "keeps the reply undispatched with retry flags media=$media and fallback=$fallback",
  async ({ media, fallback, retryable }) => {
    loadImage();
    const upload = new PlatformMessageNotDispatchedError("Upload failed", {
      cause: new Error(),
      retryable: media,
    });
    const sendMedia = vi.fn().mockRejectedValue(upload);
    const { delivery, reply } = attemptReply(sendMedia, fallback);

    await expect(delivery).rejects.toBeInstanceOf(PlatformMessageNotDispatchedError);
    await expect(delivery).rejects.toMatchObject({ retryable: retryable !== false });
    if (retryable === "when_connected") {
      await expect(delivery).rejects.toHaveProperty("retryWhenConnected", true);
    } else {
      await expect(delivery).rejects.not.toHaveProperty("retryWhenConnected");
    }
    expect(sendMedia).toHaveBeenCalledOnce();
    expect(reply).toHaveBeenCalledOnce();
  },
);

it("preserves an unconfirmed media send when the text fallback cannot dispatch", async () => {
  loadImage();
  const disconnect = new Error("Connection closed during send");
  const sendMedia = vi.fn().mockRejectedValue(disconnect);
  const { delivery, reply, offline } = attemptReply(sendMedia);
  await expect(delivery).rejects.toMatchObject({ errors: [disconnect, offline] });
  expect(sendMedia).toHaveBeenCalledOnce();
  expect(reply).toHaveBeenCalledWith("caption\n⚠️ Media failed.", undefined);
});

it("reports only the unsent fallback when loading failed before the media send", async () => {
  vi.mocked(loadWebMedia).mockRejectedValueOnce(new Error("Media unavailable"));
  const sendMedia = vi.fn();
  const { delivery, reply, offline } = attemptReply(sendMedia);

  await expect(delivery).rejects.toBe(offline);
  expect(sendMedia).not.toHaveBeenCalled();
  expect(reply).toHaveBeenCalledOnce();
});
