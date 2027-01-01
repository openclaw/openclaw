import type { AnyMessageContent, MiscMessageGenerationOptions, WAMessage, WASocket } from "baileys";
import { isChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import {
  sendDurableMessageBatch as sendBatch,
  type MessageReceipt,
  type ChannelMessageSendResult,
} from "openclaw/plugin-sdk/channel-outbound";
import {
  createEmptyPluginRegistry,
  createOutboundTestPlugin,
  createTestRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/channel-test-helpers";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { drainPendingDeliveries } from "openclaw/plugin-sdk/delivery-queue-runtime";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import * as keyedQueue from "openclaw/plugin-sdk/keyed-async-queue";
import { setReplyPayloadMetadata } from "openclaw/plugin-sdk/reply-payload-testing";
import { withStateDirEnv } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deliverWebReply } from "./auto-reply/deliver-reply.js";
import { whatsappChannelOutbound as outbound, whatsappMessageAdapter } from "./channel-outbound.js";
import { createWebSendApi } from "./inbound/send-api.js";
import { normalizeWhatsAppSendResult } from "./inbound/send-result.js";
import { createAcceptedWhatsAppSendResult as acceptedSend } from "./inbound/send-result.test-helper.js";
import { createWhatsAppSocketSender } from "./inbound/socket-send.js";
import type { ActiveWebListener } from "./inbound/types.js";
import {
  cacheInboundMessageEdit,
  cacheInboundMessageMeta,
  lookupInboundMessageMeta,
  resolveQuotedMessageOptionsForSend,
} from "./quoted-message.js";

const mocks = vi.hoisted(() => ({
  controllers: new Map<string, unknown>(),
  loadOutboundMediaFromUrl: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/channel-activity-runtime", async () => {
  const actual = await vi.importActual<
    typeof import("openclaw/plugin-sdk/channel-activity-runtime")
  >("openclaw/plugin-sdk/channel-activity-runtime");
  return { ...actual, recordChannelActivity: vi.fn() };
});

vi.mock("openclaw/plugin-sdk/outbound-media", async () => {
  const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/outbound-media")>(
    "openclaw/plugin-sdk/outbound-media",
  );
  return { ...actual, loadOutboundMediaFromUrl: mocks.loadOutboundMediaFromUrl };
});

// mock-isolation: Resolve only the synthetic active listeners owned by this delivery suite.
vi.mock("./connection-controller-runtime-context.js", () => ({
  getWhatsAppConnectionController: (accountId: string) => mocks.controllers.get(accountId) ?? null,
}));

const cfg = { channels: { whatsapp: {} } } as OpenClawConfig;
const accountId = "default";
const chunkConfig = { channels: { whatsapp: { textChunkLimit: 160 } } };
const oggOpus = `OggS${"\0".repeat(22)}\x01\x13OpusHead`.padEnd(64, "\0");
const mediaFixture = (
  kind: "document" | "image" | "audio",
  fileName: string,
  contentType: string,
  bytes: string,
) => ({ kind, fileName, contentType, buffer: Buffer.from(bytes) });

function installChunkSender(prefix: string) {
  const sendMessage = vi.fn<ActiveWebListener["sendMessage"]>();
  sendMessage.mockImplementation(async () =>
    acceptedSend("text", `${prefix}-${sendMessage.mock.calls.length}`),
  );
  mocks.controllers.set(accountId, {
    getActiveListener: () => ({ sendMessage, sendComposingTo: vi.fn() }),
  });
  return sendMessage;
}

async function drainDefaultWhatsAppDeliveries(stateDir: string) {
  const log = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  await drainPendingDeliveries({
    drainKey: `whatsapp:${accountId}`,
    logLabel: "WhatsApp reconnect drain",
    cfg,
    log,
    stateDir,
    selectEntry: (entry) => ({
      match:
        entry.channel === "whatsapp" && ((entry.accountId ?? "").trim() || accountId) === accountId,
      bypassBackoff:
        typeof entry.lastError === "string" &&
        entry.lastError.includes("No active WhatsApp Web listener"),
    }),
  });
  return log;
}

beforeEach(() => {
  mocks.controllers.clear();
  mocks.loadOutboundMediaFromUrl.mockReset();
  setActivePluginRegistry(
    createTestRegistry([
      {
        pluginId: "whatsapp",
        source: "test",
        plugin: {
          ...createOutboundTestPlugin({
            id: "whatsapp",
            outbound,
          }),
          message: whatsappMessageAdapter,
        },
      },
    ]),
  );
});

afterEach(() => {
  mocks.controllers.clear();
  resetPluginRuntimeStateForTest();
  setActivePluginRegistry(createEmptyPluginRegistry());
});

it.each(["batch", "payload"] as const)(
  "preserves styles and first-chunk quoting via %s",
  async (route) => {
    await withStateDirEnv("openclaw-whatsapp-styled-reply-", async () => {
      const prefix = route === "batch" ? "part" : "payload";
      const length = route === "batch" ? 340 : 4_200;
      const sendMessage = installChunkSender(prefix);
      const onDeliveryResult = vi.fn();
      const onPlatformSendDispatch = vi.fn(async () => {});
      const text = `**${"x".repeat(length)}**`;
      const common = {
        cfg: chunkConfig,
        to: "+1555",
        replyToId: "quoted",
        replyToMode: "first" as const,
        onDeliveryResult,
      };
      if (route === "batch") {
        const result = await sendBatch({
          ...common,
          channel: "whatsapp",
          payloads: [
            setReplyPayloadMetadata({ text, replyToId: "quoted" }, { replyToIdExplicit: false }),
          ],
          durability: "required",
        });
        expect(result.status).toBe("sent");
      } else {
        await outbound.sendPayload!({
          ...common,
          text,
          payload: { text },
          formatting: { textLimit: 80 },
          replyToIdSource: "implicit",
          onPlatformSendDispatch,
        });
      }
      const parts = sendMessage.mock.calls.map(([, part]) => part);
      if (route === "batch") {
        expect(parts).toEqual([158, 158, 24].map((size) => `*${"x".repeat(size)}*`));
        expect(
          onDeliveryResult.mock.calls.map(([progress]) =>
            progress.receipt?.parts.map((part: { replyToId?: string }) => part.replyToId),
          ),
        ).toEqual([["quoted"], [undefined], [undefined]]);
      } else {
        expect(parts.length).toBeGreaterThan(1);
        expect(parts.every((part) => /^\*x+\*$/.test(part) && part.length <= 80)).toBe(true);
        expect(parts.map((part) => part.slice(1, -1)).join("")).toBe("x".repeat(length));
        expect(onPlatformSendDispatch).toHaveBeenCalledTimes(parts.length);
      }
      expect(sendMessage.mock.calls.map((call) => call[4]?.quotedMessageKey?.id)).toEqual(
        parts.map((_, index) => (index === 0 ? "quoted" : undefined)),
      );
      expect(onDeliveryResult.mock.calls.map(([result]) => result.messageId)).toEqual(
        parts.map((_, index) => `${prefix}-${index + 1}`),
      );
    });
  },
);

it("preserves accepted receipts and callback order after caption failure", async () => {
  const order: string[] = [];
  const socketSend = vi.fn(async (jid: string, _content: AnyMessageContent) => {
    const sequence = socketSend.mock.calls.length;
    order.push(`socket:${sequence}`);
    if (sequence === 3) {
      throw new Error("fixture transport failed");
    }
    return {
      key: { id: `native-${sequence}`, remoteJid: jid, fromMe: true },
    } as WAMessage;
  });
  const sendApi = createWebSendApi({
    sock: {
      sendMessage: socketSend,
      sendPresenceUpdate: vi.fn(async () => undefined),
    },
    defaultAccountId: accountId,
  });
  mocks.controllers.set(accountId, {
    getActiveListener: () => sendApi,
  });
  const mediaAccess = {
    localRoots: ["/tmp/whatsapp-dispatch-fixture"],
    readFile: vi.fn(async () => Buffer.from("host-read")),
  };
  const mediaLocalRoots = ["/tmp/whatsapp-dispatch-legacy"];
  const mediaReadFile = vi.fn(async () => Buffer.from("legacy-read"));
  const media = {
    "fixture://forced.png": mediaFixture("image", "forced.png", "image/png", "png"),
    "fixture://voice.ogg": mediaFixture("audio", "voice.ogg", "audio/ogg", oggOpus),
  } as const;
  mocks.loadOutboundMediaFromUrl.mockImplementation(async (url: string) => {
    const fixture = media[url as keyof typeof media];
    if (!fixture) {
      throw new Error(`missing fixture: ${url}`);
    }
    return fixture;
  });
  type PayloadContext = Parameters<NonNullable<typeof outbound.sendPayload>>[0];
  const jid = "1555@s.whatsapp.net";
  const progress: string[] = [];
  const sendPayload = (payload: PayloadContext["payload"], extra: Partial<PayloadContext> = {}) =>
    outbound.sendPayload!({
      cfg,
      to: "+1555",
      payload,
      text: payload.text ?? "",
      mediaAccess,
      mediaLocalRoots,
      mediaReadFile,
      onPlatformSendDispatch: async () => {
        order.push("dispatch");
      },
      onDeliveryResult: async (result) => {
        progress.push(result.messageId);
        order.push("progress:" + result.messageId);
      },
      ...extra,
    });
  expect(
    await sendPayload(
      { text: "document", mediaUrl: "fixture://forced.png" },
      { forceDocument: true },
    ),
  ).toEqual({ channel: "whatsapp", messageId: "native-1", toJid: jid });
  const failure = await sendPayload({
    text: "caption fails after voice acceptance",
    mediaUrl: "fixture://voice.ogg",
  }).catch((error: unknown) => error);
  expect(progress).toEqual(Array.from({ length: 2 }, (_, index) => `native-${index + 1}`));
  expect(order).toEqual([
    ...Array.from({ length: 2 }, (_, index) => [
      "dispatch",
      `socket:${index + 1}`,
      `progress:native-${index + 1}`,
    ]).flat(),
    "dispatch",
    "socket:3",
  ]);
  expect(mocks.loadOutboundMediaFromUrl.mock.calls).toEqual(
    Object.keys(media).map((url, index) => [
      url,
      {
        maxBytes: 50 * 1024 * 1024,
        optimizeImages: index === 0 ? false : undefined,
        mediaAccess,
        mediaLocalRoots,
        mediaReadFile,
      },
    ]),
  );
  if (!isChannelPartialDeliveryError(failure)) {
    throw new Error("accepted fixture voice delivery did not preserve its receipt");
  }
  expect(failure.deliveryResult).toMatchObject({
    messageIds: ["native-2"],
    receipt: { platformMessageIds: ["native-2"] },
  });
  expect(failure).toHaveProperty(
    "cause",
    expect.objectContaining({
      message: "fixture transport failed",
    }),
  );
});

it.each(["abort", "transport"] as const)(
  "retains accepted chunks after a later %s failure",
  async (failure) => {
    await withStateDirEnv("openclaw-whatsapp-partial-reply-", async () => {
      const controller = new AbortController();
      const sendMessage = vi.fn<ActiveWebListener["sendMessage"]>(async () => {
        if (sendMessage.mock.calls.length > 1) {
          throw new Error("transport failed");
        }
        return acceptedSend("text", "accepted-first");
      });
      mocks.controllers.set(accountId, {
        getActiveListener: () => ({ sendMessage, sendComposingTo: vi.fn() }),
      });
      const result = await sendBatch({
        cfg: chunkConfig,
        channel: "whatsapp",
        to: "+1555",
        payloads: [{ text: `**${"x".repeat(340)}**` }],
        signal: controller.signal,
        onDeliveryResult: () => {
          if (failure === "abort") {
            controller.abort(new Error("cancelled after first part"));
          }
        },
        durability: "required",
      });
      expect(result).toMatchObject({
        status: "partial_failed",
        results: [{ messageId: "accepted-first" }],
        receipt: { platformMessageIds: ["accepted-first"] },
      });
      expect(sendMessage).toHaveBeenCalledTimes(failure === "abort" ? 1 : 2);
    });
  },
);

it("keeps pre-connect recovery replayable, then sends exactly once after connect", async () => {
  await withStateDirEnv("openclaw-whatsapp-delivery-recovery-", async ({ stateDir }) => {
    const initialResult = await sendBatch({
      cfg,
      channel: "whatsapp",
      to: "+1555",
      payloads: [{ text: "queued before listener startup" }],
      durability: "required",
    });
    expect(initialResult).toMatchObject({
      status: "failed",
      error: {
        cause: expect.any(PlatformMessageNotDispatchedError),
      },
    });

    for (let scan = 0; scan < 5; scan++) {
      const log = await drainDefaultWhatsAppDeliveries(stateDir);
      expect(log.info).toHaveBeenCalledWith(
        expect.stringContaining("deferred until the channel connects"),
      );
    }

    const sendMessage = installChunkSender("recovered");

    await drainDefaultWhatsAppDeliveries(stateDir);
    await drainDefaultWhatsAppDeliveries(stateDir);

    expect(sendMessage.mock.calls).toEqual([
      ["+1555", "queued before listener startup", undefined, undefined, { accountId }],
    ]);
  });
});

function installRawSocket() {
  const observed: Array<Parameters<WASocket["sendMessage"]>> = [];
  const raw = {
    sendMessage: vi.fn<WASocket["sendMessage"]>(async (...args) => {
      observed.push(structuredClone(args));
      return { key: { id: args[2]?.messageId, remoteJid: args[0] } } as WAMessage;
    }),
    sendPresenceUpdate: vi.fn(async () => {}),
    fetchAccountReachoutTimelock: vi.fn(async () => undefined),
  };
  const sender = createWhatsAppSocketSender(
    { authDir: "", logVerbose: () => {} },
    {
      getCurrentSock: () => raw as unknown as WASocket,
      rememberOutboundMessage: () => {},
      sendOperationTimeoutMs: 30_000,
    },
  );
  const api = createWebSendApi({ sock: sender.socketOperations, defaultAccountId: accountId });
  mocks.controllers.set(accountId, { getActiveListener: () => api });
  return { raw, sender, api, observed };
}

it.each([
  ["expiry", false],
  ["expiry", true],
  ["eviction", false],
  ["eviction", true],
] as const)("keeps captured media quotes after %s unless revoked (%s)", async (cause, revoked) => {
  const { raw, observed } = installRawSocket();
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const clock = vi.spyOn(Date, "now");
  const id = `prepared-${cause}-${revoked}`;
  cacheInboundMessageMeta(accountId, "277038292303944@lid", id, {
    participant: "1555@s.whatsapp.net",
    body: "original question",
    fromMe: true,
    media: { kind: "sticker", contentType: "image/webp" },
  });
  mocks.loadOutboundMediaFromUrl.mockImplementation(async () => {
    ready.resolve();
    await release.promise;
    return mediaFixture("document", "answer.pdf", "application/pdf", "document bytes");
  });
  const pending = outbound.sendMedia!({
    cfg,
    to: "+1555",
    text: "answer",
    mediaUrl: "fixture://answer.pdf",
    replyToId: id,
  });
  try {
    await Promise.race([
      ready.promise,
      pending.then(() => {
        throw new Error("media preparation was bypassed");
      }),
    ]);
    if (cause === "expiry") {
      clock.mockReturnValue(Date.now() + 10 * 60 * 1000 + 1);
    } else {
      for (let index = 0; index < 500; index += 1) {
        cacheInboundMessageMeta(accountId, "9999@s.whatsapp.net", `filler-${index}`, {
          body: "other",
        });
      }
    }
    expect(lookupInboundMessageMeta(accountId, "277038292303944@lid", id)).toBeUndefined();
    cacheInboundMessageEdit("other-account", "1555@s.whatsapp.net", id, null);
    cacheInboundMessageEdit(accountId, "1666@s.whatsapp.net", id, null);
    if (revoked) {
      cacheInboundMessageEdit(accountId, "1555@s.whatsapp.net", id, null);
    }
  } finally {
    release.resolve();
    try {
      await pending;
    } finally {
      clock.mockRestore();
    }
  }
  expect(observed).toHaveLength(1);
  expect(observed[0]?.[1]).toMatchObject({ caption: "answer" });
  expect(observed[0]?.[2]?.quoted).toEqual(
    revoked
      ? undefined
      : {
          key: {
            id,
            remoteJid: "1555@s.whatsapp.net",
            participant: "1555@s.whatsapp.net",
            fromMe: true,
          },
          message: { conversation: "original question\n<media:sticker>" },
        },
  );
  if (!revoked) {
    const options = raw.sendMessage.mock.calls[0]?.[2];
    cacheInboundMessageEdit(accountId, "1555@s.whatsapp.net", id, null);
    expect(resolveQuotedMessageOptionsForSend(options)).toBe(options);
  }
});

it.each(["registered", "immediate", "uncached"] as const)(
  "reports actual quote absence after %s readiness",
  async (route) => {
    const { raw, sender, observed } = installRawSocket();
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const id = `readiness-${route}`;
    const jid = "1555@s.whatsapp.net";
    if (route !== "uncached") {
      cacheInboundMessageMeta(accountId, jid, id, { body: "question" });
    }
    raw.fetchAccountReachoutTimelock.mockImplementationOnce(async () => {
      ready.resolve();
      await release.promise;
      return undefined;
    });
    const pending =
      route !== "immediate"
        ? whatsappMessageAdapter.send!.text!({ cfg, to: "+1555", text: "answer", replyToId: id })
        : deliverWebReply({
            replyResult: { text: "answer", replyToId: id },
            transport: {
              accountId,
              replyToMode: "all",
              conversationId: "+1555",
              conversationKind: "direct",
              chatJid: jid,
              recipientJid: "1999@s.whatsapp.net",
              reply: async (text, options) =>
                normalizeWhatsAppSendResult(
                  await sender.sendTrackedMessage(jid, { text }, options),
                  "text",
                ),
              sendMedia: async () => {
                throw new Error("unexpected media");
              },
            },
            maxMediaBytes: 1024,
            textLimit: 80,
            replyLogger: { info: () => {}, warn: () => {} },
          });
    try {
      await Promise.race([
        ready.promise,
        pending.then(() => {
          throw new Error("readiness was bypassed");
        }),
      ]);
      expect(raw.sendMessage).not.toHaveBeenCalled();
      if (route !== "uncached") {
        cacheInboundMessageEdit(accountId, jid, id, null);
      }
    } finally {
      release.resolve();
      await pending;
    }
    expect(observed).toEqual([[jid, { text: "answer" }, { messageId: expect.any(String) }]]);
    if (route !== "immediate") {
      const result = await pending;
      expect(result.receipt.replyToId).toBeUndefined();
      expect(
        result.receipt.parts.map((part) => [
          part.platformMessageId,
          part.replyToId,
          part.nativeReplyAbsent,
        ]),
      ).toEqual([[observed[0]?.[2]?.messageId, undefined, true]]);
    }
  },
);

it("drops revoked quotes after real FIFO enqueue without changing the earlier handoff", async () => {
  const { raw, api, observed } = installRawSocket();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const enqueued = Promise.withResolvers<void>();
  const jid = "1555@s.whatsapp.net";
  cacheInboundMessageMeta(accountId, jid, "fifo-quote", { body: "question" });
  let handedOff: MiscMessageGenerationOptions | undefined;
  let snapshot: MiscMessageGenerationOptions | undefined;
  raw.sendMessage.mockImplementationOnce(async (_jid, _content, options) => {
    handedOff = options;
    snapshot = structuredClone(options);
    started.resolve();
    await release.promise;
    return { key: { id: options?.messageId, remoteJid: jid } } as WAMessage;
  });
  const enqueue = keyedQueue.enqueueKeyedTask;
  let count = 0;
  type QueueParams = Parameters<typeof keyedQueue.enqueueKeyedTask<unknown, unknown>>[0];
  const queue = vi
    .spyOn(keyedQueue, "enqueueKeyedTask")
    .mockImplementation((params: QueueParams) => {
      const result = enqueue(params);
      if ("key" in params && params.key === raw && ++count === 2) {
        enqueued.resolve();
      }
      return result;
    });
  const firstReceipts: Array<MessageReceipt | undefined> = [];
  const nextReceipts: MessageReceipt[] = [];
  const common = {
    cfg,
    to: "+1555",
    replyToId: "fifo-quote",
    replyToIdSource: "implicit" as const,
    formatting: { textLimit: 80 },
  };
  const first = outbound.sendText!({
    ...common,
    text: "a".repeat(180),
    replyToMode: "first",
    onDeliveryResult: async (result) => {
      firstReceipts.push(structuredClone(result.receipt));
    },
  });
  let next: Promise<ChannelMessageSendResult> | undefined;
  try {
    await started.promise;
    next = whatsappMessageAdapter.send!.text!({
      ...common,
      text: "x".repeat(180),
      replyToMode: "all",
      onDeliveryResult: async (result) => {
        nextReceipts.push(structuredClone(result.receipt));
      },
    });
    await Promise.race([
      enqueued.promise,
      next.then(() => {
        throw new Error("FIFO was bypassed");
      }),
    ]);
    expect(raw.sendMessage).toHaveBeenCalledTimes(1);
    cacheInboundMessageEdit(accountId, jid, "fifo-quote", null);
    expect(handedOff).toEqual(snapshot);
    expect(snapshot?.quoted?.message).toEqual({ conversation: "question" });
  } finally {
    queue.mockRestore();
    release.resolve();
    await Promise.all([first, next]);
  }
  const nextSends = observed.filter(
    ([, content]) => "text" in content && content.text.startsWith("x"),
  );
  expect(nextSends.map((send) => send[1])).toEqual(
    [80, 80, 20].map((length) => ({ text: "x".repeat(length) })),
  );
  expect(nextSends.map((send) => send[2]?.quoted)).toEqual([undefined, undefined, undefined]);
  expect(firstReceipts[0]?.parts[0]?.replyToId).toBe("fifo-quote");
  expect(
    nextReceipts.flatMap((receipt) =>
      receipt.parts.map((part) => [
        receipt.replyToId,
        part.platformMessageId,
        part.replyToId,
        part.nativeReplyAbsent,
      ]),
    ),
  ).toEqual(nextSends.map((send) => [undefined, send[2]?.messageId, undefined, true]));
  expect(await first).toStrictEqual({
    channel: "whatsapp",
    messageId: snapshot?.messageId,
    toJid: jid,
  });
  const completion = await next;
  expect(completion?.messageId).toBe(nextSends[0]?.[2]?.messageId);
  expect(completion?.receipt).toEqual(nextReceipts[0]);
  await api.sendMessage("+1555", "explicit", undefined, undefined, {
    quotedMessageKey: {
      id: "fifo-quote",
      remoteJid: jid,
      fromMe: false,
      messageText: "caller supplied preview",
    },
  });
  expect(observed.at(-1)?.[2]?.quoted?.message).toEqual({
    conversation: "caller supplied preview",
  });
});

it("releases captured quote ownership when the raw send fails", async () => {
  const { raw } = installRawSocket();
  const jid = "1555@s.whatsapp.net";
  cacheInboundMessageMeta(accountId, jid, "failed-quote", { body: "question" });
  const failure = new Error("send failed");
  raw.sendMessage.mockRejectedValueOnce(failure);
  await expect(
    outbound.sendText!({
      cfg,
      to: "+1555",
      text: "answer",
      replyToId: "failed-quote",
    }),
  ).rejects.toBe(failure);
  const options = raw.sendMessage.mock.calls[0]?.[2];
  expect(options?.quoted?.message).toEqual({ conversation: "question" });
  cacheInboundMessageEdit(accountId, jid, "failed-quote", null);
  expect(resolveQuotedMessageOptionsForSend(options)).toBe(options);
});
