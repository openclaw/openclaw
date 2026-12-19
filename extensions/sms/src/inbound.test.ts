import { expectDefined } from "@openclaw/normalization-core";
import { deriveDurableFinalDeliveryRequirements } from "openclaw/plugin-sdk/channel-outbound";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import type { unlinkIfExists as unlinkIfExistsType } from "openclaw/plugin-sdk/media-runtime";
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-payload";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchSmsInboundEvent, type SmsChannelRuntime } from "./inbound.js";
import type { sendSmsViaTwilio as sendSmsViaTwilioType } from "./twilio.js";
import type { ResolvedSmsAccount, SmsInboundMessage } from "./types.js";
import { createSmsTestAccount } from "./webhook.test-support.js";

const sendSmsViaTwilio = vi.hoisted(() =>
  vi.fn<typeof sendSmsViaTwilioType>(async () => ({ sid: "SM-pair", to: "+15551234567" })),
);
const unlinkIfExistsMock = vi.hoisted(() =>
  vi.fn<typeof unlinkIfExistsType>(async () => undefined),
);

vi.mock("./twilio.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./twilio.js")>()),
  sendSmsViaTwilio,
}));
// mock-isolation: Inbound fixtures own media cleanup without loading the production media runtime.
vi.mock("openclaw/plugin-sdk/media-runtime", () => ({ unlinkIfExists: unlinkIfExistsMock }));

type SmsTurnAdoptionLifecycle = NonNullable<
  Parameters<SmsChannelRuntime["inbound"]["run"]>[0]["turnAdoptionLifecycle"]
>;

function createAccount(overrides: Partial<ResolvedSmsAccount> = {}): ResolvedSmsAccount {
  return createSmsTestAccount({ accountId: "default", ...overrides });
}

function createRuntime() {
  const readAllowFromStore = vi.fn(async () => [] as string[]);
  const upsertPairingRequest = vi.fn(async () => ({ code: "PAIR123", created: true }));
  const resolveAgentRoute = vi.fn();
  const isControlCommandMessage = vi.fn((body: string) => body.trim().startsWith("/"));
  const shouldComputeCommandAuthorized = vi.fn((body: string) => body.trim().startsWith("/"));
  const run = vi.fn<
    (params: {
      turnAdoptionLifecycle?: SmsTurnAdoptionLifecycle;
      adapter: {
        ingest: (
          msg: Pick<SmsInboundMessage, "from" | "to" | "body" | "messageSid" | "accountSid">,
        ) => unknown;
        resolveTurn: (
          ingested: unknown,
        ) => Promise<{ route: { agentId: string; sessionKey: string } }>;
      };
    }) => Promise<void>
  >(async () => undefined);
  const buildContext = vi.fn();
  const saveRemoteMedia = vi.fn(async () => ({
    id: "media-1",
    path: "/tmp/mms-1.jpg",
    size: 128,
    contentType: "image/jpeg",
  }));
  const runtime = {
    commands: { isControlCommandMessage, shouldComputeCommandAuthorized },
    pairing: { readAllowFromStore, upsertPairingRequest },
    routing: { resolveAgentRoute },
    inbound: { ingress: createPluginRuntimeMock().channel.inbound.ingress, run, buildContext },
    media: { saveRemoteMedia },
    session: { resolveStorePath: vi.fn(), recordInboundSession: vi.fn() },
    reply: { dispatchReplyWithBufferedBlockDispatcher: vi.fn() },
  } as unknown as SmsChannelRuntime;
  return {
    runtime,
    readAllowFromStore,
    upsertPairingRequest,
    resolveAgentRoute,
    isControlCommandMessage,
    shouldComputeCommandAuthorized,
    run,
    buildContext,
    saveRemoteMedia,
  };
}

const SMS_FROM = "+15551234567";
const SMS_TO = "+15557654321";
const SMS_SESSION_KEY = `agent:main:sms:direct:${SMS_FROM}`;

function createAuthorizedRuntime() {
  const mocks = createRuntime();
  mocks.resolveAgentRoute.mockReturnValue({
    agentId: "main",
    accountId: "default",
    sessionKey: SMS_SESSION_KEY,
  });
  return mocks;
}

async function resolveAuthorizedSmsTurn(params: {
  body: string;
  messageSid: string;
  commandRequested?: boolean;
  isTextCommand?: boolean;
}) {
  const mocks = createAuthorizedRuntime();
  if (params.commandRequested !== undefined) {
    mocks.shouldComputeCommandAuthorized.mockReturnValue(params.commandRequested);
  }
  if (params.isTextCommand !== undefined) {
    mocks.isControlCommandMessage.mockReturnValue(params.isTextCommand);
  }
  mocks.buildContext.mockReturnValue({ SessionKey: SMS_SESSION_KEY });
  const msg = {
    from: SMS_FROM,
    to: SMS_TO,
    body: params.body,
    messageSid: params.messageSid,
    accountSid: "AC123",
    media: [],
  };
  await dispatch(mocks.runtime, msg);
  const runParams = expectDefined(mocks.run.mock.calls[0]?.[0], "SMS inbound run parameters");
  const turn = await runParams.adapter.resolveTurn(runParams.adapter.ingest(msg));
  return { ...mocks, runParams, turn };
}

function createMmsMessage(messageSid: string) {
  return {
    from: SMS_FROM,
    to: SMS_TO,
    body: "",
    messageSid,
    accountSid: "AC123",
    media: [
      {
        url: `https://api.twilio.com/2010-04-01/Accounts/AC123/Messages/${messageSid}/Media/ME${"1".repeat(32)}`,
        contentType: "image/jpeg",
      },
    ],
  };
}

function dispatch(
  channelRuntime: SmsChannelRuntime,
  msg: SmsInboundMessage,
  overrides: Partial<Parameters<typeof dispatchSmsInboundEvent>[0]> = {},
) {
  return dispatchSmsInboundEvent({
    cfg: {},
    account: createAccount({ dmPolicy: "allowlist", allowFrom: [SMS_FROM] }),
    channelRuntime,
    receivedAt: 1_700_000_000_123,
    msg,
    ...overrides,
  });
}

function lifecycle(): SmsTurnAdoptionLifecycle {
  return { onAdopted: vi.fn(async () => undefined), onDeferred: vi.fn(), onAbandoned: vi.fn() };
}

function expectCleanedMedia() {
  expect(unlinkIfExistsMock).toHaveBeenCalledExactlyOnceWith("/tmp/mms-1.jpg");
}

describe("dispatchSmsInboundEvent", () => {
  beforeEach(() => {
    unlinkIfExistsMock.mockReset().mockResolvedValue(undefined);
  });

  it("keeps a final picture reply on the durable media path when it targets the inbound text", async () => {
    const { turn } = await resolveAuthorizedSmsTurn({
      body: "draw me a picture",
      messageSid: "SM1",
    });
    const { delivery } = turn as unknown as {
      delivery: {
        preparePayload?: (payload: ReplyPayload, info: { kind: "final" }) => ReplyPayload;
        durable: (payload: ReplyPayload, info: { kind: "final" }) => { replyToId?: string | null };
      };
    };
    const info = { kind: "final" } as const;
    const reply: ReplyPayload = {
      text: "Here it is",
      mediaUrl: "/tmp/picture.png",
      replyToId: "SM1",
    };
    const payload = delivery.preparePayload?.(reply, info) ?? reply;
    const route = delivery.durable(payload, info);

    expect(payload).toEqual({ text: "Here it is", mediaUrl: "/tmp/picture.png" });
    expect(route.replyToId).toBeNull();
    expect(deriveDurableFinalDeliveryRequirements({ payload, replyToId: route.replyToId })).toEqual(
      { text: true, media: true, messageSendingHooks: true },
    );
  });

  it("creates and sends a pairing challenge for first-time SMS senders", async () => {
    const { runtime, run, saveRemoteMedia, upsertPairingRequest } = createRuntime();

    await dispatch(
      runtime,
      { ...createMmsMessage("SM-inbound"), body: "hello" },
      { account: createAccount(), receivedAt: 1_700_000_000_000 },
    );

    expect(upsertPairingRequest).toHaveBeenCalledWith({
      channel: "sms",
      accountId: "default",
      id: "+15551234567",
    });
    expect(sendSmsViaTwilio).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ to: "+15551234567", text: expect.stringContaining("PAIR123") }),
    );
    expect(saveRemoteMedia).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("treats a sender ID that spells a paired number as an unapproved sender", async () => {
    sendSmsViaTwilio.mockClear();
    const { runtime, run, readAllowFromStore, upsertPairingRequest } = createRuntime();
    readAllowFromStore.mockResolvedValue(["+4520123456"]);
    const warn = vi.fn();

    await dispatch(
      runtime,
      {
        from: "A4520123456",
        to: SMS_TO,
        body: "/send on",
        messageSid: "SM-id",
        accountSid: "AC123",
        media: [],
      },
      { account: createAccount(), log: { warn } },
    );

    expect(run).not.toHaveBeenCalled();
    expect(upsertPairingRequest).not.toHaveBeenCalled();
    expect(sendSmsViaTwilio).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith("SMS sender A4520123456 is not authorized");
  });

  it("does not start a turn for an allowed sender ID that cannot receive replies", async () => {
    sendSmsViaTwilio.mockClear();
    const { runtime, run } = createRuntime();
    const warn = vi.fn();

    await dispatch(
      runtime,
      {
        from: "Mallory",
        to: SMS_TO,
        body: "hi",
        messageSid: "SM-open",
        accountSid: "AC123",
        media: [],
      },
      { account: createAccount({ dmPolicy: "open", allowFrom: ["*"] }), log: { warn } },
    );

    expect(run).not.toHaveBeenCalled();
    expect(sendSmsViaTwilio).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      "SMS sender Mallory is a sender ID that cannot receive replies; skipped",
    );
  });

  it("cleans downloaded MMS files when sender access is revoked before dispatch", async () => {
    const mocks = createRuntime();
    const account = createAccount({ dmPolicy: "allowlist", allowFrom: [SMS_FROM] });
    mocks.resolveAgentRoute.mockImplementation(() => {
      account.allowFrom = [];
      return { agentId: "main", accountId: "default", sessionKey: SMS_SESSION_KEY };
    });

    await dispatch(
      mocks.runtime,
      { ...createMmsMessage("MM-revoked"), body: "photo" },
      { account },
    );

    expect(mocks.saveRemoteMedia).toHaveBeenCalledOnce();
    expect(mocks.run).not.toHaveBeenCalled();
    expectCleanedMedia();
  });

  it.each([
    "abandoned",
    "adopted",
    "before adoption",
    "after deferral",
    "queue-cap-old",
    "queue-cap-new",
    "legacy abandonment",
  ] as const)("settles downloaded MMS files when %s", async (phase) => {
    const mocks = createAuthorizedRuntime();
    const events: string[] = [];
    const failure = new Error("durable adoption failed");
    const original = lifecycle();
    const dropReason = phase === "queue-cap-old" || phase === "queue-cap-new" ? phase : undefined;
    let wrapped: SmsTurnAdoptionLifecycle | undefined;
    if (phase === "after deferral") {
      original.onAdopted = vi.fn(async () => {
        throw failure;
      });
    }
    original.onAbandoned = vi.fn(() => {
      events.push("abandon");
    });
    original.onDropped = vi.fn(async (reason) => {
      events.push(reason);
    });
    if (phase === "legacy abandonment") {
      original.onDropped = undefined;
    }
    unlinkIfExistsMock.mockImplementationOnce(async () => {
      events.push("cleanup");
    });
    const msg = createMmsMessage("MM-lifecycle");
    mocks.run.mockImplementationOnce(async ({ turnAdoptionLifecycle, adapter }) => {
      wrapped = turnAdoptionLifecycle;
      if (phase === "legacy abandonment") {
        expect(wrapped?.onDropped).toBeUndefined();
        wrapped?.onDeferred?.();
        return;
      }
      if (phase === "before adoption") {
        throw failure;
      }
      if (phase !== "adopted" && phase !== "queue-cap-new") {
        wrapped?.onDeferred?.();
      } else if (phase === "adopted") {
        await adapter.resolveTurn(adapter.ingest(msg));
        expect(mocks.buildContext.mock.calls[0]?.[0]).toMatchObject({
          message: { bodyForAgent: "" },
          media: [{ path: "/tmp/mms-1.jpg", contentType: "image/jpeg", messageId: msg.messageSid }],
        });
      }
      if (phase === "queue-cap-new") {
        await wrapped?.onDropped?.(phase);
      } else if (phase !== "abandoned" && phase !== "queue-cap-old") {
        await wrapped?.onAdopted();
      }
    });
    const pending = dispatch(mocks.runtime, msg, {
      turnAdoptionLifecycle: original,
    });
    if (phase === "before adoption" || phase === "after deferral") {
      await expect(pending).rejects.toBe(failure);
      expectCleanedMedia();
      return;
    }
    await pending;
    if (dropReason) {
      if (dropReason === "queue-cap-old") {
        expect(unlinkIfExistsMock).not.toHaveBeenCalled();
        await wrapped?.onDropped?.(dropReason);
      }
      expectCleanedMedia();
      expect(original.onDropped).toHaveBeenCalledExactlyOnceWith(dropReason);
      expect(original.onAbandoned).not.toHaveBeenCalled();
      expect(events).toEqual(["cleanup", dropReason]);
      return;
    }
    expect(unlinkIfExistsMock).not.toHaveBeenCalled();
    if (phase === "adopted") {
      expect(original.onAdopted).toHaveBeenCalledOnce();
    } else {
      expect(original.onDeferred).toHaveBeenCalledOnce();
      await wrapped?.onAbandoned?.();
      await vi.waitFor(() => expect(original.onAbandoned).toHaveBeenCalledOnce());
      expectCleanedMedia();
      expect(events).toEqual(["cleanup", "abandon"]);
    }
  });

  it.each<[string, string, boolean]>([
    ["/status", "SM-command", true],
    ["please inspect /tmp/foo", "SM-inline-token", false],
  ])("authorizes %s with the correct command kind", async (body, messageSid, isTextCommand) => {
    const { buildContext } = await resolveAuthorizedSmsTurn({
      body,
      messageSid,
      commandRequested: true,
      isTextCommand,
    });
    expect(buildContext.mock.calls[0]?.[0]).toMatchObject({
      message: { rawBody: body, commandBody: body },
      access: { commands: { authorized: true } },
      command: isTextCommand ? { kind: "text-slash", body, authorized: true } : undefined,
      extra: { MessageSid: messageSid, SenderE164: SMS_FROM },
    });
  });
});
