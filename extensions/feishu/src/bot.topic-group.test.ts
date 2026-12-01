import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { createRuntimeEnv } from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "./bot.cleanup.test-support.js";
import type { ClawdbotConfig, PluginRuntime } from "../runtime-api.js";
import { handleFeishuMessage, type FeishuMessageEvent } from "./bot.js";
import {
  createFeishuTestConfig,
  createFeishuTestEvent,
  createFeishuTestRoute,
  fetchedMessage,
  replyDispatcher,
  withFeishuRuntimeDefaults,
} from "./bot.test-support.js";
import { feishuDedupeState } from "./dedup-state.js";
import { setFeishuRuntime } from "./runtime.js";

const { getMessage, getChat, dispatch, resolveRoute, createClient } = vi.hoisted(() => ({
  getMessage: vi.fn<typeof import("./send.js").getMessageFeishu>(),
  getChat: vi.fn(),
  dispatch: vi
    .fn<PluginRuntime["channel"]["reply"]["dispatchReplyWithBufferedBlockDispatcher"]>()
    .mockResolvedValue({ queuedFinal: false, counts: { tool: 0, block: 0, final: 1 } }),
  resolveRoute: vi.fn<PluginRuntime["channel"]["routing"]["resolveAgentRoute"]>(() =>
    createFeishuTestRoute(),
  ),
  createClient: vi.fn(),
}));

// mock-isolation: Fixture messages avoid live Feishu thread/message fetches.
vi.mock("./send.js", () => ({
  getMessageFeishu: getMessage,
  listFeishuThreadMessages: vi.fn().mockResolvedValue([]),
  sendMessageFeishu: vi.fn(),
}));

// mock-isolation: Capture reply routing without constructing transport dispatchers.
vi.mock("./reply-dispatcher.js", () => ({
  createFeishuReplyDispatcher: vi.fn(() => replyDispatcher()),
}));

// mock-isolation: Keep previews disabled without reading persisted session reasoning settings.
vi.mock("./reasoning-preview.js", () => ({
  resolveFeishuReasoningPreviewEnabled: vi.fn(async () => false),
}));

// mock-isolation: Fixture chat metadata avoids live Feishu API access.
vi.mock("./client.js", () => ({
  createFeishuClient: createClient,
}));

let runtimeConfig = {} as ClawdbotConfig;

async function dispatchMessage(params: { cfg: ClawdbotConfig; event: FeishuMessageEvent }) {
  runtimeConfig = withFeishuRuntimeDefaults(params.cfg);
  await handleFeishuMessage({ ...params, runtime: createRuntimeEnv() });
}

describe("Feishu native topic-group inbound routing", () => {
  const makeConfig = (
    chatId: string,
    groupOverrides: NonNullable<
      NonNullable<NonNullable<ClawdbotConfig["channels"]>["feishu"]>["groups"]
    >[string],
  ) =>
    createFeishuTestConfig({
      appId: "cli_test",
      appSecret: "sec_test", // pragma: allowlist secret
      resolveSenderNames: false,
      groups: {
        [chatId]: {
          requireMention: false,
          ...groupOverrides,
        },
      },
    });

  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    feishuDedupeState.reset();
    getMessage.mockResolvedValue(null);
    getChat.mockReset();
    createClient.mockReturnValue({
      im: { chat: { get: getChat } },
    });
    resolveRoute.mockImplementation(() => createFeishuTestRoute());
    setFeishuRuntime(
      createPluginRuntimeMock({
        config: { current: vi.fn(() => runtimeConfig) },
        channel: {
          routing: { resolveAgentRoute: resolveRoute },
          session: {
            readSessionUpdatedAtAsync: vi.fn(async () => undefined),
            resolveStorePath: vi.fn(() => "/tmp/feishu-topic-group-sessions.json"),
            recordInboundSession: vi.fn(async () => undefined),
          },
          commands: { shouldComputeCommandAuthorized: vi.fn(() => false) },
          inbound: { buildContext: buildChannelInboundEventContext },
          reply: { dispatchReplyWithBufferedBlockDispatcher: dispatch },
        },
      }),
    );
  });

  it.each([
    ["group_topic", "oc_native_topic:topic:omt_native_1"],
    ["group_topic_sender", "oc_native_topic:topic:omt_native_1:sender:ou-topic-user"],
  ] as const)(
    "keeps native topic-group starter and follow-up turns in one %s session when chat_type is group",
    async (groupSessionScope, expectedPeerId) => {
      const chatId = "oc_native_topic";
      getChat.mockResolvedValue({
        code: 0,
        data: { chat_mode: "topic", name: "Ops Q&A" },
      });
      const cfg = makeConfig(chatId, { groupSessionScope });

      // Turn 1: native topic starter event (chat_type="group", no root_id, thread_id="omt_*")
      await dispatchMessage({
        cfg,
        event: createFeishuTestEvent({
          messageId: "om_starter_1",
          chatId,
          chatType: "group",
          senderOpenId: "ou-topic-user",
          text: "First question in topic",
          message: { thread_id: "omt_native_1" },
        }),
      });

      // Turn 2: follow-up / quoted reply inside the same native topic (root_id="om_*", thread_id="omt_*")
      await dispatchMessage({
        cfg,
        event: createFeishuTestEvent({
          messageId: "om_followup_2",
          chatId,
          chatType: "group",
          senderOpenId: "ou-topic-user",
          text: "Follow-up question",
          message: { root_id: "om_starter_1", thread_id: "omt_native_1" },
        }),
      });

      const expectedPeer = { kind: "group" as const, id: expectedPeerId };
      const expectedParent = { kind: "group" as const, id: chatId };
      expect(resolveRoute).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ peer: expectedPeer, parentPeer: expectedParent }),
      );
      expect(resolveRoute).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ peer: expectedPeer, parentPeer: expectedParent }),
      );
      // Both topic-mode classification and group-name resolution share one cached im.chat.get lookup.
      expect(getChat).toHaveBeenCalledTimes(1);
    },
  );

  it("hydrates missing thread_id on native topic-group starter events arriving with chat_type=group", async () => {
    const chatId = "oc_native_hydrate";
    getChat.mockResolvedValue({
      code: 0,
      data: { chat_mode: "topic", name: "Hydrate Topic Group" },
    });
    getMessage.mockResolvedValueOnce(
      fetchedMessage("om_starter_no_thread", "topic starter", {
        chatId,
        chatType: "group",
        threadId: "omt_hydrated_1",
      }),
    );
    const cfg = makeConfig(chatId, { groupSessionScope: "group_topic" });

    await dispatchMessage({
      cfg,
      event: createFeishuTestEvent({
        messageId: "om_starter_no_thread",
        chatId,
        chatType: "group",
        senderOpenId: "ou-topic-user",
        text: "Starter without thread_id",
      }),
    });

    await dispatchMessage({
      cfg,
      event: createFeishuTestEvent({
        messageId: "om_reply_after_hydrate",
        chatId,
        chatType: "group",
        senderOpenId: "ou-topic-user",
        text: "Follow-up reply",
        message: { root_id: "om_starter_no_thread", thread_id: "omt_hydrated_1" },
      }),
    });

    const expectedPeer = { kind: "group" as const, id: `${chatId}:topic:omt_hydrated_1` };
    expect(getMessage).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: "om_starter_no_thread" }),
    );
    expect(resolveRoute).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ peer: expectedPeer }),
    );
    expect(resolveRoute).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ peer: expectedPeer }),
    );
  });

  it("preserves root_id session continuity for ordinary groups with replyInThread enabled", async () => {
    const chatId = "oc_ordinary_group";
    getChat.mockResolvedValue({
      code: 0,
      data: { chat_mode: "group", name: "Ordinary Group" },
    });
    const cfg = makeConfig(chatId, {
      groupSessionScope: "group_topic",
      replyInThread: "enabled",
    });

    await dispatchMessage({
      cfg,
      event: createFeishuTestEvent({
        messageId: "om_ordinary_first",
        chatId,
        chatType: "group",
        senderOpenId: "ou-topic-user",
        text: "Ordinary message",
      }),
    });

    // Ordinary group starters must not trigger native-topic thread_id hydration.
    expect(getMessage).not.toHaveBeenCalled();

    await dispatchMessage({
      cfg,
      event: createFeishuTestEvent({
        messageId: "om_ordinary_second",
        chatId,
        chatType: "group",
        senderOpenId: "ou-topic-user",
        text: "Reply in bot-created thread",
        message: { root_id: "om_ordinary_first", thread_id: "omt_created_later" },
      }),
    });

    const expectedPeer = { kind: "group" as const, id: `${chatId}:topic:om_ordinary_first` };
    expect(resolveRoute).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ peer: expectedPeer }),
    );
    expect(resolveRoute).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ peer: expectedPeer }),
    );
  });

  it("falls back to ordinary group routing without throwing when im.chat.get fails", async () => {
    const chatId = "oc_chat_get_error";
    getChat.mockRejectedValue(new Error("permission denied"));
    const cfg = makeConfig(chatId, { groupSessionScope: "group_topic" });

    await dispatchMessage({
      cfg,
      event: createFeishuTestEvent({
        messageId: "om_fallback_reply",
        chatId,
        chatType: "group",
        senderOpenId: "ou-topic-user",
        text: "Reply when chat info lookup fails",
        message: { root_id: "om_fallback_root", thread_id: "omt_fallback_thread" },
      }),
    });

    expect(resolveRoute).toHaveBeenCalledWith(
      expect.objectContaining({
        peer: { kind: "group", id: `${chatId}:topic:om_fallback_root` },
      }),
    );
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("keeps native topic-group routing stable when metadata refresh fails after TTL expiry", async () => {
    vi.useFakeTimers();
    const chatId = "oc_native_refresh";
    getChat
      .mockResolvedValueOnce({
        code: 0,
        data: { chat_mode: "topic", name: "Ops Q&A" },
      })
      .mockRejectedValueOnce(new Error("temporary timeout"));
    const cfg = makeConfig(chatId, { groupSessionScope: "group_topic" });

    await dispatchMessage({
      cfg,
      event: createFeishuTestEvent({
        messageId: "om_refresh_starter",
        chatId,
        chatType: "group",
        senderOpenId: "ou-topic-user",
        text: "Opening question",
        message: { thread_id: "omt_native_refresh" },
      }),
    });

    // Expire the 30-minute metadata cache TTL so turn 2 triggers a refresh that fails.
    vi.advanceTimersByTime(30 * 60_000);

    await dispatchMessage({
      cfg,
      event: createFeishuTestEvent({
        messageId: "om_refresh_followup",
        chatId,
        chatType: "group",
        senderOpenId: "ou-topic-user",
        text: "Follow-up after refresh failure",
        message: { root_id: "om_refresh_starter", thread_id: "omt_native_refresh" },
      }),
    });

    const expectedPeer = { kind: "group" as const, id: `${chatId}:topic:omt_native_refresh` };
    expect(resolveRoute).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ peer: expectedPeer }),
    );
    expect(resolveRoute).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ peer: expectedPeer }),
    );
    expect(getChat).toHaveBeenCalledTimes(2);
  });
});
