import { beforeEach, describe, expect, it, vi } from "vitest";
import { whatsappOutboundBase } from "./outbound-base.js";
import * as mediaContract from "./outbound-media-contract.js";
import { createWhatsAppPollFixture } from "./outbound-test-support.js";
import { cacheInboundMessageMeta } from "./quoted-message.js";
import { sendMessageWhatsApp as sendMessage, sendPollWhatsApp as sendPoll } from "./send.js";

type MockWithCalls = {
  mock: { calls: unknown[][] };
};

function sendMessageOptionsAt(
  mock: MockWithCalls,
  index: number,
  expectedTo: string,
  expectedText: string,
): Record<string, unknown> {
  const call = mock.mock.calls[index];
  expect(call?.[0]).toBe(expectedTo);
  expect(call?.[1]).toBe(expectedText);
  const options = call?.[2];
  if (
    options === undefined ||
    options === null ||
    typeof options !== "object" ||
    Array.isArray(options)
  ) {
    throw new Error(`expected send call ${index} to include options`);
  }
  return options as Record<string, unknown>;
}

vi.mock("./send.js", () => ({
  sendMessageWhatsApp: vi.fn(),
  sendPollWhatsApp: vi.fn(),
}));
vi.mock("./runtime.js", () => ({
  getWhatsAppRuntime: () => ({ logging: { shouldLogVerbose: () => false } }),
}));

function createSendMessageMock(messageId = "msg-1", toJid = "15551234567@s.whatsapp.net") {
  return vi.fn(async () => ({ messageId, toJid }));
}

function createOutbound(send: typeof sendMessage) {
  vi.mocked(sendMessage).mockImplementation(send);
  const defaults = { cfg: {}, to: "whatsapp:+15551234567", text: "", deps: { sendWhatsApp: send } };
  return {
    sendText: (params: Partial<Parameters<NonNullable<typeof whatsappOutboundBase.sendText>>[0]>) =>
      whatsappOutboundBase.sendText!({ ...defaults, ...params }),
    sendMedia: (
      params: Partial<Parameters<NonNullable<typeof whatsappOutboundBase.sendMedia>>[0]>,
    ) => whatsappOutboundBase.sendMedia!({ ...defaults, ...params }),
    sendPayload: (
      params: Omit<Parameters<typeof whatsappOutboundBase.sendPayload>[0], "cfg" | "to" | "text"> &
        Partial<
          Pick<Parameters<typeof whatsappOutboundBase.sendPayload>[0], "cfg" | "to" | "text">
        >,
    ) => whatsappOutboundBase.sendPayload({ ...defaults, ...params }),
  };
}

describe("whatsappOutboundBase", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  it("forwards mediaLocalRoots to sendMessageWhatsApp", async () => {
    const sendMessageWhatsApp = createSendMessageMock();
    const outbound = createOutbound(sendMessageWhatsApp);
    const mediaLocalRoots = ["/tmp/workspace"];

    const result = await outbound.sendMedia!({
      text: "photo",
      mediaUrl: "/tmp/workspace/photo.png",
      mediaLocalRoots,
      accountId: "default",
      gifPlayback: false,
    });

    const options = sendMessageOptionsAt(sendMessageWhatsApp, 0, "whatsapp:+15551234567", "photo");
    expect(options.verbose).toBe(false);
    expect(options.mediaUrl).toBe("/tmp/workspace/photo.png");
    expect(options.mediaLocalRoots).toBe(mediaLocalRoots);
    expect(options.accountId).toBe("default");
    expect(options.gifPlayback).toBe(false);
    expect(result.channel).toBe("whatsapp");
    expect(result.messageId).toBe("msg-1");
  });

  it.each([
    { name: "true", audioAsVoice: true, hasOption: true },
    { name: "false", audioAsVoice: false, hasOption: true },
    { name: "omitted", audioAsVoice: undefined, hasOption: false },
  ])("forwards audioAsVoice when $name", async ({ audioAsVoice, hasOption }) => {
    const sendMessageWhatsApp = createSendMessageMock("msg-voice");
    const outbound = createOutbound(sendMessageWhatsApp);

    await outbound.sendMedia!({
      text: "voice",
      mediaUrl: "/tmp/workspace/voice.ogg",
      ...(audioAsVoice === undefined ? {} : { audioAsVoice }),
      accountId: "default",
    });

    const options = sendMessageOptionsAt(sendMessageWhatsApp, 0, "whatsapp:+15551234567", "voice");
    expect(options.mediaUrl).toBe("/tmp/workspace/voice.ogg");
    expect(Object.hasOwn(options, "audioAsVoice")).toBe(hasOption);
    expect(options.audioAsVoice).toBe(audioAsVoice);
    expect(options.accountId).toBe("default");
  });

  it("forwards internal send progress with channel identity", async () => {
    const sendMessageWhatsApp = vi.fn(async (_to, _text, options) => {
      await options.onDeliveryResult?.({
        messageId: "msg-voice",
        toJid: "15551234567@s.whatsapp.net",
      });
      return {
        messageId: "msg-caption",
        toJid: "15551234567@s.whatsapp.net",
      };
    });
    const outbound = createOutbound(sendMessageWhatsApp);
    const onDeliveryResult = vi.fn();

    await outbound.sendMedia!({
      deps: undefined,
      text: "voice",
      mediaUrl: "/tmp/voice.ogg",
      onDeliveryResult,
    });

    expect(onDeliveryResult).toHaveBeenCalledWith({
      channel: "whatsapp",
      messageId: "msg-voice",
      toJid: "15551234567@s.whatsapp.net",
    });
  });

  it("resolves media quotes before caption normalization can expire the cache", async () => {
    let now = 1_000_000;
    const dateNow = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      cacheInboundMessageMeta("default", "15551234567@s.whatsapp.net", "reply-near-expiry", {
        participant: "111@s.whatsapp.net",
        body: "cached quote body",
      });
      now += 10 * 60 * 1000 - 1;
      const liveSender = createSendMessageMock("live-message");
      const dependencySender = createSendMessageMock("dependency-message");
      const normalizeText = mediaContract.normalizeWhatsAppPayloadTextPreservingIndentation;
      vi.spyOn(
        mediaContract,
        "normalizeWhatsAppPayloadTextPreservingIndentation",
      ).mockImplementation((text) => {
        now += 2;
        return normalizeText(text);
      });
      const outbound = createOutbound(liveSender);

      await outbound.sendMedia!({
        text: "caption",
        mediaUrl: "fixture://photo.png",
        accountId: "default",
        deps: { sendWhatsApp: dependencySender },
        replyToId: "reply-near-expiry",
      });

      expect(dependencySender).not.toHaveBeenCalled();
      const options = sendMessageOptionsAt(liveSender, 0, "whatsapp:+15551234567", "caption");
      expect(options.quotedMessageKey).toEqual({
        id: "reply-near-expiry",
        remoteJid: "15551234567@s.whatsapp.net",
        fromMe: false,
        participant: "111@s.whatsapp.net",
        messageText: "cached quote body",
      });
    } finally {
      vi.mocked(mediaContract.normalizeWhatsAppPayloadTextPreservingIndentation).mockRestore();
      dateNow.mockRestore();
    }
  });

  it("returns a real platform identity for routed error payloads", async () => {
    const sendMessageWhatsApp = createSendMessageMock("msg-error-1");
    const outbound = createOutbound(sendMessageWhatsApp);

    const result = await outbound.sendPayload!({
      payload: { text: "⚠️ the run ended without an answer", isError: true },
    });

    expect(sendMessageWhatsApp).toHaveBeenCalledTimes(1);
    expect(result.messageId).toBe("msg-error-1");
  });

  it("prefers normalized mediaUrls over legacy mediaUrl", async () => {
    const sendMessageWhatsApp = createSendMessageMock();
    const outbound = createOutbound(sendMessageWhatsApp);

    await outbound.sendPayload!({
      payload: {
        text: "\n\ncaption",
        mediaUrl: "/tmp/primary.ogg",
        mediaUrls: [" /tmp/secondary.ogg ", "/tmp/secondary.ogg", " /tmp/third.ogg "],
      },
    });

    const firstOptions = sendMessageOptionsAt(
      sendMessageWhatsApp,
      0,
      "whatsapp:+15551234567",
      "caption",
    );
    expect(firstOptions.mediaUrl).toBe("/tmp/secondary.ogg");
    const secondOptions = sendMessageOptionsAt(sendMessageWhatsApp, 1, "whatsapp:+15551234567", "");
    expect(secondOptions.mediaUrl).toBe("/tmp/third.ogg");
    expect(sendMessageWhatsApp).toHaveBeenCalledTimes(2);
  });

  it.each([
    { name: "mediaUrls is omitted", mediaUrls: undefined },
    { name: "mediaUrls contains only whitespace", mediaUrls: ["   "] },
  ])("falls back to legacy mediaUrl when $name", async ({ mediaUrls }) => {
    const sendMessageWhatsApp = createSendMessageMock();
    const outbound = createOutbound(sendMessageWhatsApp);

    await outbound.sendPayload!({
      payload: {
        text: "caption",
        mediaUrl: " /tmp/legacy.ogg ",
        ...(mediaUrls === undefined ? {} : { mediaUrls }),
      },
    });

    const options = sendMessageOptionsAt(
      sendMessageWhatsApp,
      0,
      "whatsapp:+15551234567",
      "caption",
    );
    expect(options.mediaUrl).toBe("/tmp/legacy.ogg");
    expect(sendMessageWhatsApp).toHaveBeenCalledTimes(1);
  });

  it("rejects structured-only payloads instead of reporting an empty successful send", async () => {
    const sendMessageWhatsApp = createSendMessageMock();
    const outbound = createOutbound(sendMessageWhatsApp);

    await expect(
      outbound.sendPayload!({
        payload: {
          channelData: { kind: "structured-only" },
        },
      }),
    ).rejects.toThrow(
      "WhatsApp sendPayload does not support structured-only payloads without text or media.",
    );
    expect(sendMessageWhatsApp).not.toHaveBeenCalled();
  });

  it("threads cfg into sendPollWhatsApp call", async () => {
    const sendPollWhatsApp = vi.fn(async () => ({
      messageId: "wa-poll-1",
      toJid: "1555@s.whatsapp.net",
    }));
    vi.mocked(sendPoll).mockImplementation(sendPollWhatsApp);
    const outbound = whatsappOutboundBase;
    const { cfg, poll, to, accountId } = createWhatsAppPollFixture();

    const result = await outbound.sendPoll!({
      cfg,
      to,
      poll,
      accountId,
    });

    expect(sendPollWhatsApp).toHaveBeenCalledWith(to, poll, {
      verbose: false,
      accountId,
      cfg,
    });
    expect(result).toEqual({
      channel: "whatsapp",
      messageId: "wa-poll-1",
      toJid: "1555@s.whatsapp.net",
    });
  });
});
