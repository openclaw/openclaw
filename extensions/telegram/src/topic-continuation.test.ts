import type { ChannelMessageActionContext } from "openclaw/plugin-sdk/channel-contract";
import { getSessionBindingService } from "openclaw/plugin-sdk/conversation-runtime";
import {
  createTestRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { telegramPlugin } from "./channel.js";
import { resolveTelegramConversationRoute } from "./conversation-route.js";
import { useTelegramHttpFixture } from "./send.telegram-http.test-support.js";
import { useTelegramThreadBindingsFixture } from "./thread-bindings.test-support.js";

describe("Telegram topic session continuation", () => {
  const http = useTelegramHttpFixture();
  const bindings = useTelegramThreadBindingsFixture();
  const sourceSessionKey = "agent:main:main:thread:1001:42";
  const conversation = {
    channel: "telegram",
    accountId: "default",
    conversationId: "-1001:topic:88",
    parentConversationId: "-1001",
  };
  const cfg = () => ({
    ...http.cfg,
    channels: {
      telegram: { ...http.cfg.channels.telegram, actions: { createForumTopic: true } },
    },
  });
  const invoke = (
    params: Record<string, unknown>,
    context: Partial<ChannelMessageActionContext> = {},
  ) =>
    telegramPlugin.actions!.handleAction!({
      channel: "telegram",
      action: "topic-create",
      params: { to: "-1001", name: "Shared work", ...params },
      cfg: cfg(),
      sessionKey: sourceSessionKey,
      senderIsOwner: true,
      requesterSenderId: "1001",
      conversationReadOrigin: "direct-operator",
      ...context,
    });

  beforeAll(() => resetPluginRuntimeStateForTest());
  beforeEach(() => {
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: "telegram", source: "test", plugin: telegramPlugin }]),
    );
    http.responseFor = (method) =>
      method === "createForumTopic" ? { message_thread_id: 88, name: "Shared work" } : undefined;
  });
  afterAll(() => resetPluginRuntimeStateForTest());

  it("keeps the created topic, its next inbound turn, and outbound mirrors in the original session", async () => {
    await bindings.createManager({ accountId: "default", cfg: cfg() });
    const result = await invoke({ continueSession: true });
    expect(result.details).toMatchObject({
      ok: true,
      topicId: 88,
      continuation: { status: "bound", sessionKey: sourceSessionKey },
    });
    const binding = await getSessionBindingService().resolveByConversationAsync(conversation);
    expect(binding).toMatchObject({
      targetSessionKey: sourceSessionKey,
      targetKind: "session",
      metadata: { boundBy: "1001", idleTimeoutMs: 0, maxAgeMs: 0 },
    });
    const inbound = await resolveTelegramConversationRoute({
      cfg: cfg(),
      accountId: "default",
      chatId: "-1001",
      isGroup: true,
      threadSpec: { scope: "forum", id: 88 },
    });
    expect(inbound.route.sessionKey).toBe(sourceSessionKey);
    const touch = vi.spyOn(getSessionBindingService(), "touchAsync");
    try {
      const outbound = await telegramPlugin.messaging!.resolveOutboundSessionRoute!({
        cfg: cfg(),
        agentId: "main",
        target: "-1001:topic:88",
      });
      expect(outbound?.sessionKey).toBe(sourceSessionKey);
      const unrelated = await telegramPlugin.messaging!.resolveOutboundSessionRoute!({
        cfg: cfg(),
        agentId: "main",
        target: "-1001:topic:89",
      });
      expect(unrelated?.sessionKey).not.toBe(sourceSessionKey);
      expect(touch).not.toHaveBeenCalled();
    } finally {
      touch.mockRestore();
    }
    await bindings.createManager({ accountId: "other", cfg: cfg() });
    expect(
      await getSessionBindingService().resolveByConversationAsync({
        ...conversation,
        accountId: "other",
      }),
    ).toBeNull();
    expect(http.requests.filter((request) => request.method === "createForumTopic")).toHaveLength(
      1,
    );
  });

  it.each([
    { targetSessionKey: "agent:other:dashboard:work", targetKind: "session" as const },
    { targetSessionKey: "agent:main:subagent:work", targetKind: "subagent" as const },
  ])("preserves outbound isolation for $targetSessionKey", async (target) => {
    await bindings.createManager({ accountId: "default", cfg: cfg() });
    await getSessionBindingService().bind({ ...target, conversation, placement: "current" });
    const outbound = await telegramPlugin.messaging!.resolveOutboundSessionRoute!({
      cfg: cfg(),
      agentId: "main",
      target: "-1001:topic:88",
    });
    expect(outbound?.sessionKey).not.toBe(target.targetSessionKey);
    expect(outbound?.sessionKeySource).not.toBe("conversation-binding");
  });

  it.each([undefined, false])(
    "does not share existing context when continueSession is %s",
    async (continueSession) => {
      await bindings.createManager({ accountId: "default", cfg: cfg() });
      expect((await invoke({ continueSession })).details).toMatchObject({ ok: true, topicId: 88 });
      expect(await getSessionBindingService().resolveByConversationAsync(conversation)).toBeNull();
    },
  );

  it.each([{ senderIsOwner: false }, { sessionKey: undefined }])(
    "rejects an unauthorized continuation before creating the topic: %j",
    async (context) => {
      await bindings.createManager({ accountId: "default", cfg: cfg() });
      await expect(invoke({ continueSession: true }, context)).rejects.toThrow("owner");
      expect(http.requests).toHaveLength(0);
    },
  );

  it("rejects unavailable binding support before creating the topic", async () => {
    await expect(invoke({ continueSession: true })).rejects.toThrow("thread bindings");
    expect(http.requests).toHaveLength(0);
  });

  it("rejects isolated cron runs before creating the topic", async () => {
    await bindings.createManager({ accountId: "default", cfg: cfg() });
    await expect(
      invoke(
        { continueSession: true },
        {
          sessionKey: "agent:main:cron:job-id:run:run-id",
        },
      ),
    ).rejects.toThrow("isolated cron");
    expect(http.requests).toHaveLength(0);
  });

  it("reports an existing topic instead of retrying creation when continuation is revoked", async () => {
    await bindings.createManager({ accountId: "default", cfg: cfg() });
    let current = true;
    http.responseFor = (method) => {
      if (method === "createForumTopic") {
        current = false;
        return { message_thread_id: 88, name: "Shared work" };
      }
      return undefined;
    };
    const result = await invoke(
      { continueSession: true },
      {
        assertDirectAdapterHandoff: () => {
          if (!current) {
            throw new Error("Owner revoked");
          }
        },
      },
    );
    expect(result.details).toMatchObject({
      ok: false,
      topicCreated: true,
      topicId: 88,
      continuation: { status: "failed" },
    });
    expect(await getSessionBindingService().resolveByConversationAsync(conversation)).toBeNull();
    expect(http.requests.filter((request) => request.method === "createForumTopic")).toHaveLength(
      1,
    );
  });
});
