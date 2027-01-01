import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import {
  buildChannelInboundEventContext,
  runChannelInboundEvent,
  type ChannelInboundTurnPlan,
} from "openclaw/plugin-sdk/channel-inbound";
import {
  addTestHook,
  createTestRegistry,
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
  type PluginHookRegistration,
} from "openclaw/plugin-sdk/channel-test-helpers";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { saveResponseMedia } from "openclaw/plugin-sdk/media-runtime";
import { createPluginStateKeyedStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import { copyReplyPayloadMetadata, type ReplyPayload } from "openclaw/plugin-sdk/reply-payload";
import { setReplyPayloadMetadata } from "openclaw/plugin-sdk/reply-payload-testing";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveSmsAccount } from "./accounts.js";
import { smsPlugin } from "./channel.js";
import { dispatchSmsInboundEvent, type SmsChannelRuntime } from "./inbound.js";
import { materializeSmsInboundMedia, tryHandleHostedSmsMediaRequest } from "./media.js";
import { sendSmsReply } from "./reply-media.js";
import { setSmsRuntime } from "./runtime.js";
import { prepareSmsMediaAttempt } from "./send.js";
import type { sendSmsViaTwilio as sendSmsViaTwilioType } from "./twilio.js";
import type { ResolvedSmsAccount, SmsChannelConfig } from "./types.js";
import { createSmsTestRequest, createSmsTestResponse } from "./webhook.test-support.js";

const sendSmsViaTwilio = vi.hoisted(() => vi.fn<typeof sendSmsViaTwilioType>());
vi.mock("./twilio.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./twilio.js")>()),
  sendSmsViaTwilio,
}));

const MB = 1024 * 1024;
const ACCOUNT_SID = `AC${"a".repeat(32)}`;
const MESSAGE_SID = `MM${"b".repeat(32)}`;
const PDF = Buffer.from("%PDF-1.4\nmedia-limit-proof\n%%EOF");
const capped = { mediaMaxMb: 1 / MB };
const baseAccount = {
  accountSid: ACCOUNT_SID,
  authToken: "test-token",
  fromNumber: "+15555550100",
  publicWebhookUrl: "https://gateway.example.com/webhooks/sms",
};
function accountFor(sms: SmsChannelConfig, agentLimit?: number, accountId?: string) {
  const cfg = {
    agents: agentLimit === undefined ? undefined : { defaults: { mediaMaxMb: agentLimit } },
    channels: { sms: { ...baseAccount, ...sms } },
  };
  return resolveSmsAccount(cfg, accountId);
}

describe("SMS configured media limits", () => {
  let state: OpenClawTestState;
  async function prepare(account: ResolvedSmsAccount, bytes = PDF, file = "attachment.pdf") {
    const mediaUrl = path.join(state.stateDir, file);
    await fs.writeFile(mediaUrl, bytes);
    return prepareSmsMediaAttempt({
      account,
      text: "caption",
      mediaUrl,
      mediaLocalRoots: [state.stateDir],
    });
  }

  beforeEach(async () => {
    state = await createOpenClawTestState({ label: "sms-media-limit" });
    const runtime = createPluginRuntimeMock();
    runtime.state.openKeyedStore = (options) =>
      createPluginStateKeyedStoreForTests("sms", { ...options, env: state.env });
    setSmsRuntime(runtime);
  });

  afterEach(async () => {
    await state.cleanup();
  });

  it.each<[string, SmsChannelConfig, number?, string?]>([
    ["channel root", capped],
    ["normalized account", { mediaMaxMb: 1, accounts: { Support: capped } }, 1, " SUPPORT "],
    ["default account", { defaultAccount: "support", accounts: { support: capped } }],
    ["inherited root", { ...capped, accounts: { support: { enabled: true } } }, 1, "support"],
    ["agent default", {}, 1 / MB],
  ])(
    "rejects a local attachment above the %s cap before staging",
    async (_name, sms, agentLimit, accountId) => {
      await expect(prepare(accountFor(sms, agentLimit ?? 1, accountId))).rejects.toThrow(
        /SMS media preparation failed before Twilio dispatch: Media exceeds/,
      );
    },
  );

  it("serves exact below-cap bytes through the hosted media handler", async () => {
    const account = accountFor({ mediaMaxMb: PDF.length / MB }, 1 / MB);
    const attempt = await prepare(account);
    const hosted = new URL(attempt.hostedMediaUrl);
    const request = Object.assign(createSmsTestRequest({ body: "", signature: "" }), {
      method: "GET",
      url: `${hosted.pathname}${hosted.search}`,
    });
    const response = createSmsTestResponse();
    await tryHandleHostedSmsMediaRequest(request, response, account.accountId);
    expect(response.statusCode).toBe(200);
    expect(response.setHeaderMock).toHaveBeenCalledWith("Content-Type", "application/pdf");
    expect(response.endMock).toHaveBeenCalledWith(PDF);
    await attempt.cleanupHostedMedia();
  });

  it("retains Twilio's GIF ceiling when the configured cap is larger", async () => {
    const bytes = Buffer.alloc(5_000_000);
    bytes.write("GIF89a");
    await expect(prepare(accountFor({ mediaMaxMb: 10 }), bytes, "attachment.gif")).rejects.toThrow(
      /GIF exceeds/,
    );
  });

  it("applies the per-attachment cap without making it a shared inbound budget", async () => {
    const bodies = [PDF, Buffer.alloc(33), PDF];
    const result = await materializeSmsInboundMedia({
      account: accountFor({ mediaMaxMb: 32 / MB }),
      msg: {
        accountSid: ACCOUNT_SID,
        messageSid: MESSAGE_SID,
        from: "+15555550101",
        to: baseAccount.fromNumber,
        body: "three attachments",
        media: ["c", "d", "e"].map((id) => ({
          url: `https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT_SID}/Messages/${MESSAGE_SID}/Media/ME${id.repeat(32)}`,
          contentType: "application/pdf",
        })),
      },
      mediaRuntime: {
        media: {
          saveRemoteMedia: async (options) => {
            const body = bodies.shift();
            if (!body) {
              throw new Error("unexpected attachment fetch");
            }
            return await saveResponseMedia(
              new Response(body, { headers: { "content-type": "application/pdf" } }),
              { ...options, sourceUrl: options.url },
            );
          },
        },
      },
    });
    expect(result.media).toHaveLength(2);
    expect(result.body).toBe("three attachments\n\n[1 Twilio MMS attachment unavailable]");
    expect(bodies).toEqual([]);
    await result.cleanup();
  });
});

describe("SMS replies with attachments", () => {
  const from = "+15555550101";
  const sessionKey = "agent:main:sms:direct:+15555550101";
  const unclearNote = "⚠️ A file may not have arrived. If not, ask for it as text.";
  const notSentNote = "⚠️ A file couldn't be sent. Ask for the details as text.";
  const tooBigNote = "⚠️ A file was too big to text. Ask for a smaller one.";
  const formatNote = "⚠️ A file type can't be texted. Ask for another format.";
  const text = "Here it is";
  const cfg: OpenClawConfig = {
    channels: { sms: { ...baseAccount, dmPolicy: "allowlist", allowFrom: [from] } },
  };
  const stored: Array<() => Promise<unknown[]>> = [];
  let onStore: () => void;
  const warn = vi.fn();
  let messageSid: string;
  let state: OpenClawTestState;
  let files: Record<"fits" | "tooBig", string>;

  beforeEach(async () => {
    state = await createOpenClawTestState({ label: "sms-reply-media" });
    const runtime = createPluginRuntimeMock();
    stored.length = 0;
    onStore = () => undefined;
    runtime.state.openKeyedStore = <T>(
      options: Parameters<typeof runtime.state.openKeyedStore>[0],
    ) => {
      const store = createPluginStateKeyedStoreForTests<T>("sms", { ...options, env: state.env });
      const register = store.register.bind(store);
      store.register = async (...args) => {
        await register(...args);
        onStore();
      };
      stored.push(() => store.entries());
      return store;
    };
    setSmsRuntime(runtime);
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: "sms", plugin: smsPlugin, source: "test" }]),
    );
    setRuntimeConfigSnapshot(cfg);
    messageSid = `MM${randomUUID().replaceAll("-", "")}`;
    warn.mockReset();
    sendSmsViaTwilio.mockReset().mockImplementation(async ({ to, onPlatformSendDispatch }) => {
      await onPlatformSendDispatch?.();
      return { sid: `SM${sendSmsViaTwilio.mock.calls.length}`, to };
    });
    const media = path.join(state.stateDir, "media", "outbound");
    await fs.mkdir(media, { recursive: true });
    files = { fits: path.join(media, "fits.pdf"), tooBig: path.join(media, "too-big.pdf") };
    await fs.writeFile(files.fits, PDF);
    await fs.writeFile(files.tooBig, Buffer.concat([PDF, Buffer.alloc(500_000)]));
    await saveSession("first");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    clearRuntimeConfigSnapshot();
    resetGlobalHookRunner();
    resetPluginRuntimeStateForTest();
    await state.cleanup();
  });

  const saveSession = (sessionId: string) =>
    upsertSessionEntry({
      agentId: "main",
      sessionKey,
      entry: { sessionId, updatedAt: Date.now() },
    });

  function onMessageSending(handler: (event: { content: string }) => unknown) {
    const registry = createTestRegistry([{ pluginId: "sms", plugin: smsPlugin, source: "test" }]);
    addTestHook({
      registry,
      pluginId: "test-plugin",
      hookName: "message_sending",
      handler: handler as PluginHookRegistration["handler"],
    });
    setActivePluginRegistry(registry);
    initializeGlobalHookRunner(registry);
  }

  type ReplyResolver = NonNullable<ChannelInboundTurnPlan["replyResolver"]>;

  async function receiveText(kind: "block" | "final", ...replies: ReplyPayload[]) {
    const { channel } = createPluginRuntimeMock();
    const replyResolver: ReplyResolver = async (_ctx, options) => {
      const answers = Array.from(replies, (reply) =>
        copyReplyPayloadMetadata(reply, { ...reply, replyToId: messageSid }),
      );
      if (kind === "final") {
        return answers;
      }
      const onBlockReply = expectDefined(options?.onBlockReply, "block reply callback");
      for (const answer of answers) {
        await onBlockReply(answer);
      }
      return undefined;
    };
    const run: SmsChannelRuntime["inbound"]["run"] = (params) =>
      runChannelInboundEvent({
        ...params,
        adapter: {
          ...params.adapter,
          resolveTurn: async (...args) => {
            const turn = await params.adapter.resolveTurn(...args);
            if (!("route" in turn) || "runDispatch" in turn || !turn.delivery.deliver) {
              throw new Error("expected a routed turn with a direct deliverer");
            }
            const { delivery } = turn;
            return { ...turn, delivery, replyResolver };
          },
        },
      });
    await dispatchSmsInboundEvent({
      cfg,
      account: resolveSmsAccount(cfg),
      channelRuntime: {
        ...channel,
        inbound: { ...channel.inbound, run, buildContext: buildChannelInboundEventContext },
        routing: {
          ...channel.routing,
          resolveAgentRoute: () => ({
            agentId: "main",
            channel: "sms",
            accountId: "default",
            sessionKey,
            mainSessionKey: "agent:main:main",
            lastRoutePolicy: "session",
            matchedBy: "default",
          }),
        },
      },
      receivedAt: 1_700_000_000_000,
      msg: {
        from,
        to: baseAccount.fromNumber,
        body: "send it",
        messageSid,
        accountSid: ACCOUNT_SID,
        media: [],
      },
      log: { warn },
    });
  }

  const reply = (
    mediaUrl: string,
    overrides: SmsChannelConfig = {},
    timeouts?: OpenClawConfig["timeouts"],
  ) =>
    sendSmsReply(
      { account: accountFor(overrides), to: from },
      { mediaUrls: [mediaUrl] },
      { cfg: { ...cfg, timeouts }, agentId: "main", sessionKey },
      warn,
    );

  const sent = () =>
    sendSmsViaTwilio.mock.calls.map(([call]) => [call.text, call.mediaUrls?.length ?? 0]);

  describe.each(["final", "block"] as const)("as a %s", (kind) => {
    it("sends the text, then the picture", async () => {
      await receiveText(kind, { text, mediaUrl: files.fits });

      expect(sent()).toEqual([
        [text, 0],
        [undefined, 1],
      ]);
    });

    it("runs a sending hook once", async () => {
      const handler = vi.fn(({ content }: { content: string }) => ({
        content: `[bot] ${content}`,
      }));
      onMessageSending(handler);
      await receiveText(kind, { text, mediaUrl: files.fits });

      expect(handler).toHaveBeenCalledOnce();
      expect(sent()).toEqual([
        [`[bot] ${text}`, 0],
        [undefined, 1],
      ]);
    });

    it("sends the picture when the text renders to nothing", async () => {
      onMessageSending(() => ({ content: "---" }));
      await receiveText(kind, { text, mediaUrl: files.fits });

      expect(sent()).toEqual([[undefined, 1]]);
    });

    it("sends the other attachments and one note when some are refused", async () => {
      await receiveText(kind, { text, mediaUrls: [files.tooBig, files.fits, files.tooBig] });

      expect(sent()).toEqual([
        [text, 0],
        [undefined, 1],
        [tooBigNote, 0],
      ]);
    });

    it("holds back an attachment when a new session takes over", async () => {
      const send = sendSmsViaTwilio.getMockImplementation()!;
      sendSmsViaTwilio.mockImplementation(async (params) => {
        const result = await send(params);
        await saveSession("second");
        return result;
      });
      await receiveText(kind, { text, mediaUrl: files.fits });

      expect(sent()).toEqual([[text, 0]]);
    });
  });

  describe("as the final of an embedded run", () => {
    let activeWriterRunId: string;
    const final = (mediaUrl: string) =>
      setReplyPayloadMetadata(
        { text, mediaUrl },
        {
          sessionWriterDeliveryAuthority: {
            agentId: "main",
            sessionKey,
            expectedSessionId: "first",
            expectedWriterRunId: "run-one",
            readCurrentSession: () => ({ sessionId: "first", activeWriterRunId, updatedAt: 1 }),
          },
        },
      );
    const outcomes = () => sendSmsViaTwilio.mock.settledResults.map(({ type }) => type);
    beforeEach(() => {
      activeWriterRunId = "run-one";
    });

    it("sends the text, then the picture", async () => {
      await receiveText("final", final(files.fits));

      expect(outcomes()).toEqual(["fulfilled", "fulfilled"]);
      expect(sent()).toEqual([
        [text, 0],
        [undefined, 1],
      ]);
    });

    it.each(["fits", "tooBig"] as const)(
      "sends neither picture nor notice after another run takes over (%s)",
      async (file) => {
        const send = sendSmsViaTwilio.getMockImplementation()!;
        sendSmsViaTwilio.mockImplementationOnce(async (params) => {
          const result = await send(params);
          activeWriterRunId = "run-two";
          return result;
        });
        await receiveText("final", final(files[file]));

        expect(outcomes()).toEqual([
          "fulfilled",
          ...(file === "fits" ? ["rejected"] : []),
          "rejected",
        ]);
        expect(sent()[0]).toEqual([text, 0]);
        expect((await Promise.all(Array.from(stored, (entries) => entries()))).flat()).toEqual([]);
        if (file === "fits") {
          expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("took over"));
        }
      },
    );
  });

  it.each([
    ["refuses", Object.assign(new Error("no"), { httpStatus: 400 }), notSentNote, "HTTP 400"],
    ["fails on", Object.assign(new Error("no"), { httpStatus: 503 }), unclearNote, "unknown"],
    ["does not answer", new Error("https://files.example/a?token=t"), unclearNote, "unknown"],
  ])("keeps the text when Twilio %s the MMS", async (_name, failure, note, reason) => {
    const send = sendSmsViaTwilio.getMockImplementation()!;
    sendSmsViaTwilio.mockImplementation(async (params) => {
      const result = await send(params);
      if (params.mediaUrls) {
        throw failure;
      }
      return result;
    });
    await receiveText("block", { text, mediaUrl: files.fits });

    expect(sent()).toEqual([
      [text, 0],
      [undefined, 1],
      [note, 0],
    ]);
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(reason));
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("token"));
  });

  it.each(["", "http://gateway.example.com/sms", "https://user:secret@gateway.example.com/sms"])(
    "says what to set up when the public address is %j",
    async (publicWebhookUrl) => {
      await reply(files.fits, { publicWebhookUrl });

      expect(sent()).toEqual([[notSentNote, 0]]);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/set publicWebhookUrl .* public HTTPS URL/),
      );
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("secret"));
    },
  );

  it("sends nothing and keeps no copy when a file is staged after the deadline", async () => {
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    onStore = () => deadline.abort(new DOMException("late", "TimeoutError"));
    await reply(files.fits);

    expect(sendSmsViaTwilio.mock.settledResults.map(({ type }) => type)).toEqual([
      "rejected",
      "fulfilled",
    ]);
    expect(sent().at(-1)).toEqual([notSentNote, 0]);
    expect(await Promise.all(Array.from(stored, (entries) => entries()))).toEqual([[], []]);
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("sms.reply-attachment"));
  });

  it.each([
    [undefined, 60_000],
    [{ "sms.reply-attachment": 5_000 }, 5_000],
    [{ "sms.reply-attachment": 180_000 }, 180_000],
  ])("with timeouts %j waits %d ms for a file", async (timeouts, expected) => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    await reply(files.fits, {}, timeouts);

    expect(timeout).toHaveBeenCalledWith(expected);
  });

  it("tells the person what to ask for when files can never be texted", async () => {
    const huge = path.join(state.stateDir, "media", "outbound", "huge.pdf");
    const notes = path.join(state.stateDir, "media", "outbound", "notes.txt");
    await fs.writeFile(huge, Buffer.concat([PDF, Buffer.alloc(6_000_000)]));
    await fs.writeFile(notes, "plain text");
    await receiveText("block", { text, mediaUrls: [huge, files.tooBig, notes] });

    expect(sent()).toEqual([
      [text, 0],
      [`${tooBigNote}\n${formatNote}`, 0],
    ]);
  });

  it("counts a partly accepted note as a visible reply", async () => {
    sendSmsViaTwilio.mockResolvedValueOnce({ sid: "SM1", to: from });
    sendSmsViaTwilio.mockRejectedValueOnce(new Error("second part refused"));

    expect(await reply(files.tooBig, { textChunkLimit: 40 })).toEqual({
      visibleReplySent: true,
    });
    expect(sent()).toEqual([
      ["⚠️ A file was too big to text. Ask for ", 0],
      ["a smaller one.", 0],
    ]);
  });

  it("does not count an attachment-only reply as sent when nothing went out", async () => {
    sendSmsViaTwilio.mockRejectedValue(new Error("offline"));

    await expect(reply(files.fits)).rejects.toThrow("offline");
  });
});
