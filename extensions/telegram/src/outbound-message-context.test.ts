import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resetPluginStateStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hasProviderObservedTelegramThreadBinding } from "./message-cache-codec.js";
import { resolveTelegramMessageCacheScope } from "./message-cache-persistence.js";
import { createTelegramMessageCache } from "./message-cache.js";
import { recordOutboundMessageForPromptContext } from "./outbound-message-context.js";
import { setTelegramPluginStateRuntimeForTests } from "./runtime-state.test-support.js";
import {
  clearTelegramRuntimeForTest as clearTelegramRuntime,
  resetTelegramMessageCacheForTest as resetTelegramMessageCacheBucketsForTest,
} from "./runtime.test-support.js";
import {
  readTelegramTopicSnapshot,
  resolveTelegramTopicNameCacheScope,
} from "./topic-name-cache.js";

let cfg: OpenClawConfig;
let testState: OpenClawTestState;
const accountId = "default";
const bot = (first_name: string, username?: string, id = 999) => ({
  id,
  is_bot: true,
  first_name,
  ...(username ? { username } : {}),
});
const privateChat = { id: 42, type: "private" };
const self = (sender: string, senderId = "999", extra = {}) => ({
  sender: `${sender} (you)`,
  senderId,
  ...extra,
});
type RecordParams = Omit<Parameters<typeof recordOutboundMessageForPromptContext>[0], "cfg">;
async function recordAndRead(
  message: RecordParams["message"],
  options: Partial<Omit<RecordParams, "message" | "account">> & { name?: string } = {},
) {
  const { name = "Configured Agent", ...overrides } = options;
  const input = { account: { accountId, name }, chatId: 42, messageId: 700, message, ...overrides };
  await recordOutboundMessageForPromptContext({ cfg, ...input });
  return createPromptContextCache().get({
    accountId,
    chatId: input.chatId,
    messageId: String(input.messageId),
  });
}

function createPromptContextCache() {
  return createTelegramMessageCache({
    scope: resolveTelegramMessageCacheScope(resolveStorePath(cfg.session?.store)),
  });
}

describe("recordOutboundMessageForPromptContext", () => {
  beforeEach(async () => {
    testState = await createOpenClawTestState({
      label: "telegram-outbound-history",
      layout: "state-only",
    });
    cfg = { session: { store: testState.statePath("sessions", "sessions.json") } };
    resetPluginStateStoreForTests();
    resetTelegramMessageCacheBucketsForTest();
    setTelegramPluginStateRuntimeForTests();
  });

  afterEach(async () => {
    clearTelegramRuntime();
    resetTelegramMessageCacheBucketsForTest();
    resetPluginStateStoreForTests();
    await testState.cleanup();
  });

  it.each([
    ["caller-only forum", "forum", {}, 77, false],
    ["provider forum", "forum", { message_thread_id: 77 }, 77, true],
    ["private General topic", "dm", { chat: privateChat }, 1, false],
    [
      "channel Direct Messages precedence",
      "direct-messages",
      {
        message_thread_id: 999,
        direct_messages_topic: { topic_id: 77 },
      },
      77,
      true,
    ],
  ] as const)(
    "records only provider-observed threads: %s",
    async (_label, scope, message, id, bound) => {
      const cached = await recordAndRead(message, {
        chatId: scope === "dm" ? 42 : -1001,
        messageThreadId: "message_thread_id" in message ? message.message_thread_id : id,
        successfulSendThread: { scope, id },
      });
      expect(hasProviderObservedTelegramThreadBinding(cached, id)).toBe(bound);
      if (scope === "direct-messages") {
        expect([cached?.threadId, cached?.threadBinding?.threadSpec]).toEqual([
          "77",
          { scope: "direct-messages", id: 77 },
        ]);
      }
    },
  );

  it.each(["matched", "different chat", "different topic"])(
    "records a confirmed inbox send only for a matching address (%s)",
    async (scenario) => {
      const recording = recordAndRead(
        {
          chat: { type: "supergroup", id: scenario === "different chat" ? -1002 : -1001 },
          direct_messages_topic: { topic_id: scenario === "different topic" ? 78 : 77 },
          message_thread_id: 999,
        },
        { chatId: -1001, successfulSendThread: { scope: "direct-messages", id: 77 } },
      );
      if (scenario === "different chat") {
        await expect(recording).rejects.toThrow("in the owning chat");
      } else {
        await recording;
      }
      const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId });
      const snapshot = await readTelegramTopicSnapshot("-1001", scope, "direct-messages");
      expect([...snapshot.keys()]).toEqual(scenario === "matched" ? [77] : []);
      expect((await readTelegramTopicSnapshot("-1001", scope)).size).toBe(0);
    },
  );

  it.each(["invoices", "main"])(
    "records confirmed topics in the selected store for %s",
    async (owner) => {
      cfg.session = { store: testState.statePath("{agentId}", "sessions.json") };
      cfg.agents = { ownership: "explicit", entries: { main: {}, invoices: {} } };
      if (owner === "main") {
        cfg.bindings = [{ agentId: owner, match: { channel: "telegram", accountId } }];
      }
      await recordOutboundMessageForPromptContext({
        cfg,
        account: { accountId, name: "Billing" },
        ownerAgentId: "invoices",
        chatId: -1001,
        messageId: 700,
        message: { chat: { id: -1001, type: "supergroup" }, message_thread_id: 7, text: "Sent" },
        successfulSendThread: { scope: "forum", id: 7 },
      });
      for (const ownerAgentId of ["invoices", "main"]) {
        const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId, ownerAgentId });
        const snapshot = await readTelegramTopicSnapshot("-1001", scope);
        expect(Boolean(snapshot.get(7)?.observedAt)).toBe(ownerAgentId === owner);
      }
    },
  );

  it.each([false, true])(
    "checks topic evidence on a contextual private reply (%s)",
    async (isTopic) => {
      const cached = await recordAndRead(
        {
          chat: privateChat,
          message_thread_id: 77,
          text: "reply",
          ...(isTopic ? { is_topic_message: true } : {}),
        },
        { contextThread: { scope: "dm", id: 77 } },
      );
      expect(cached?.threadId).toBe("77");
      const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId });
      const snapshot = await readTelegramTopicSnapshot("42", scope);
      expect(Boolean(snapshot.get(77)?.observedAt)).toBe(isTopic);
    },
  );

  it.each([77, 78, undefined])(
    "requires the matching provider topic for an inbound topic reply with receipt %s",
    async (receipt) => {
      const cached = await recordAndRead(
        { chat: privateChat, message_thread_id: receipt, text: "reply" },
        { messageThreadId: 77, contextThread: { scope: "dm", id: 77 }, inboundDmTopicId: 77 },
      );
      expect(Boolean(cached?.threadBinding?.confirmedDmTopic)).toBe(receipt === 77);
      const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId });
      expect([...(await readTelegramTopicSnapshot("42", scope)).keys()]).toEqual(
        receipt === 77 ? [77] : [],
      );
    },
  );

  it("keeps an unthreaded group reply chain out of the thread scope", async () => {
    const cached = await recordAndRead(
      {
        message_id: 700,
        message_thread_id: 99,
        chat: { id: -1001, type: "supergroup", title: "General" },
        text: "Bot replied in a chain",
      },
      { chatId: -1001 },
    );
    expect(cached?.threadId).toBeUndefined();
    expect(cached?.threadBinding?.threadSpec).toEqual({ scope: "none" });

    const history = await createPromptContextCache().readHistoryWindow({
      accountId,
      chatId: -1001,
      before: "701",
      limit: 10,
    });
    expect(history.map((node) => node.messageId)).toContain("700");
  });

  it.each([
    [
      "  Configured Agent  ",
      {
        from: { ...bot("Provisioning", "openclaw_bot"), last_name: "Placeholder" },
      },
      self("Configured Agent", "999", {
        senderUsername: "openclaw_bot",
        sourceMessage: { from: bot("Configured Agent (you)", "openclaw_bot") },
      }),
    ],
    [
      "",
      { from: bot("Atlas", "atlas_bot") },
      self("Atlas", "999", { senderUsername: "atlas_bot" }),
    ],
    [
      "Configured Agent",
      {
        from: {
          id: 777,
          is_bot: false,
          first_name: "Business Account",
          username: "business_account",
        },
        sender_business_bot: bot("Telegram Bot Name", "openclaw_bot"),
      },
      self("Configured Agent", "777", {
        senderUsername: "business_account",
        sourceMessage: { sender_business_bot: { id: 999, is_bot: true, username: "openclaw_bot" } },
      }),
    ],
    [
      "StreamBot",
      {},
      self("StreamBot", "0", {
        sourceMessage: { from: bot("StreamBot (you)", undefined, 0) },
      }),
    ],
  ] as const)(
    "preserves configured, provider, Business and synthetic identity: %s",
    async (accountName, message, expected) => {
      const cached = await recordAndRead(
        { ...message, chat: privateChat },
        { name: accountName, text: "Bot just replied" },
      );
      expect(cached).toMatchObject(expected);
      expect(cached?.sourceMessage.from).not.toHaveProperty("last_name");
    },
  );

  it("ignores Telegram's fake sender identity across channel post echoes", async () => {
    const senderChat = { id: -1001, type: "channel" as const, title: "Announcements" };
    const echo = {
      message_id: 1498,
      from: { id: 777_000, is_bot: false, first_name: "Telegram" },
      sender_chat: senderChat,
      text: "Channel announcement",
    };
    const initial = await recordAndRead(
      { ...echo, text: undefined },
      {
        name: "",
        chatId: -1001,
        messageId: 1498,
        text: "Channel announcement",
      },
    );
    expect(initial).toMatchObject(self("OpenClaw", "0"));

    const cache = createPromptContextCache();
    await cache.record({
      accountId: "default",
      chatId: -1001,
      msg: {
        ...echo,
        date: 1_736_380_900,
        chat: { id: -1001, type: "supergroup", title: "Announcements" },
      },
    });

    const merged = await cache.get({ accountId: "default", chatId: -1001, messageId: "1498" });
    expect(merged).toMatchObject(
      self("OpenClaw", "0", {
        sourceMessage: {
          from: bot("OpenClaw (you)", undefined, 0),
          sender_chat: senderChat,
        },
      }),
    );
  });
});
