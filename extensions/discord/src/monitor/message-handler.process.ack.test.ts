import { join } from "node:path";
import { AgentHarnessPreflightError } from "openclaw/plugin-sdk/agent-harness-registration";
import { DEFAULT_EMOJIS } from "openclaw/plugin-sdk/channel-feedback";
import { resolveGroupThreadMentionFacts } from "openclaw/plugin-sdk/channel-inbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import * as pt from "openclaw/plugin-sdk/plugin-test-runtime";
import * as replyTesting from "openclaw/plugin-sdk/reply-payload-testing";
import * as replyRuntime from "openclaw/plugin-sdk/reply-runtime";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { DiscordError } from "../internal/discord.js";
import { trackAddedDiscordReaction } from "../internal/reaction-tracking.js";
import * as h from "./message-handler.process.test-harness.js";
import {
  expectReactAckCallAt,
  getReactionEmojis,
  requireRecord,
  expectFreshFinalText,
  expectRecordFields,
  runBase,
  sendFinal,
} from "./message-handler.process.test-helpers.js";

h.registerDiscordProcessTestLifecycle();
const dispatch = h.dispatchInboundMessageForTest;
const deliver = h.deliverDiscordReply;
const route = h.BASE_CHANNEL_ROUTE;

const runAutomatic = async (
  overrides: Parameters<typeof h.createAutomaticSourceDeliveryContext>[0] = {},
) => h.runProcessDiscordMessage(await h.createAutomaticSourceDeliveryContext(overrides));
const session = { store: "/tmp/openclaw-discord-process-test-sessions.json" };
const messageToolConfig = {
  messages: { groupChat: { visibleReplies: "message_tool" } },
  session,
} satisfies OpenClawConfig;
const quotedBotBody = "Earlier bot reply";
const dispatchCtx = () => requireRecord(h.getLastDispatchCtx(), "dispatch context");
const expectCtx = (fields: Record<string, unknown>) => expectRecordFields(dispatchCtx(), fields);
function message(id: string, content: string | undefined, channelId = "c1") {
  return { id, channelId, content, timestamp: new Date().toISOString(), attachments: [] };
}
function attachment(filename: string, content_type: string, id: string) {
  return { id, url: `https://cdn.discordapp.com/attachments/${filename}`, content_type, filename };
}
const zero = {
  delivered: 0,
  deliveredNotVisible: 0,
  cancelled: 0,
  failedBeforeSend: 0,
  failedAfterSend: 0,
};

it.each([
  ["never", 0],
  ["room_event", 0],
  ["message", 2],
] as const)("honors %s typing policy and admission refreshes", async (mode, refreshes) => {
  dispatch.mockImplementationOnce(async (params) => {
    if (mode === "message") {
      expect(h.typingMocksForTest.sendTyping).not.toHaveBeenCalled();
      await params?.replyOptions?.onReplyStart?.();
      await params?.replyOptions?.onReplyStart?.();
    }
    return sendFinal(params, { text: "long reply" });
  });
  await runAutomatic(
    mode === "room_event"
      ? { inboundEventKind: mode }
      : { cfg: { agents: { defaults: { typingMode: mode } } } },
  );
  if (mode === "room_event") {
    expect(h.getLastDispatchReplyOptions()?.suppressTyping).toBe(true);
  }
  expect(h.typingMocksForTest.sendTyping).toHaveBeenCalledTimes(refreshes);
  expect(deliver).toHaveBeenCalledTimes(1);
});

it("keeps one typing refresh loop for default message-tool replies", async () => {
  vi.useFakeTimers();
  dispatch.mockImplementationOnce(async (params) => {
    await params?.replyOptions?.onReplyStart?.();
    await vi.advanceTimersByTimeAsync(3_500);
    return h.createNoQueuedDispatchResult();
  });
  await runBase({
    shouldRequireMention: false,
    effectiveWasMentioned: false,
    discordConfig: { streaming: { mode: "partial", block: { enabled: true } } },
    cfg: messageToolConfig,
    route,
  });

  expect(h.createDiscordDraftStream).not.toHaveBeenCalled();
  expect(h.typingMocksForTest.sendTyping).toHaveBeenCalledTimes(2);
});

it.each(["delivery", "agent"] as const)("reacts to %s failure", async (failure) => {
  if (failure === "delivery") {
    dispatch.mockResolvedValueOnce({
      ...h.createNoQueuedDispatchResult(),
      settledReceipt: {
        counts: { tool: zero, block: zero, final: { ...zero, failedBeforeSend: 1 } },
        anyVisibleDelivered: false,
      },
    });
  } else {
    h.readAgentRunTerminalOutcomeForTest.mockReturnValueOnce("failed");
    dispatch.mockImplementationOnce((params) =>
      sendFinal(params, { text: "Something failed", isError: true }),
    );
  }
  await runAutomatic();
  expect(getReactionEmojis()).toContain(DEFAULT_EMOJIS.error);
});

it.each(["c1", "dm-u1"])("tracks a confirmed reaction in %s", async (channelId) => {
  dispatch.mockImplementationOnce(async () => {
    trackAddedDiscordReaction({
      accountId: "default",
      channelId,
      messageId: "tracked-m1",
      emoji: "📈",
    });
    trackAddedDiscordReaction({ accountId: "default", channelId, messageId: "next", emoji: "📈" });
    return h.createNoQueuedDispatchResult();
  });
  await runAutomatic({
    ...(channelId === "dm-u1" ? h.createDirectMessageContextOverrides() : {}),
    message: { id: "1001", timestamp: new Date().toISOString(), attachments: [] },
    messageChannelId: channelId === "dm-u1" ? channelId : "fallback-channel",
  });
  expect(getReactionEmojis()).not.toContain("📈");
  expect(h.sendMocksForTest.removeReactionDiscord).toHaveBeenCalledWith(
    channelId,
    "tracked-m1",
    "📈",
    expect.anything(),
  );
});

it.each([
  { ack: "👀", confirmed: "👀", failed: true },
  { ack: "❤️", confirmed: "❤", failed: false },
])("adopts an equivalent confirmed source reaction: %o", async ({ ack, confirmed, failed }) => {
  if (failed) {
    h.sendMocksForTest.reactMessageDiscord.mockRejectedValueOnce(new Error("ack failed"));
    h.readAgentRunTerminalOutcomeForTest.mockReturnValueOnce("failed");
  }
  dispatch.mockImplementationOnce(async () => {
    trackAddedDiscordReaction({
      accountId: "default",
      channelId: "c1",
      messageId: "1001",
      emoji: confirmed,
    });
    return h.createNoQueuedDispatchResult();
  });
  await runAutomatic({
    cfg: { messages: { ackReaction: ack } },
    message: { id: "1001", timestamp: new Date().toISOString(), attachments: [] },
    messageChannelId: "c1",
  });
  expectReactAckCallAt(0, ack, { channelId: "c1" });
  if (failed) {
    expect(h.sendMocksForTest.removeReactionDiscord).toHaveBeenCalledWith(
      "c1",
      "1001",
      ack,
      expect.anything(),
    );
    expect(getReactionEmojis()).toContain(DEFAULT_EMOJIS.error);
  } else {
    expect(h.sendMocksForTest.removeReactionDiscord).not.toHaveBeenCalled();
    expect(getReactionEmojis()).toEqual([ack]);
  }
});

it.each(["failure", "retarget"] as const)(
  "cleans up a confirmed reaction on immediate %s",
  async (event) => {
    const target = { accountId: "default", channelId: "c1", messageId: "tracked-m1", emoji: "📈" };
    if (event === "failure") {
      h.readAgentRunTerminalOutcomeForTest.mockReturnValueOnce("failed");
    }
    dispatch.mockImplementationOnce(async () => {
      trackAddedDiscordReaction(target);
      trackAddedDiscordReaction(target);
      if (event === "retarget") {
        trackAddedDiscordReaction({ ...target, messageId: "tracked-m2" });
      }
      return h.createNoQueuedDispatchResult();
    });
    await runAutomatic();
    const removals = h.sendMocksForTest.removeReactionDiscord.mock.calls.filter(
      ([channel, messageId, emoji]) =>
        channel === "c1" && messageId === "tracked-m1" && emoji === "📈",
    );
    expect(removals).toHaveLength(1);
    if (event === "failure") {
      expect(getReactionEmojis()).toContain(DEFAULT_EMOJIS.error);
    } else {
      expect(getReactionEmojis()).not.toContain("📈");
    }
  },
);

it.each([
  { dryRun: true, enabled: true },
  { dryRun: false, enabled: false },
  { dryRun: false, enabled: true },
])("does not retarget from tool start alone: %o", async ({ dryRun, enabled }) => {
  dispatch.mockImplementationOnce(async (params) => {
    await params?.replyOptions?.onToolStart?.({
      name: "message",
      phase: "start",
      args: {
        action: "react",
        to: "user:u1",
        messageId: "tracked-m1",
        emoji: "📈",
        trackToolCalls: true,
        dryRun,
      },
    });
    trackAddedDiscordReaction({
      accountId: "other",
      channelId: "c1",
      messageId: "tracked-m1",
      emoji: "📈",
    });
    return h.createNoQueuedDispatchResult();
  });
  await runAutomatic({
    cfg: { channels: { discord: { groupPolicy: "open", actions: { reactions: enabled } } } },
    message: { id: "1001", timestamp: new Date().toISOString(), attachments: [] },
    messageChannelId: "fallback-channel",
  });
  expectReactAckCallAt(0, "👀", { channelId: "fallback-channel" });
  expect(h.targetMocksForTest.resolveDiscordTargetChannelId).not.toHaveBeenCalled();
  expect(getReactionEmojis()).toEqual(["👀"]);
});

it("records the cancelled turn without delivering its block reply", async () => {
  const abortController = new AbortController();
  dispatch.mockImplementationOnce(async (params) => {
    abortController.abort();
    await params?.dispatcher.sendBlockReply({ text: "post-abort block payload" });
    return { queuedFinal: false, counts: { final: 0, tool: 0, block: 1 } };
  });
  await runAutomatic({ abortSignal: abortController.signal });
  expect(deliver).not.toHaveBeenCalled();
});
it.each(["current", "aborted", "policy changed"] as const)(
  "continues only with the original inbound authority: %s",
  async (authority) => {
    const touchEntered = createDeferred<void>();
    const releaseTouch = createDeferred<void>();
    const abortController = new AbortController();
    let policyCurrent = true;
    const errorLog = vi.fn();
    const activityError = new Error("Discord thread binding changed during persistence");
    const ctx = await h.createAutomaticSourceDeliveryContext({
      abortSignal: abortController.signal,
      isPolicyCurrent: () => policyCurrent,
      runtime: { log: vi.fn(), error: errorLog },
      cfg: { messages: { statusReactions: { enabled: false } } },
      discordConfig: { streaming: { mode: "off" } },
    });
    ctx.threadBinding = {
      bindingId: "discord:default:c1",
      targetSessionKey: ctx.route.sessionKey,
      targetKind: "subagent",
      conversation: { channel: "discord", accountId: "default", conversationId: "c1" },
      status: "active",
      boundAt: 100,
    };
    ctx.threadBindings.touchThread = async () => {
      touchEntered.resolve();
      await releaseTouch.promise;
      throw activityError;
    };
    dispatch.mockImplementation((params) =>
      sendFinal(params, { text: "Still received your message." }, false),
    );
    const processing = h.runProcessDiscordMessage(ctx);
    await touchEntered.promise;
    if (authority === "aborted") {
      abortController.abort();
    } else if (authority === "policy changed") {
      policyCurrent = false;
    }
    releaseTouch.resolve();
    await expect(processing).resolves.toBeUndefined();
    expect(errorLog).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(activityError.message),
    );
    const expectedDispatches = authority === "current" ? 1 : 0;
    for (const mock of [h.recordInboundSessionForTest, dispatch, deliver]) {
      expect(mock).toHaveBeenCalledTimes(expectedDispatches);
    }
    if (authority === "current") {
      expectFreshFinalText("Still received your message.");
    }
  },
);

it.each([
  ["delivered", "user_request", 1],
  ["policy suppressed", "room_event", 0],
  ["downstream suppressed", "user_request", 1],
  ["delivery failed", "user_request", 1],
  ["aborted", "user_request", 0],
] as const)("settles a conflict: %s", async (outcome, inboundEventKind, sends) => {
  const controller = new AbortController(),
    error = vi.fn();
  dispatch.mockImplementation(async () => {
    if (outcome === "aborted") {
      controller.abort();
    }
    throw new replyTesting.ReplySessionInitConflictError("agent:main:discord:channel:test");
  });
  if (outcome === "downstream suppressed") {
    deliver.mockResolvedValueOnce({ visibleReplySent: false });
  }
  if (outcome === "delivery failed") {
    deliver.mockRejectedValueOnce(new Error("Discord unavailable"));
  }
  const processing = runAutomatic({
    inboundEventKind,
    abortSignal: controller.signal,
    runtime: { log: vi.fn(), error },
    shouldRequireMention: false,
    effectiveWasMentioned: inboundEventKind !== "room_event",
  });
  if (outcome === "delivery failed") {
    await expect(processing).rejects.toMatchObject({ cause: expect.any(Error) });
  } else {
    await expect(processing).resolves.toBeUndefined();
    if (outcome !== "aborted") {
      const notice = `terminal notice ${outcome === "delivered" ? "delivered" : "suppressed"}`;
      expect(error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(notice));
    }
  }
  expect(dispatch).toHaveBeenCalledTimes(outcome === "aborted" ? 1 : 4);
  expect(h.recordInboundSessionForTest).toHaveBeenCalledTimes(1);
  expect(deliver).toHaveBeenCalledTimes(sends);
  if (outcome === "delivered" || outcome === "downstream suppressed") {
    expectFreshFinalText(
      "⚠️ Couldn't process this message because the session stayed busy. Please try again in a moment.",
    );
  }
});

it("rebuilds a released replay without duplicating its pending history", async () => {
  const originalError = new Error("dispatch failed before completion");
  dispatch.mockRejectedValueOnce(originalError);
  const guildHistories = new Map();
  const createReplayContext = () =>
    h.createBaseContext({ guildHistories, historyLimit: 10, inboundEventKind: "room_event" });
  await expect(h.runProcessDiscordMessage(await createReplayContext())).rejects.toBe(originalError);
  expect(guildHistories.get("c1")).toHaveLength(1);
  dispatch.mockResolvedValue(h.createNoQueuedDispatchResult());
  await h.runProcessDiscordMessage(await createReplayContext());
  expect(h.getLastDispatchCtx()?.Body).not.toContain("[Chat messages since your last reply");
  expect(guildHistories.get("c1")).toHaveLength(1);
  expect(guildHistories.get("c1")?.[0]?.messageId).toBe("1001");
});

it.each([true, false])("clears delivered room-event history (group DM=%s)", async (groupDm) => {
  const guildHistories = new Map();
  const fresh = { sender: "Bob", body: "fresh correction", messageId: "fresh" };
  const notify = () => {
    guildHistories.get("c1").push(fresh);
    h.discordInboundEventDelivery.notify({
      sessionKey: route.sessionKey,
      inboundEventKind: "room_event",
      to: "channel:c1",
      accountId: "default",
    });
  };
  if (groupDm) {
    dispatch.mockImplementationOnce(async () => {
      notify();
      return h.createNoQueuedDispatchResult();
    });
  }
  await runBase({
    guildHistories,
    historyLimit: 10,
    isGuildMessage: !groupDm,
    isGroupDm: groupDm,
    shouldRequireMention: false,
    effectiveWasMentioned: false,
    inboundEventKind: "room_event",
    baseSessionKey: route.sessionKey,
    route,
  });
  if (groupDm) {
    expect(h.getLastDispatchCtx()?.GroupRequireMention).toBe(false);
  } else {
    const begin = h.getLastDispatchReplyOptions()?.queuedDeliveryCorrelations?.[0]?.begin;
    const end = begin?.();
    notify();
    end?.();
  }
  expect(guildHistories.get("c1")).toEqual([fresh]);
});

it.each(["existing", "reload", "revocation", "cancellation"] as const)(
  "reads the thread starter only within the admitted lifetime (%s)",
  async (scenario) => {
    const existing = scenario === "existing";
    const id = "1001",
      key = `agent:main:discord:channel:${id}`;
    h.readSessionUpdatedAt.mockImplementation((params?: unknown) =>
      existing && (params as { sessionKey?: string } | undefined)?.sessionKey === key
        ? 1_700_000_000_000
        : undefined,
    );
    let starter = "starter";
    let policyCurrent = true;
    const transport = new AbortController();
    const admitted = new AbortController();
    const assertCurrent = () => admitted.signal.throwIfAborted();
    const get = vi.fn(async () => {
      if (scenario === "revocation") {
        admitted.abort(new Error("admitted source revoked"));
      } else if (scenario === "cancellation") {
        transport.abort(new Error("transport stopped"));
      }
      return { content: starter, author: { id: "222222222222222222" } };
    });
    await runBase({
      route,
      baseSessionKey: key,
      messageChannelId: id,
      threadChannel: { id, name: "child-thread" },
      threadParentId: "parent-1",
      abortSignal: transport.signal,
      isPolicyCurrent: () => policyCurrent,
      cfg: { channels: { discord: { contextVisibility: "allowlist" } } },
      channelConfig: { allowed: true, users: ["222222222222222222"] },
      client: { rest: { get } },
    });
    expectCtx({ ThreadStarterBody: undefined });
    expect(get).not.toHaveBeenCalled();
    starter = "corrected starter";
    policyCurrent = false;
    const read = h.getLastDispatchReplyOptions()?.readSupplementalContext;
    if (existing) {
      expect(read).toBeUndefined();
    } else if (scenario === "reload") {
      expect(await read?.({ config: {}, assertCurrent })).toEqual({ ThreadStarterBody: starter });
    } else {
      const reason = scenario === "revocation" ? "admitted source revoked" : "transport stopped";
      await expect(read?.({ config: {}, assertCurrent })).rejects.toThrow(reason);
      await expect(read?.({ config: {}, assertCurrent })).rejects.toThrow(reason);
      expect(get).toHaveBeenCalledTimes(1);
    }
  },
);

it.each(["transient", "unknown", "forbidden", "missing", "cancelled"] as const)(
  "handles deferred root refresh failure (%s)",
  async (scenario) => {
    const id = "1002";
    const key = `agent:main:discord:channel:${id}`;
    const get = vi.fn(async () => ({
      content: "Prepared root topic",
      author: { id: "222222222222222222" },
    }));
    await runBase({
      route,
      baseSessionKey: key,
      messageChannelId: id,
      threadChannel: { id, name: "child-thread" },
      threadParentId: "parent-1",
      cfg: { channels: { discord: { contextVisibility: "allowlist" } } },
      channelConfig: { allowed: true, users: ["222222222222222222"] },
      client: { rest: { get } },
    });
    const read = h.getLastDispatchReplyOptions()?.readSupplementalContext;
    if (!read) {
      throw new Error("expected a deferred Discord context reader");
    }
    const lifetime = new AbortController();
    const input = { config: {}, assertCurrent: () => lifetime.signal.throwIfAborted() };
    expect(await read(input)).toEqual({ ThreadStarterBody: "Prepared root topic" });
    const failure =
      scenario === "forbidden" || scenario === "missing"
        ? new DiscordError(new Response(null, { status: scenario === "forbidden" ? 403 : 404 }), {})
        : new Error(
            scenario === "unknown"
              ? "PRIVATE_UNCLASSIFIED_READ"
              : "fetch failed: PRIVATE_CONTEXT_CANARY",
          );
    const cancelled = new DOMException("Context cancelled", "AbortError");
    get.mockImplementationOnce(async () => {
      if (scenario === "cancelled") {
        lifetime.abort(cancelled);
      }
      throw failure;
    });
    const reading = read(input);
    if (scenario === "cancelled") {
      await expect(reading).rejects.toBe(cancelled);
    } else if (scenario === "transient" || scenario === "unknown") {
      await expect(reading).rejects.toBeInstanceOf(AgentHarnessPreflightError);
      await expect(reading).rejects.toMatchObject({
        cause: failure,
        userMessage:
          "Discord couldn't refresh this thread's opening message. The reply could not be prepared.",
      });
    } else {
      await expect(reading).resolves.toEqual({ ThreadStarterBody: undefined });
    }
    expect(get).toHaveBeenCalledTimes(2);
  },
);

it.each([true, false])("keeps command provenance (audio=%s)", async (audio) => {
  const fetch = vi.fn(async () => {
    throw new Error("prepared media must not be fetched again");
  });
  const media = { path: "/tmp/openclaw-discord-test/voice.ogg", contentType: "audio/ogg" };
  const text = audio ? "" : "/status";
  await runBase({
    baseText: text,
    messageText: text,
    hasControlCommand: !audio,
    commandAuthorized: true,
    ...(audio
      ? {
          discordRestFetch: fetch,
          preflightAudioTranscript: "/status",
          preparedMedia: [media],
          message: {
            ...message("m-audio-preflight", ""),
            attachments: [attachment("voice.ogg", "audio/ogg", "audio")],
          },
          cfg: messageToolConfig,
        }
      : {}),
  });
  expect(dispatchCtx().CommandTurn).toEqual({
    kind: audio ? "normal" : "text-slash",
    source: audio ? "message" : "text",
    authorized: !audio,
    commandName: audio ? undefined : "status",
    body: text,
  });
  if (audio) {
    expect(fetch).not.toHaveBeenCalled();
    expectCtx({
      BodyForAgent:
        '[Audio, machine-transcribed. Names and numbers may be mis-transcribed; act on the intent and ask only if it is ambiguous]: "/status"',
      RawBody: "",
      CommandBody: "",
      Transcript: "/status",
      media: [expect.objectContaining({ ...media, transcribed: true })],
    });
  }
});

it.each([
  ["voice-note", "dm-1", "hello voice", true, undefined],
  ["thread", "t-1", "hey openclaw", true, "t-1"],
  ["disabled", "c1", "hello dm", false, undefined],
] as const)(
  "sends deferred preflight audio echo once before dispatch (%s)",
  async (kind, channelId, transcript, echoTranscript, threadId) => {
    const events: string[] = [];
    let policyCurrent = true;
    const sendText = vi.fn(async () => {
      events.push("echo");
      return { channel: "discord" as const, messageId: "e1" };
    });
    const plugin = pt.createOutboundTestPlugin({
      id: "discord",
      outbound: { deliveryMode: "direct", sendText },
    });
    pt.setActivePluginRegistry(
      pt.createTestRegistry([{ pluginId: "discord", source: "test", plugin }]),
    );
    onTestFinished(pt.resetPluginRuntimeStateForTest);
    const isVoice = kind === "voice-note";
    if (isVoice) {
      h.recordInboundSessionForTest.mockImplementationOnce(async () => {
        policyCurrent = false;
      });
    }
    dispatch.mockImplementationOnce(async () => {
      events.push("dispatch");
      return h.createNoQueuedDispatchResult();
    });
    const voice = { path: "/tmp/openclaw-discord-test/voice.ogg", kind: "audio" as const };
    const preparedMedia = isVoice
      ? [{ path: "/tmp/openclaw-discord-test/pic.png", contentType: "image/png" }, voice]
      : [voice];
    const voiceAtt = { ...attachment("voice.ogg", "application/ogg", "audio"), waveform: "AAAA" };
    await runBase({
      ...(isVoice
        ? { ...h.createDirectMessageContextOverrides(), isPolicyCurrent: () => policyCurrent }
        : {}),
      ...(threadId ? { threadChannel: { id: threadId, name: "voice" } } : {}),
      messageChannelId: channelId,
      route: { ...route, accountId: "ops" },
      baseText: "",
      messageText: "",
      preflightAudioTranscript: transcript,
      preparedMedia,
      message: {
        ...message("m-voice-echo", "", channelId),
        attachments: isVoice ? [attachment("pic.png", "image/png", "img"), voiceAtt] : [voiceAtt],
      },
      cfg: { session, tools: { media: { audio: { echoTranscript } } } },
    });
    if (!echoTranscript) {
      expect(sendText).not.toHaveBeenCalled();
      return;
    }
    expect(events).toEqual(["echo", "dispatch"]);
    expect(sendText).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        to: `channel:${channelId}`,
        text: `📝 "${transcript}"`,
        accountId: "ops",
        threadId,
      }),
    );
    expectCtx({
      media: preparedMedia.map((m, i) =>
        expect.objectContaining({ ...m, transcribed: i === preparedMedia.length - 1 }),
      ),
    });
  },
);

it.each(["hidden", "attachment-only", "bot-previous"] as const)(
  "preserves permitted reply context and media for %s",
  async (kind) => {
    const hidden = kind === "hidden";
    const bot = kind === "bot-previous";
    const replyId = `m-${kind}`;
    const text = bot ? "<@bot> hit that again" : "<@bot> what is this?";
    const username = hidden ? "mallory" : bot ? "Spartacus" : "bob";
    const body = hidden ? "hidden image" : bot ? quotedBotBody : "";
    const fetchImpl = vi.fn(async () => {
      if (hidden || bot) {
        throw new Error("reply media must not be fetched");
      }
      return new Response(Buffer.from("image"), { headers: { "content-type": "image/png" } });
    });
    await runBase({
      cfg: {
        channels: { discord: { contextVisibility: hidden ? "allowlist" : "all" } },
        messages: { ackReaction: "👀" },
        session,
      },
      channelConfig: hidden ? { allowed: true, users: ["U1"] } : null,
      botUserId: bot ? "bot-1" : undefined,
      discordRestFetch: fetchImpl,
      message: {
        ...message("m-reply", text),
        messageReference: { type: 0, message_id: replyId, channel_id: "c1" },
        referencedMessage: {
          ...message(replyId, body),
          attachments: [attachment("reply.png", "image/png", "att-reply")],
          author: { id: bot ? "bot-1" : "U2", username, discriminator: "0" },
        },
      },
      baseText: text,
      messageText: text,
    });
    expectCtx({ ReplyToId: replyId, ReplyToBody: bot ? body : undefined });
    if (!hidden) {
      expectCtx({ ReplyToSender: username });
    }
    if (hidden) {
      expectCtx({ MediaPath: undefined, MediaPaths: undefined });
    } else if (bot) {
      expectCtx({ RawBody: text, MediaPaths: undefined });
    } else {
      expectCtx({
        media: [expect.objectContaining({ contentType: "image/png", messageId: replyId })],
      });
    }
    expect(fetchImpl).toHaveBeenCalledTimes(hidden || bot ? 0 : 1);
  },
);

it("pins main DM routes without losing direct-message identity", async () => {
  const key = "agent:main:main";
  await runBase({
    ...h.createDirectMessageContextOverrides(),
    cfg: { messages: { ackReaction: "👀" }, session: { ...session, dmScope: "main" } },
    channelConfig: { users: ["user:111"] },
    baseSessionKey: key,
    author: { id: "222", username: "bob", globalName: "Bob", discriminator: "0" },
    sender: { id: "222", label: "bob" },
    route: { ...route, sessionKey: key },
  });
  expect(h.getLastRouteUpdate()).toMatchObject({
    sessionKey: key,
    channel: "discord",
    to: "user:222",
    accountId: "default",
    mainDmOwnerPin: { ownerRecipient: "111", senderRecipient: "222" },
  });
  expectCtx({
    ChatType: "direct",
    From: "discord:222",
    To: "user:222",
    OriginatingTo: "user:222",
    SessionKey: key,
  });
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it.each([false, true])("binds group-thread delivery (warning=%s)", async (warning) => {
  const agents = warning ? ["alice"] : ["alice", "bob"];
  const workspaceRoot = tempDirs.make("discord-group-thread-workspaces-");
  const workspace = (agent: string) => join(workspaceRoot, `workspace-${agent}`);
  const entries = Object.fromEntries(
    ["main", "alice", "bob"].map((id) => [id, { workspace: workspace(id) }]),
  );
  const cfg: OpenClawConfig = {
    agents: { ownership: "explicit", entries },
    broadcast: { "discord:c1": agents },
  };
  const warningPayload = replyTesting.setReplyPayloadMetadata(
    { text: "The attachment could not be processed.", isError: true },
    { nonTerminalToolErrorWarning: true },
  );
  const mediaReply = (id: string, file: string) => ({
    text: id,
    mediaUrl: join(workspace(id), file),
  });
  const ctx = await h.createAutomaticSourceDeliveryContext({
    cfg,
    route,
    baseSessionKey: route.sessionKey,
    discordConfig: { streaming: { mode: "partial" } },
    groupThread: resolveGroupThreadMentionFacts({
      cfg,
      channel: "discord",
      peerId: "c1",
      text: "Review this attachment.",
    }),
  });
  const actual = await vi.importActual<typeof replyRuntime>("openclaw/plugin-sdk/reply-runtime");
  const errors = vi.spyOn(ctx.runtime, "error");
  const participantRuns: string[] = [];
  h.dispatchBufferedReplyForTest.mockImplementationOnce((params) =>
    actual.dispatchReplyWithBufferedBlockDispatcher({
      ...params,
      dispatchReplyFromConfig: async ({ ctx: participant, dispatcher }) => {
        const agentId = participant.AgentId ?? "main";
        participantRuns.push(agentId);
        dispatcher.sendBlockReply({ ...mediaReply(agentId, "reasoning.txt"), isReasoning: true });
        const queuedFinal = dispatcher.sendFinalReply(
          warning ? warningPayload : mediaReply(agentId, "answer.txt"),
        );
        return { queuedFinal, counts: dispatcher.getQueuedCounts() };
      },
    }),
  );
  await h.runProcessDiscordMessage(ctx);
  expect(errors.mock.calls).toEqual([]);
  expect(participantRuns).toEqual(agents);
  expect(deliver).toHaveBeenCalledTimes(agents.length * 2);
  for (const agentId of agents) {
    const root = workspace(agentId);
    for (const kind of ["block", "final"]) {
      const reply =
        warning && kind === "final"
          ? { text: warningPayload.text }
          : {
              mediaUrl: join(root, `${kind === "block" ? "reasoning" : "answer"}.txt`),
            };
      expect(deliver).toHaveBeenCalledWith(
        expect.objectContaining({
          target: "channel:c1",
          accountId: "default",
          sessionKey: `agent:${agentId}:discord:channel:c1`,
          mediaLocalRoots: expect.arrayContaining([root]),
          kind,
          replies: [expect.objectContaining(reply)],
        }),
      );
    }
  }
  expect(h.createDiscordDraftStream).not.toHaveBeenCalled();
});
