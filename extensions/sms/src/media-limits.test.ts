import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import {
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
import { saveResponseMedia } from "openclaw/plugin-sdk/media-runtime";
import { createPluginStateKeyedStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-payload";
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
  const note = "⚠️ An attachment may not have arrived.";
  const tooBigNote = "⚠️ A file was too big to text. Ask for a smaller one.";
  const formatNote = "⚠️ A file type can't be texted. Ask for another format.";
  const text = "Here it is";
  const cfg = {
    channels: { sms: { ...baseAccount, dmPolicy: "allowlist" as const, allowFrom: [from] } },
  };
  const warn = vi.fn();
  let messageSid: string;
  let state: OpenClawTestState;
  let files: Record<"fits" | "tooBig", string>;

  beforeEach(async () => {
    state = await createOpenClawTestState({ label: "sms-reply-media" });
    const runtime = createPluginRuntimeMock();
    runtime.state.openKeyedStore = (options) =>
      createPluginStateKeyedStoreForTests("sms", { ...options, env: state.env });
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

  /** Runs core's real routed turn; only the model's answer is scripted. */
  async function receiveText(kind: "block" | "final", ...replies: ReplyPayload[]) {
    const { channel } = createPluginRuntimeMock();
    const replyResolver: ReplyResolver = async (_ctx, options) => {
      const answers = Array.from(replies, (reply) => ({ ...reply, replyToId: messageSid }));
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
        inbound: {
          ...channel.inbound,
          run,
          buildContext: () => ({
            Body: "send it",
            From: `sms:${from}`,
            To: baseAccount.fromNumber,
            SessionKey: sessionKey,
            Provider: "sms",
            Surface: "sms",
            ChatType: "direct",
            MessageSid: messageSid,
            CommandAuthorized: false,
          }),
        },
        routing: { resolveAgentRoute: () => ({ agentId: "main", sessionKey }) },
      } as unknown as SmsChannelRuntime,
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

  const reply = (mediaUrl: string, overrides: SmsChannelConfig = {}) =>
    sendSmsReply(
      { account: accountFor(overrides), to: from },
      { mediaUrls: [mediaUrl] },
      { cfg, agentId: "main", sessionKey },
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

  it("keeps the text when Twilio refuses the MMS", async () => {
    const send = sendSmsViaTwilio.getMockImplementation()!;
    sendSmsViaTwilio.mockImplementation(async (params) => {
      const result = await send(params);
      if (params.mediaUrls) {
        throw new Error("MMS is not supported");
      }
      return result;
    });
    await receiveText("block", { text, mediaUrl: files.fits });

    expect(sent()).toEqual([
      [text, 0],
      [undefined, 1],
      [note, 0],
    ]);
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

    expect(await reply(files.tooBig, { textChunkLimit: 24 })).toEqual({
      visibleReplySent: true,
    });
  });

  it("does not count an attachment-only reply as sent when nothing went out", async () => {
    sendSmsViaTwilio.mockRejectedValue(new Error("offline"));

    await expect(reply(files.fits)).rejects.toThrow("offline");
  });
});
