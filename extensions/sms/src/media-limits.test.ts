import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import {
  deliverInboundReplyWithMessageSendContext,
  sendDurableMessageBatch,
} from "openclaw/plugin-sdk/channel-outbound";
import {
  createTestRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/channel-test-helpers";
import { saveResponseMedia } from "openclaw/plugin-sdk/media-runtime";
import { createPluginStateKeyedStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import { appendReplyMediaFailures, type ReplyPayload } from "openclaw/plugin-sdk/reply-payload";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveSmsAccount } from "./accounts.js";
import { smsPlugin } from "./channel.js";
import { dispatchSmsInboundEvent, type SmsChannelRuntime } from "./inbound.js";
import { materializeSmsInboundMedia, tryHandleHostedSmsMediaRequest } from "./media.js";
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

  it("marks a refused attachment as final and a full media store as worth a retry", async () => {
    const account = accountFor({});
    const missing = path.join(state.stateDir, "gone.pdf");
    for (const refused of [
      () => prepare(account, Buffer.from("plain text"), "notes.txt"),
      () => prepare(account, Buffer.concat([PDF, Buffer.alloc(500_000)])),
      () => prepare(accountFor({ publicWebhookUrl: "" })),
      () =>
        prepareSmsMediaAttempt({
          account,
          text: "caption",
          mediaUrl: missing,
          mediaLocalRoots: [state.stateDir],
        }),
    ]) {
      await expect(refused()).rejects.toMatchObject({ retryable: false });
    }

    for (let index = 0; index < 64; index += 1) {
      await prepare(account);
    }
    await expect(prepare(account)).rejects.toMatchObject({
      message: expect.stringContaining("capacity is full"),
      retryable: true,
    });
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

describe("SMS replies with a refused attachment", () => {
  const from = "+15555550101";
  const note = appendReplyMediaFailures(undefined, [
    { code: "delivery-failed", kind: "document", label: "Attachment" },
  ]);
  const cfg = {
    channels: { sms: { ...baseAccount, dmPolicy: "allowlist" as const, allowFrom: [from] } },
  };
  const warn = vi.fn();
  let state: OpenClawTestState;
  let files: Record<"fits" | "tooBig", string>;

  beforeEach(async () => {
    state = await createOpenClawTestState({ label: "sms-reply-refusal" });
    const runtime = createPluginRuntimeMock();
    runtime.state.openKeyedStore = (options) =>
      createPluginStateKeyedStoreForTests("sms", { ...options, env: state.env });
    setSmsRuntime(runtime);
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: "sms", plugin: smsPlugin, source: "test" }]),
    );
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
  });

  afterEach(async () => {
    resetPluginRuntimeStateForTest();
    await state.cleanup();
  });

  async function deliverReply(payload: ReplyPayload) {
    const { channel } = createPluginRuntimeMock();
    const run = vi.fn();
    const ctxPayload = { SessionKey: "agent:main:sms" };
    const msg = {
      from,
      to: baseAccount.fromNumber,
      body: "send it",
      messageSid: MESSAGE_SID,
      accountSid: ACCOUNT_SID,
      media: [],
    };
    await dispatchSmsInboundEvent({
      cfg,
      account: resolveSmsAccount(cfg),
      channelRuntime: {
        ...channel,
        inbound: { ...channel.inbound, run, buildContext: () => ctxPayload },
        routing: { resolveAgentRoute: () => ({ agentId: "main", ...ctxPayload }) },
      } as unknown as SmsChannelRuntime,
      receivedAt: 1_700_000_000_000,
      msg,
      log: { warn },
    });
    const { adapter } = expectDefined(run.mock.calls[0]?.[0], "SMS inbound run parameters");
    const { delivery } = await adapter.resolveTurn(adapter.ingest(msg));
    return await deliverInboundReplyWithMessageSendContext({
      cfg,
      channel: "sms",
      agentId: "main",
      ctxPayload: ctxPayload as never,
      payload: delivery.preparePayload(payload),
      info: { kind: "final" },
      ...delivery.durable(),
    });
  }

  it.each([
    { order: ["tooBig"] as const, expected: [[`Here it is\n${note}`, 0]] },
    {
      order: ["tooBig", "fits"] as const,
      expected: [
        [`Here it is\n${note}`, 0],
        [undefined, 1],
      ],
    },
    {
      order: ["fits", "tooBig"] as const,
      expected: [
        ["Here it is", 1],
        [note, 0],
      ],
    },
  ])("sends the text once and every attachment that fits: $order", async ({ order, expected }) => {
    const result = await deliverReply({
      text: "Here it is",
      mediaUrls: order.map((name) => files[name]),
      replyToId: MESSAGE_SID,
    });

    expect(result).toMatchObject({ status: "handled_visible" });
    expect(
      sendSmsViaTwilio.mock.calls.map(([call]) => [call.text, call.mediaUrls?.length ?? 0]),
    ).toEqual(expected);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/sent without its attachment: .*500,000 byte limit/),
    );
  });

  it("reports the refusal to a direct sender", async () => {
    const result = await sendDurableMessageBatch({
      cfg,
      channel: "sms",
      to: from,
      payloads: [{ text: "Here it is", mediaUrl: files.tooBig }],
    });

    expect(result).toMatchObject({
      status: "failed",
      error: expect.objectContaining({ message: expect.stringContaining("500,000 byte limit") }),
    });
    expect(sendSmsViaTwilio).not.toHaveBeenCalled();
  });
});
