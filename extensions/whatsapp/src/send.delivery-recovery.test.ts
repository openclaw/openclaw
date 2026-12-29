import type { AnyMessageContent, MiscMessageGenerationOptions, WAMessage, WASocket } from "baileys";
import { isChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import { sendDurableMessageBatch as sendBatch } from "openclaw/plugin-sdk/channel-outbound";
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

it.each([
  ...["media-loading", "composing", "native-preparation", "readiness", "queued-dispatch"].flatMap(
    (phase) => ["none", "revoke", "expire"].map((change) => ({ phase, change })),
  ),
  ...[
    "evict",
    "evict-revoke",
    "expire-revoke",
    "other-account-revoke",
    "other-chat-revoke",
    "explicit-revoke",
    "expired-before",
  ].map((change) => ({
    phase: "queued-dispatch",
    change,
  })),
])("resolves quotes after held $phase (cache change: $change)", async ({ phase, change }) => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const blocked = Promise.withResolvers<void>();
  const hold = async (step: string) => {
    if (step === phase) {
      entered.resolve();
      await release.promise;
    }
  };
  const dateNow = vi.spyOn(Date, "now");
  const revokesQuote = ["revoke", "evict-revoke", "expire-revoke"].includes(change);
  const replyToId = `held-${phase}-${change}`;
  cacheInboundMessageMeta(accountId, "277038292303944@lid", replyToId, {
    participant: "1555@s.whatsapp.net",
    body: "original question",
    media: { kind: "sticker", contentType: "image/webp" },
    fromMe: true,
  });
  if (change === "expired-before") {
    dateNow.mockReturnValue(Date.now() + 10 * 60 * 1000 + 1);
  }
  mocks.loadOutboundMediaFromUrl.mockImplementation(async () => {
    await hold("media-loading");
    return mediaFixture("document", "answer.pdf", "application/pdf", "document bytes");
  });
  const observed: Array<{
    jid: string;
    content: AnyMessageContent;
    options?: MiscMessageGenerationOptions;
  }> = [];
  const raw = {
    sendMessage: vi.fn<WASocket["sendMessage"]>(async (jid, content, options) => {
      observed.push({ jid, content: structuredClone(content), options: structuredClone(options) });
      if (jid === "12345@g.us") {
        blocked.resolve();
        await release.promise;
      }
      return { key: { id: options?.messageId, remoteJid: jid } } as WAMessage;
    }),
    sendPresenceUpdate: vi.fn(async () => hold("composing")),
    fetchAccountReachoutTimelock: vi.fn(async () => {
      await hold("readiness");
      ready.resolve();
      return undefined;
    }),
  };
  const sender = createWhatsAppSocketSender(
    { authDir: "", logVerbose: () => {} },
    {
      getCurrentSock: () => raw as unknown as WASocket,
      rememberOutboundMessage: () => {},
      sendOperationTimeoutMs: 30_000,
    },
  );
  const sendApi = createWebSendApi({
    sock: sender.socketOperations,
    defaultAccountId: accountId,
    resolveOutboundMentions: async ({ text }) => {
      await hold("native-preparation");
      return { text, mentionedJids: [] };
    },
  });
  mocks.controllers.set(accountId, { getActiveListener: () => sendApi });
  const preceding =
    phase === "queued-dispatch"
      ? sender.socketOperations.sendMessage("12345@g.us", { text: "first" })
      : undefined;
  if (preceding) {
    await blocked.promise;
  }
  const pending =
    change === "explicit-revoke"
      ? sendApi.sendMessage(
          "+1555",
          "answer caption",
          Buffer.from("document bytes"),
          "application/pdf",
          {
            fileName: "answer.pdf",
            quotedMessageKey: {
              id: replyToId,
              remoteJid: "1555@s.whatsapp.net",
              fromMe: true,
              participant: "1555@s.whatsapp.net",
              messageText: "caller supplied preview",
            },
          },
        )
      : outbound.sendMedia!({
          cfg,
          to: "+1555",
          text: "answer caption",
          mediaUrl: "fixture://answer.pdf",
          replyToId,
        });
  try {
    if (preceding) {
      await ready.promise;
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      entered.resolve();
    }
    await entered.promise;
    expect(observed.filter(({ jid }) => jid === "1555@s.whatsapp.net")).toEqual([]);
    if (change.startsWith("expire")) {
      dateNow.mockReturnValue(Date.now() + 10 * 60 * 1000 + 1);
      expect(lookupInboundMessageMeta(accountId, "277038292303944@lid", replyToId)).toBeUndefined();
    } else if (change.startsWith("evict")) {
      for (let index = 0; index < 500; index += 1) {
        cacheInboundMessageMeta(accountId, "9999@s.whatsapp.net", `filler-${index}`, {
          body: "unrelated",
        });
      }
      expect(lookupInboundMessageMeta(accountId, "277038292303944@lid", replyToId)).toBeUndefined();
    }
    if (revokesQuote || change === "explicit-revoke") {
      cacheInboundMessageEdit(accountId, "1555@s.whatsapp.net", replyToId, null);
    } else if (change === "other-account-revoke") {
      cacheInboundMessageEdit("other-account", "1555@s.whatsapp.net", replyToId, null);
    } else if (change === "other-chat-revoke") {
      cacheInboundMessageEdit(accountId, "1666@s.whatsapp.net", replyToId, null);
    }
  } finally {
    release.resolve();
    try {
      await Promise.all([pending, preceding]);
    } finally {
      dateNow.mockRestore();
    }
  }
  expect(observed.filter(({ jid }) => jid === "1555@s.whatsapp.net")).toEqual([
    {
      jid: "1555@s.whatsapp.net",
      content: {
        document: new TextEncoder().encode("document bytes"),
        fileName: "answer.pdf",
        caption: "answer caption",
        mimetype: "application/pdf",
      },
      options: {
        messageId: expect.any(String),
        ...(revokesQuote || change === "expired-before"
          ? {}
          : {
              quoted: {
                key: {
                  id: replyToId,
                  remoteJid: "1555@s.whatsapp.net",
                  participant: "1555@s.whatsapp.net",
                  fromMe: true,
                },
                message: {
                  conversation:
                    change === "explicit-revoke"
                      ? "caller supplied preview"
                      : "original question\n<media:sticker>",
                },
              },
            }),
      },
    },
  ]);
});

it.each(
  ["voice", "chunks", "immediate"].flatMap((route) =>
    (["first", "all"] as const).flatMap((mode) =>
      ["none", "revoke", "expire"].map((change) => ({ route, mode, change })),
    ),
  ),
)(
  "keeps captured quotes through $route fanout ($mode, $change)",
  async ({ route, mode, change }) => {
    const id = `fanout-${route}-${mode}-${change}`;
    const jid = "1555@s.whatsapp.net";
    cacheInboundMessageMeta(accountId, jid, id, { body: "original fanout question", fromMe: true });
    const dateNow = vi.spyOn(Date, "now");
    const observed: Array<{ content: AnyMessageContent; options?: MiscMessageGenerationOptions }> =
      [];
    const raw = {
      sendMessage: vi.fn<WASocket["sendMessage"]>(async (target, content, options) => {
        observed.push({ content: structuredClone(content), options: structuredClone(options) });
        if (observed.length === 1) {
          if (change === "revoke") {
            cacheInboundMessageEdit(accountId, jid, id, null);
          } else if (change === "expire") {
            dateNow.mockReturnValue(Date.now() + 10 * 60 * 1000 + 1);
            expect(lookupInboundMessageMeta(accountId, jid, id)).toBeUndefined();
          }
        }
        return { key: { id: options?.messageId, remoteJid: target } } as WAMessage;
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
    const sendApi = createWebSendApi({
      sock: sender.socketOperations,
      defaultAccountId: accountId,
    });
    mocks.controllers.set(accountId, { getActiveListener: () => sendApi });
    try {
      const common = {
        cfg,
        to: "+1555",
        replyToId: id,
        replyToIdSource: "implicit" as const,
        replyToMode: mode,
        formatting: { textLimit: 80 },
      };
      if (route === "voice") {
        mocks.loadOutboundMediaFromUrl.mockResolvedValue(
          mediaFixture("audio", "voice.ogg", "audio/ogg", oggOpus),
        );
        await outbound.sendMedia!({
          ...common,
          text: "voice caption",
          mediaUrl: "fixture://voice.ogg",
        });
      } else if (route === "chunks") {
        await outbound.sendText!({ ...common, text: "x".repeat(180) });
      } else {
        await deliverWebReply({
          replyResult: setReplyPayloadMetadata(
            { text: "x".repeat(180), replyToId: id },
            { replyToIdExplicit: false },
          ),
          transport: {
            accountId,
            replyToMode: mode,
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
              throw new Error("unexpected immediate media");
            },
          },
          maxMediaBytes: 1024,
          textLimit: 80,
          replyLogger: { info: () => {}, warn: () => {} },
        });
      }
    } finally {
      dateNow.mockRestore();
    }
    expect(
      observed.map(({ content }) =>
        "audio" in content ? "voice" : "text" in content ? content.text : undefined,
      ),
    ).toEqual(
      route === "voice"
        ? ["voice", "voice caption"]
        : ["x".repeat(80), "x".repeat(80), "x".repeat(20)],
    );
    const quote = {
      key: { id, remoteJid: jid, fromMe: true, participant: undefined },
      message: { conversation: "original fanout question" },
    };
    expect(observed.map(({ options }) => options?.quoted)).toEqual(
      observed.map((_, index) =>
        index === 0 ||
        (mode === "all" && change !== "revoke" && !(route === "immediate" && change === "expire"))
          ? quote
          : undefined,
      ),
    );
    expect(
      observed.every(
        ({ options }) => typeof options?.messageId === "string" && options.messageId.length > 0,
      ),
    ).toBe(true);
  },
);

it.each(["success", "reject", "abort-reconnect", "timeout"] as const)(
  "releases captured quote ownership after %s without changing handed-off options",
  async (failure) => {
    const id = `lifetime-failure-${failure}`;
    const jid = "1555@s.whatsapp.net";
    cacheInboundMessageMeta(accountId, jid, id, { body: "failure quote" });
    const started = Promise.withResolvers<void>();
    const late = Promise.withResolvers<WAMessage | undefined>();
    const abort = new AbortController();
    let handedOff: MiscMessageGenerationOptions | undefined;
    let snapshot: MiscMessageGenerationOptions | undefined;
    const failureError = new Error("connection closed");
    if (failure === "timeout") {
      vi.useFakeTimers();
    }
    const raw = {
      sendMessage: vi.fn<WASocket["sendMessage"]>(async (_jid, _content, options) => {
        handedOff = options;
        snapshot = structuredClone(options);
        started.resolve();
        if (failure === "success") {
          return { key: { id: options?.messageId, remoteJid: jid } } as WAMessage;
        }
        if (failure === "timeout") {
          return await late.promise;
        }
        if (failure === "abort-reconnect") {
          abort.abort();
        }
        throw failureError;
      }),
      sendPresenceUpdate: vi.fn(async () => {}),
      fetchAccountReachoutTimelock: vi.fn(async () => undefined),
    };
    const sender = createWhatsAppSocketSender(
      {
        authDir: "",
        logVerbose: () => {},
        shouldRetryDisconnect: () => failure === "abort-reconnect",
        disconnectRetryAbortSignal: abort.signal,
      },
      {
        getCurrentSock: () => raw as unknown as WASocket,
        rememberOutboundMessage: () => {},
        sendOperationTimeoutMs: 50,
      },
    );
    const sendApi = createWebSendApi({
      sock: sender.socketOperations,
      defaultAccountId: accountId,
    });
    mocks.controllers.set(accountId, { getActiveListener: () => sendApi });
    const pending = outbound.sendText!({ cfg, to: "+1555", text: "reply", replyToId: id }).catch(
      (error: unknown) => error,
    );
    try {
      await started.promise;
      if (failure === "timeout") {
        await vi.advanceTimersByTimeAsync(50);
      }
      const error = await pending;
      if (failure === "timeout") {
        expect(error).toMatchObject({
          name: "WhatsAppSocketOperationTimeoutError",
          deliveryState: "unknown",
        });
      } else if (failure === "success") {
        expect(error).toMatchObject({ messageId: handedOff?.messageId });
      } else {
        expect(error).toBe(failureError);
      }
      expect(raw.sendMessage).toHaveBeenCalledTimes(1);
      expect(snapshot?.quoted?.message).toEqual({ conversation: "failure quote" });
      cacheInboundMessageEdit(accountId, jid, id, null);
      expect(resolveQuotedMessageOptionsForSend(handedOff)).toBe(handedOff);
      expect(handedOff).toEqual(snapshot);
      late.resolve({ key: { id: "late-accepted", remoteJid: jid } } as WAMessage);
      await Promise.resolve();
      await Promise.resolve();
      if (failure === "timeout") {
        expect(vi.getTimerCount()).toBe(0);
      }
    } finally {
      late.resolve(undefined);
      vi.useRealTimers();
    }
  },
);

const quoteAccountCases: Array<{
  name: string;
  whatsapp: NonNullable<NonNullable<OpenClawConfig["channels"]>["whatsapp"]> & {
    authDir?: string;
  };
  accountId?: string;
  lookupAccount: string;
}> = [
  {
    name: "configured mixed-case default",
    whatsapp: { defaultAccount: "Work", accounts: { work: {}, other: {} } },
    lookupAccount: "work",
  },
  {
    name: "implicit authDir default",
    whatsapp: { authDir: "/tmp/whatsapp-default", accounts: { work: {} } },
    lookupAccount: "default",
  },
  {
    name: "sorted fallback",
    whatsapp: { accounts: { zeta: {}, alpha: {} } },
    lookupAccount: "alpha",
  },
  {
    name: "explicit mixed-case account",
    whatsapp: {
      authDir: "/tmp/whatsapp-default",
      defaultAccount: "other",
      accounts: { work: {}, other: {} },
    },
    accountId: "Work",
    lookupAccount: "work",
  },
];

it.each(quoteAccountCases)(
  "quotes at the socket for the $name",
  async ({ name, whatsapp, accountId: requestedAccount, lookupAccount }) => {
    const replyToId = `native-account-${name}`;
    cacheInboundMessageMeta(lookupAccount, "1555@s.whatsapp.net", replyToId, {
      participant: "111@s.whatsapp.net",
      body: "quoted body",
    });
    const socketSend = vi.fn(async () => ({ key: { id: "answer" } }) as WAMessage);
    const sendApi = createWebSendApi({
      sock: { sendMessage: socketSend, sendPresenceUpdate: vi.fn() },
      defaultAccountId: lookupAccount,
    });
    mocks.controllers.set(requestedAccount ?? lookupAccount, {
      getActiveListener: () => sendApi,
    });

    await outbound.sendText!({
      cfg: { channels: { whatsapp } },
      to: "+1555",
      text: "reply",
      accountId: requestedAccount,
      replyToId,
    });

    expect(socketSend).toHaveBeenCalledExactlyOnceWith(
      "1555@s.whatsapp.net",
      { text: "reply" },
      {
        quoted: {
          key: {
            id: replyToId,
            remoteJid: "1555@s.whatsapp.net",
            fromMe: false,
            participant: "111@s.whatsapp.net",
          },
          message: { conversation: "quoted body" },
        },
      },
    );
  },
);

it("keeps concurrent native quotes isolated by account and conversation", async () => {
  const id = "native-concurrent";
  cacheInboundMessageMeta("account-a", "11111@s.whatsapp.net", id, { body: "account a body" });
  cacheInboundMessageMeta("account-b", "11111@s.whatsapp.net", id, { body: "account b body" });
  cacheInboundMessageMeta("account-a", "22222@s.whatsapp.net", id, { body: "other DM body" });
  cacheInboundMessageMeta("account-a", "120363400000000000@g.us", id, {
    participant: "33333@s.whatsapp.net",
    body: "group-only body",
  });
  const socketSend = vi.fn(async () => ({ key: { id: "answer" } }) as WAMessage);
  for (const account of ["account-a", "account-b"]) {
    const sendApi = createWebSendApi({
      sock: { sendMessage: socketSend, sendPresenceUpdate: vi.fn() },
      defaultAccountId: account,
    });
    mocks.controllers.set(account, { getActiveListener: () => sendApi });
  }
  await Promise.all(
    [
      { accountId: "account-a", to: "+11111", text: "reply a" },
      { accountId: "account-b", to: "+11111", text: "reply b" },
      { accountId: "account-a", to: "+22222", text: "reply other" },
      { accountId: "account-a", to: "+33333", text: "reply missing" },
    ].map((request) => outbound.sendText!({ cfg, ...request, replyToId: id })),
  );

  expect(socketSend).toHaveBeenCalledTimes(4);
  for (const [jid, text, body] of [
    ["11111@s.whatsapp.net", "reply a", "account a body"],
    ["11111@s.whatsapp.net", "reply b", "account b body"],
    ["22222@s.whatsapp.net", "reply other", "other DM body"],
  ]) {
    expect(socketSend).toHaveBeenCalledWith(
      jid,
      { text },
      {
        quoted: {
          key: { id, remoteJid: jid, fromMe: false, participant: undefined },
          message: { conversation: body },
        },
      },
    );
  }
  expect(socketSend).toHaveBeenCalledWith("33333@s.whatsapp.net", { text: "reply missing" });
});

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
