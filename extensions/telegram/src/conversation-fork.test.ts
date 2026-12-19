import {
  clearRuntimeConfigSnapshot,
  getRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { prepareTelegramConversationFork } from "./conversation-fork.js";

const mocks = vi.hoisted(() => ({ bind: vi.fn(), create: vi.fn(), capabilities: vi.fn() }));
// mock-isolation: Exercise topic placement with a fake binding owner, without opening Gateway storage.
vi.mock("openclaw/plugin-sdk/session-binding-runtime", () => ({
  getSessionBindingService: () => ({ bind: mocks.bind, getCapabilities: mocks.capabilities }),
}));
// mock-isolation: Observe native topic creation without loading a live Telegram transport.
vi.mock("./send-runtime.js", () => ({
  loadTelegramSendModule: async () => ({ createForumTopicTelegram: mocks.create }),
}));
// mock-isolation: Keep fork rechecks independent of the process-wide Telegram binding registry.
vi.mock("./thread-bindings.js", () => ({
  getTelegramThreadBindingManager: () => ({
    topicEndpoint: "telegram",
    currentBotUserId: () => 123456,
  }),
}));
const params = () => ({
  cfg: {
    channels: { telegram: { accounts: { work: { botToken: "123456:telegram-fork-fixture" } } } },
  },
  accountId: "work",
  source: {
    conversationId: "-1012345678901:topic:7",
    parentConversationId: "-1012345678901",
    threadId: "7",
  },
  isGroup: true,
  senderId: "42",
  assertCurrent: vi.fn(),
});

beforeEach(() => {
  vi.resetAllMocks();
  mocks.capabilities.mockReturnValue({ bindSupported: true, placements: ["current"] });
  mocks.create.mockResolvedValue({ chatId: "-1012345678901", topicId: 89 });
  mocks.bind.mockImplementation(async (input) => ({
    ...input,
    status: "active",
    bindingId: "work:89",
    boundAt: 1,
  }));
});

describe("Telegram conversation fork", () => {
  it("binds forum recaps to the received endpoint and refuses non-message rewrites", async () => {
    const prepared = await prepareTelegramConversationFork(params());
    if (!prepared.ok || !prepared.bindRecapDelivery) {
      throw new Error("Missing Telegram recap delivery owner");
    }
    const bind = prepared.bindRecapDelivery;
    const data = bind({
      text: "Edited",
      channelData: {
        telegram: { expectedBotUserId: 654321, expectedApiEndpointId: "other" },
      },
    });
    expect(data.telegram).toMatchObject({ expectedApiEndpointId: "telegram", linkPreview: false });
    expect(data.telegram).not.toHaveProperty("expectedBotUserId", 654321);
    expect(() => bind({ location: { latitude: 1, longitude: 2 } })).toThrow(/locations/);
    expect(() => bind({ channelData: { telegram: { reaction: { emoji: "👍" } } } })).toThrow(
      /reactions/,
    );
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("creates a sibling topic then binds its exact identity as an ordinary session", async () => {
    const request = params();
    const prepared = await prepareTelegramConversationFork({ ...request, title: "Branch" });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) {
      throw new Error(prepared.reason);
    }
    expect(prepared.formatRecap!("Forum copy").channelData).toEqual({
      telegram: { linkPreview: false, expectedApiEndpointId: "telegram" },
    });
    const created = await prepared.create("agent:main:fork:child");
    expect(mocks.create).toHaveBeenCalledWith(
      "-1012345678901",
      "Branch",
      expect.objectContaining({
        accountId: "work",
        assertPlatformSendAuthorized: expect.any(Function),
      }),
    );
    expect(mocks.bind).toHaveBeenCalledWith(
      expect.objectContaining({
        targetKind: "session",
        targetSessionKey: "agent:main:fork:child",
        placement: "current",
        conversation: {
          channel: "telegram",
          accountId: "work",
          conversationId: "-1012345678901:topic:89",
          parentConversationId: "-1012345678901",
        },
        assertCurrent: expect.any(Function),
      }),
    );
    expect(created.url).toBe("https://t.me/c/12345678901/89");
  });

  it("binds a private fork only to the sender's own bot topic and never constructs a group URL", async () => {
    const input = {
      ...params(),
      isGroup: false,
      channelContext: { chat: { topicId: 7, botUserId: 123456, botApiEndpointId: "telegram" } },
      source: { conversationId: "42:topic:7", parentConversationId: "42", threadId: "7" },
    };
    for (const invalid of [
      { ...input, channelContext: undefined },
      { ...input, channelContext: { chat: { topicId: 7, botApiEndpointId: "telegram" } } },
      { ...input, channelContext: { chat: { topicId: 7, botUserId: 123456 } } },
      { ...input, channelContext: { chat: { ...input.channelContext.chat, botUserId: 654321 } } },
      { ...input, channelContext: { chat: { ...input.channelContext.chat, topicId: 8 } } },
      { ...input, senderId: "43" },
      { ...input, source: { ...input.source, parentConversationId: "43" } },
      { ...input, source: { ...input.source, threadId: "43:topic:7" } },
      { ...input, source: { ...input.source, threadId: "8" } },
      { ...input, source: { conversationId: "42" } },
    ]) {
      expect((await prepareTelegramConversationFork(invalid)).ok).toBe(false);
    }
    expect(mocks.create).not.toHaveBeenCalled();
    mocks.create.mockResolvedValue({ chatId: "42", topicId: 89 });
    const prepared = await prepareTelegramConversationFork(input);
    if (!prepared.ok) {
      throw new Error(prepared.reason);
    }
    const result = await prepared.create("agent:main:fork:private");
    expect(result.url).toBeUndefined();
    expect(mocks.create).toHaveBeenCalledWith(
      "42",
      "Forked conversation",
      expect.objectContaining({ expectedBotUserId: 123456 }),
    );
    expect(prepared.formatRecap?.("Private copy").channelData).toEqual({
      telegram: {
        linkPreview: false,
        expectedApiEndpointId: "telegram",
        expectedBotUserId: 123456,
      },
    });
    expect(mocks.bind).toHaveBeenCalledWith(
      expect.objectContaining({
        targetSessionKey: "agent:main:fork:private",
        metadata: { threadName: "Forked conversation", boundBy: "42", privateTopicFork: true },
        conversation: {
          channel: "telegram",
          accountId: "work",
          conversationId: "42:topic:89",
          parentConversationId: "42",
        },
      }),
    );
  });

  it.each([true, false])(
    "rejects a fork delivered to a different API before preparation (group=%s)",
    async (isGroup) => {
      const request = params();
      const account = request.cfg.channels.telegram.accounts.work;
      setRuntimeConfigSnapshot(request.cfg);
      try {
        const cfg = getRuntimeConfigSnapshot({ capture: true })!;
        setRuntimeConfigSnapshot({
          channels: {
            telegram: {
              accounts: { work: { ...account, apiRoot: "https://api.telegram.org/test" } },
            },
          },
        });
        const prepared = await prepareTelegramConversationFork({
          ...request,
          cfg,
          isGroup,
          source: isGroup ? request.source : { conversationId: "42:topic:7" },
          channelContext: { chat: { topicId: 7, botUserId: 123456, botApiEndpointId: "telegram" } },
        });
        expect(prepared).toMatchObject({ ok: false, reason: expect.stringContaining("endpoint") });
        expect(mocks.capabilities).not.toHaveBeenCalled();
        expect(mocks.create).not.toHaveBeenCalled();
      } finally {
        clearRuntimeConfigSnapshot();
      }
    },
  );

  it("reports the created private topic if the account switches bots before binding", async () => {
    const request = params();
    const prepared = await prepareTelegramConversationFork({
      ...request,
      isGroup: false,
      channelContext: { chat: { topicId: 7, botUserId: 123456, botApiEndpointId: "telegram" } },
      source: { conversationId: "42:topic:7" },
    });
    if (!prepared.ok) {
      throw new Error(prepared.reason);
    }
    mocks.create.mockImplementationOnce(async () => {
      request.cfg.channels.telegram.accounts.work.botToken = "654321:replacement";
      return { chatId: "42", topicId: 89 };
    });
    await expect(prepared.create("agent:main:fork:private")).rejects.toThrow(
      /topic 42:topic:89 was created, but its session binding was not confirmed/,
    );
    expect(mocks.bind).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "rechecks inherited creation policy for a fork (explicit=%s)",
    async (explicit) => {
      const request = params();
      const config = (allowed: boolean) => ({
        channels: {
          telegram: {
            actions: { createForumTopic: allowed },
            accounts: {
              work: {
                ...request.cfg.channels.telegram.accounts.work,
                actions: { sendMessage: true, ...(explicit ? { createForumTopic: true } : {}) },
              },
            },
          },
        },
      });
      const cfg = config(true);
      setRuntimeConfigSnapshot(cfg);
      try {
        const prepared = await prepareTelegramConversationFork({ ...request, cfg });
        if (!prepared.ok) {
          throw new Error(prepared.reason);
        }
        setRuntimeConfigSnapshot(config(false));
        const result = prepared.create("agent:main:fork:policy");
        if (explicit) {
          await result;
          expect(mocks.create).toHaveBeenCalledTimes(1);
          expect(mocks.bind).toHaveBeenCalledTimes(1);
        } else {
          await expect(result).rejects.toMatchObject({
            message: expect.stringMatching(/bot administrator.*actions\.createForumTopic/),
            retryable: false,
          });
          expect(mocks.create).not.toHaveBeenCalled();
          expect(mocks.bind).not.toHaveBeenCalled();
        }
      } finally {
        clearRuntimeConfigSnapshot();
      }
    },
  );

  it.each(["inherited", "account"] as const)(
    "settles an accepted fork after the %s creation switch closes",
    async (source) => {
      const request = params();
      const config = (allowed: boolean, sendMessage = true) => ({
        channels: {
          telegram: {
            actions: { createForumTopic: allowed },
            accounts: {
              work: {
                ...request.cfg.channels.telegram.accounts.work,
                actions: {
                  sendMessage,
                  ...(source === "account" ? { createForumTopic: allowed } : {}),
                },
              },
            },
          },
        },
      });
      const cfg = config(true);
      setRuntimeConfigSnapshot(cfg);
      try {
        const prepared = await prepareTelegramConversationFork({ ...request, cfg });
        if (!prepared.ok) {
          throw new Error(prepared.reason);
        }
        mocks.create.mockImplementationOnce(async (chatId, _name, options) => {
          options.assertPlatformSendAuthorized();
          setRuntimeConfigSnapshot(config(false));
          return { chatId, topicId: 89 };
        });
        const result = await prepared.create("agent:main:fork:accepted");
        expect(result.binding.conversation.conversationId).toBe("-1012345678901:topic:89");
        expect(mocks.bind).toHaveBeenCalledOnce();
        mocks.bind.mock.calls[0]![0].assertCurrent();
        prepared.assertCurrent!();
        await expect(prepared.create("second")).rejects.toThrow(/already exists/);
        expect(mocks.create).toHaveBeenCalledOnce();
        setRuntimeConfigSnapshot(config(false, false));
        expect(() => prepared.assertCurrent!()).toThrow(/account or policy changed/);
      } finally {
        clearRuntimeConfigSnapshot();
      }
    },
  );

  it("honors the topic creation switch and never binds a different chat", async () => {
    const request = params();
    const disabled = await prepareTelegramConversationFork({
      ...request,
      cfg: {
        channels: {
          telegram: {
            accounts: {
              work: {
                ...request.cfg.channels.telegram.accounts.work,
                actions: { createForumTopic: false },
              },
            },
          },
        },
      },
    });
    expect(disabled).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/bot administrator.*actions\.createForumTopic/),
    });
    const prepared = await prepareTelegramConversationFork(request);
    if (!prepared.ok) {
      throw new Error(prepared.reason);
    }
    mocks.create.mockResolvedValue({ chatId: "-100999", topicId: 89 });
    await expect(prepared.create("agent:main:fork:unexpected")).rejects.toThrow(/different chat/);
    expect(mocks.bind).not.toHaveBeenCalled();
  });

  it("rejects mismatched or missing topics, channel inboxes and overlong titles before creation", async () => {
    for (const source of [
      { conversationId: "42:topic:7" },
      { conversationId: "-1012345678901:direct-topic:7" },
      { conversationId: "-1012345678901" },
    ]) {
      expect((await prepareTelegramConversationFork({ ...params(), source })).ok).toBe(false);
    }
    expect(
      (await prepareTelegramConversationFork({ ...params(), title: "x".repeat(129) })).ok,
    ).toBe(false);
    mocks.capabilities.mockReturnValue({ bindSupported: false, placements: [] });
    expect(await prepareTelegramConversationFork(params())).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/bot administrator.*threadBindings\.enabled/),
    });
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.bind).not.toHaveBeenCalled();
  });

  it("does not create after authority closes and retains a known topic after binding failure", async () => {
    const request = params();
    const prepared = await prepareTelegramConversationFork(request);
    if (!prepared.ok) {
      throw new Error(prepared.reason);
    }
    request.assertCurrent.mockImplementation(() => {
      throw new Error("retired");
    });
    await expect(prepared.create("child")).rejects.toThrow("retired");
    expect(mocks.create).not.toHaveBeenCalled();
    request.assertCurrent.mockReset();
    mocks.bind.mockRejectedValue(new Error("disk write failed"));
    await expect(prepared.create("child")).rejects.toThrow(
      "https://t.me/c/12345678901/89 was created, but its session binding was not confirmed",
    );
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });
});
