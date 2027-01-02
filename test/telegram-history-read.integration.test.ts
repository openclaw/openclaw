import { expectDefined } from "@openclaw/normalization-core/expect";
import type { ChannelMessageActionContext } from "openclaw/plugin-sdk/channel-contract";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { saveMediaBuffer } from "openclaw/plugin-sdk/media-store";
import { resetPluginStateStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import {
  createPluginRecord,
  createPluginRegistry,
  createPluginRuntimeMock,
  resetPluginRuntimeStateForTest,
  type PluginRecord,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import {
  resolveAmbientTranscriptWatermarkKey,
  resolveStorePath,
  upsertSessionEntry,
} from "openclaw/plugin-sdk/session-store-runtime";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { Value } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { telegramPlugin, type TelegramBotMessage as Message } from "../extensions/telegram/api.js";
import { setTelegramRuntime } from "../extensions/telegram/runtime-api.js";
import {
  clearTelegramRuntimeForTest,
  createTelegramMessageCache,
  resetTelegramMessageCacheForTest,
  resolveTelegramMessageCacheScope,
} from "../extensions/telegram/test-api.js";
import { createMessageTool } from "../src/agents/tools/message-tool-execution.js";
import { dispatchChannelMessageAction } from "../src/channels/plugins/message-action-dispatch.js";
import { getPluginInstance } from "../src/plugins/plugin-instance-scope.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

const CHAT = -1001;
const TOPIC = 77;
const SESSION = "agent:main:telegram:group:-1001:topic:77";

let testState: OpenClawTestState;
let cfg: OpenClawConfig;
let afterStoreRead: (() => void) | undefined;
let sessionCurrent: boolean;
let pluginRecord: PluginRecord;

function context(
  overrides: Partial<ChannelMessageActionContext> = {},
): ChannelMessageActionContext {
  return {
    channel: "telegram",
    action: "read",
    cfg,
    params: {},
    accountId: "default",
    requesterAccountId: "default",
    requesterSenderId: "1",
    sessionKey: SESSION,
    conversationReadOrigin: "delegated",
    toolContext: {
      currentChannelProvider: "telegram",
      currentChatType: "group",
      currentChannelId: String(CHAT),
      currentThreadTs: String(TOPIC),
      currentMessageId: "150",
    },
    assertDirectAdapterHandoff: () => {
      if (!sessionCurrent) {
        throw new Error("Session authority was revoked");
      }
    },
    ...overrides,
  };
}

function cache() {
  return createTelegramMessageCache({
    scope: resolveTelegramMessageCacheScope(
      resolveStorePath(cfg.session?.store, { agentId: "main" }),
    ),
  });
}

async function record(
  id: number,
  options: {
    threadId?: number;
    senderId?: number;
    eligible?: boolean;
    body?: string;
    accountId?: string;
    extra?: Partial<Message>;
  } = {},
) {
  const threadId = options.threadId ?? TOPIC;
  return await cache().record({
    accountId: options.accountId ?? "default",
    chatId: CHAT,
    historyEligible: options.eligible ?? true,
    providerObservedThread: threadId > 0 ? { scope: "forum", id: threadId } : { scope: "none" },
    msg: {
      message_id: id,
      date: 1_700_000_000 + id,
      chat: { id: CHAT, type: "supergroup", title: "Synthetic history", is_forum: true },
      from: {
        id: options.senderId ?? 1,
        is_bot: options.senderId === 999,
        first_name: "Participant",
      },
      text: options.body ?? `Discussion ${id}`,
      ...(threadId > 0 ? { message_thread_id: threadId, is_topic_message: true } : {}),
      ...options.extra,
    } as Message,
  });
}

async function read(
  params: Record<string, unknown> = {},
  overrides: Partial<ChannelMessageActionContext> = {},
) {
  return await dispatchChannelMessageAction({ ...context(overrides), params });
}

async function expectPage(params: Record<string, unknown>, ids: string[], hasMore: boolean) {
  expect((await read(params))?.details).toMatchObject({
    messages: ids.map((messageId) => ({ messageId })),
    hasMore,
  });
}

beforeEach(async () => {
  resetTelegramMessageCacheForTest();
  resetPluginStateStoreForTests();
  resetPluginRuntimeStateForTest();
  testState = await createOpenClawTestState({
    label: "telegram-history-read",
    layout: "state-only",
  });
  cfg = {
    session: { store: testState.statePath("agents", "main", "sessions", "sessions.json") },
    channels: {
      telegram: {
        botToken: "999:synthetic-test-token",
        groupPolicy: "allowlist",
        groupAllowFrom: ["1"],
        groups: { [CHAT]: { requireMention: true } },
      },
    },
  };
  setRuntimeConfigSnapshot(cfg, cfg);
  sessionCurrent = true;
  afterStoreRead = undefined;
  const owner = createPluginRegistry({
    runtime: createPluginRuntimeMock(),
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    activateGlobalSideEffects: false,
  });
  pluginRecord = createPluginRecord({ id: "telegram", origin: "bundled" });
  owner.registry.plugins.push(pluginRecord);
  const api = owner.createApi(pluginRecord, { config: cfg, registrationMode: "full" });
  const instance = expectDefined(
    getPluginInstance(pluginRecord),
    "Missing Telegram plugin instance",
  );
  const state = api.runtime.state;
  const openKeyedStore: typeof state.openKeyedStore = <T>(
    options: Parameters<typeof state.openKeyedStore>[0],
  ) => {
    const store = state.openKeyedStore<T>(options);
    const readRange = expectDefined(store.entriesInKeyRange, "Missing indexed history reads");
    return {
      ...store,
      entriesInKeyRange: async (range: Parameters<typeof readRange>[0]) => {
        const entries = await readRange(range);
        const hook = afterStoreRead;
        afterStoreRead = undefined;
        hook?.();
        return entries;
      },
    };
  };
  const runtime = createPluginRuntimeMock({ state: { ...state, openKeyedStore } });
  setTelegramRuntime(runtime);
  instance.run(() => {
    setTelegramRuntime(runtime);
    api.registerChannel({ plugin: { ...telegramPlugin, status: undefined } });
  });
  setActivePluginRegistry(owner.registry);
});

afterEach(async () => {
  afterStoreRead = undefined;
  resetTelegramMessageCacheForTest();
  clearTelegramRuntimeForTest();
  resetPluginRuntimeStateForTest();
  resetPluginStateStoreForTests();
  clearRuntimeConfigSnapshot();
  await testState.cleanup();
});

describe("Telegram retained history through shared message dispatch", () => {
  it("discovers the shared read schema and pages native IDs with safe attributed results", async () => {
    const tool = createMessageTool({
      config: cfg,
      agentAccountId: "default",
      currentChannelProvider: "telegram",
    });
    for (const params of [{ before: "100", limit: 3 }, { messageId: "9" }]) {
      expect(Value.Check(tool.parameters, { action: "read", channel: "telegram", ...params })).toBe(
        true,
      );
    }
    for (const id of [9, 10, 99, 100, 150, 151]) {
      await record(id);
    }
    await record(98, { senderId: 2, body: "Not permitted by the current sender allowlist" });
    await record(8, { eligible: false, body: "Unauthenticated legacy context" });
    await record(97, { threadId: 78, body: "Sibling topic" });
    await record(96, { accountId: "other", body: "Sibling account" });

    expect((await read({ limit: 3 }))?.details).toMatchObject({
      messages: [{ messageId: "10" }, { messageId: "99" }, { messageId: "100" }],
      hasMore: true,
      oldestMessageId: "10",
    });
    expect((await read({ before: "10", limit: 3 }))?.details).toMatchObject({
      messages: [
        { messageId: "9", senderId: "1", timestamp: 1_700_000_009_000, body: "Discussion 9" },
      ],
      hasMore: false,
    });
    await expectPage({ after: "99", limit: 3 }, ["100", "150", "151"], false);
    await expectPage({ before: "101", after: "8", limit: 2 }, ["99", "100"], true);
    await expectPage({ before: "99", after: "8", limit: 2 }, ["9", "10"], false);
    await record(9, {
      body: "An attached chart",
      extra: {
        photo: [{ file_id: "chart-id", file_unique_id: "chart-unique", width: 10, height: 10 }],
      },
    });
    await cache().recordResolvedMedia({
      accountId: "default",
      chatId: CHAT,
      messageId: "9",
      media: {
        id: "cached-chart",
        fileUniqueId: "chart-unique",
        size: 20,
        savedAt: 1_700_000_100_000,
        kind: "image",
        path: "/private/__private_chart.png",
        fileName: "__private_chart.png",
      },
    });
    const exact = await read({ messageId: "9" });
    expect(exact?.details).toMatchObject({
      messages: [{ messageId: "9", body: "An attached chart", mediaRef: "telegram:file/chart-id" }],
      hasMore: false,
    });
    expect(JSON.stringify(exact)).not.toContain("__private_chart");
    expect(exact?.details).not.toHaveProperty("messages.0.sourceMessage");
    expect(exact?.details).not.toHaveProperty("messages.0.resolvedMedia");
  });

  it("keeps topicless reads strict and cannot borrow scope from model arguments", async () => {
    await record(101, { threadId: 0, body: "Group root" });
    await record(102, { body: "Private to this topic" });
    const directTopic = await record(103, { body: "Channel direct-message topic" });
    await cache().record({
      accountId: "default",
      chatId: CHAT,
      msg: directTopic.sourceMessage,
      historyEligible: true,
      providerObservedThread: { scope: "direct-messages", id: TOPIC },
    });
    expect((await read({ messageId: "103" }))?.details).toMatchObject({ messages: [] });
    const root = { ...context().toolContext, currentThreadTs: undefined };
    expect((await read({}, { toolContext: root }))?.details).toMatchObject({
      messages: [{ messageId: "101" }],
    });
    expect((await read({ messageId: "102" }, { toolContext: root }))?.details).toMatchObject({
      messages: [],
    });
    await expect(read({ threadId: TOPIC }, { toolContext: root })).rejects.toThrow(/exact topic/);
    for (const overrides of [
      { accountId: "other" },
      { requesterAccountId: undefined },
      { requesterSenderId: undefined },
      { sessionKey: undefined },
      { toolContext: { ...context().toolContext, currentChannelProvider: "discord" } },
      { toolContext: { ...context().toolContext, currentThreadTs: "78" } },
    ]) {
      const params = {
        messageId: "102",
        to: `${CHAT}:topic:${TOPIC}`,
        sessionKey: SESSION,
        requesterAccountId: "default",
        requesterSenderId: "1",
        toolContext: context().toolContext,
        conversationReadOrigin: "direct-operator",
      };
      await expect(read(params, overrides)).rejects.toThrow();
    }
    await expect(read({ to: "-1002" })).rejects.toThrow(/exact topic/);
    await expect(read({ to: `${CHAT}:direct-topic:${TOPIC}` })).rejects.toThrow(/exact topic/);
    await expect(read({}, { requesterSenderId: "2" })).rejects.toThrow(/current group policy/);
  });

  it.each(["policy", "session", "plugin"] as const)(
    "rechecks %s authority after retained storage awaits",
    async (owner) => {
      await record(10);
      afterStoreRead = () => {
        if (owner === "policy") {
          const denied = structuredClone(cfg);
          denied.channels!.telegram!.groups![CHAT] = { enabled: false };
          setRuntimeConfigSnapshot(denied, denied);
        } else if (owner === "session") {
          sessionCurrent = false;
        } else {
          pluginRecord.enabled = false;
        }
      };
      await expect(read({ conversationReadOrigin: "direct-operator" })).rejects.toThrow(
        /policy changed|authenticated current|authority|revoked|reloaded/i,
      );
    },
  );

  it("reads older discussion after a session reset watermark and durable cache reopen", async () => {
    await record(9, { body: "The launch codeword is cobalt" });
    await record(100, {
      body: "/status",
      extra: { entities: [{ type: "bot_command", offset: 0, length: 7 }] },
    });
    cfg.commands = { allowFrom: { telegram: ["999"] } };
    const key = resolveAmbientTranscriptWatermarkKey({
      channel: "telegram",
      accountId: "default",
      conversationId: String(CHAT),
      threadId: TOPIC,
    });
    await upsertSessionEntry({
      storePath: resolveStorePath(cfg.session?.store, { agentId: "main" }),
      agentId: "main",
      sessionKey: SESSION,
      entry: {
        sessionId: "after-reset",
        updatedAt: 1_800_000_000_000,
        ambientTranscriptWatermarks: {
          [key]: {
            sessionId: "after-reset",
            messageId: "140",
            timestampMs: 1_800_000_000_000,
            updatedAt: 1_800_000_000_000,
          },
        },
      },
    });
    resetTelegramMessageCacheForTest();
    resetPluginStateStoreForTests();
    expect((await read({ before: "140" }))?.details).toMatchObject({
      messages: [{ messageId: "9", body: "The launch codeword is cobalt" }],
      hasMore: false,
    });
    expect((await read({ messageId: "9" }))?.details).toMatchObject({
      messages: [{ messageId: "9", body: "The launch codeword is cobalt" }],
    });
  });
});

describe("Telegram history file download", () => {
  const photo = (fileId: string, fileSize?: number) => ({
    photo: [
      {
        file_id: fileId,
        file_unique_id: `${fileId}-unique`,
        width: 1,
        height: 1,
        ...(fileSize !== undefined ? { file_size: fileSize } : {}),
      },
    ],
  });

  async function download(
    params: Record<string, unknown>,
    overrides: Partial<ChannelMessageActionContext> = {},
  ) {
    return await dispatchChannelMessageAction({
      ...context({ action: "download-file", ...overrides }),
      params,
    });
  }

  it("is offered on the message tool and serves retained history media as an image", async () => {
    const tool = createMessageTool({
      config: cfg,
      agentAccountId: "default",
      currentChannelProvider: "telegram",
    });
    expect(
      Value.Check(tool.parameters, {
        action: "download-file",
        channel: "telegram",
        fileId: "telegram:file/photo-id",
        messageId: "17",
      }),
    ).toBe(true);
    expect(
      telegramPlugin.agentPrompt?.messageToolHints?.({ cfg, accountId: "default" }),
    ).toContainEqual(
      expect.stringContaining("as fileId and its messageId to action=download-file"),
    );
    await record(17, { body: "", extra: photo("photo-id") });
    const saved = await saveMediaBuffer(PNG, "image/png", "inbound");
    await cache().recordResolvedMedia({
      accountId: "default",
      chatId: CHAT,
      messageId: "17",
      media: {
        id: saved.id,
        fileUniqueId: "photo-id-unique",
        size: saved.size,
        savedAt: Date.now(),
        kind: "image",
        contentType: "image/png",
      },
    });

    const result = await download({ fileId: "telegram:file/photo-id", messageId: "17" });

    expect(telegramPlugin.actions?.resolveExecutionMode?.({ action: "download-file" })).toBe(
      "local",
    );
    expect(result?.content).toContainEqual(expect.objectContaining({ type: "image" }));
    expect(result?.content).toContainEqual({ type: "text", text: `Saved to ${saved.path}` });
    expect(result?.details).toMatchObject({
      ok: true,
      messageId: "17",
      mediaRef: "telegram:file/photo-id",
      path: saved.path,
      media: { outbound: false },
    });
  });

  it("reaches an attachment behind 500 newer messages by the messageId read returns", async () => {
    await record(1, { body: "", extra: photo("old-photo") });
    const saved = await saveMediaBuffer(PNG, "image/png", "inbound");
    await cache().recordResolvedMedia({
      accountId: "default",
      chatId: CHAT,
      messageId: "1",
      media: {
        id: saved.id,
        fileUniqueId: "old-photo-unique",
        size: saved.size,
        savedAt: Date.now(),
        kind: "image",
        contentType: "image/png",
      },
    });
    for (let id = 2; id <= 502; id++) {
      await record(id);
    }
    const page = (await read({ before: "2", limit: 1 }))?.details as {
      messages: Array<{ messageId: string; mediaRef?: string }>;
    };
    const message = expectDefined(page.messages[0], "Missing older history message");
    expect(message).toMatchObject({ messageId: "1", mediaRef: "telegram:file/old-photo" });

    await expect(download({ fileId: message.mediaRef })).rejects.toThrow(
      /requires fileId and messageId/,
    );
    const result = await download({ fileId: message.mediaRef, messageId: message.messageId });

    expect(result?.content).toContainEqual(expect.objectContaining({ type: "image" }));
    expect(result?.details).toMatchObject({ ok: true, messageId: "1", path: saved.path });
  });

  it("does not reuse retained media above the effective inbound limit", async () => {
    cfg.agents = { defaults: { mediaMaxMb: 1 } };
    const size = 2 * 1024 * 1024;
    await record(18, { body: "", extra: photo("large-photo", size) });
    const saved = await saveMediaBuffer(PNG, "image/png", "inbound");
    await cache().recordResolvedMedia({
      accountId: "default",
      chatId: CHAT,
      messageId: "18",
      media: {
        id: saved.id,
        fileUniqueId: "large-photo-unique",
        size,
        savedAt: Date.now(),
        kind: "image",
        contentType: "image/png",
      },
    });

    const result = await download({ fileId: "telegram:file/large-photo", messageId: "18" });

    expect(result?.content).not.toContainEqual(expect.objectContaining({ type: "image" }));
    expect(result?.details).toEqual({
      ok: false,
      error:
        "Telegram attachment is larger than the 1MB limit; send a smaller file or share it another way, or an operator can raise agents.defaults.mediaMaxMb.",
    });
  });

  it("refuses file ids outside the readable current group topic", async () => {
    await record(20, { body: "", threadId: 78, extra: photo("sibling-topic") });
    await record(21, { body: "", accountId: "other", extra: photo("sibling-account") });
    await record(22, { body: "", senderId: 2, extra: photo("blocked-sender") });
    await record(23, { body: "", eligible: false, extra: photo("unauthenticated") });
    await record(24, { body: "", extra: photo("readable") });

    for (const [fileId, messageId] of [
      ["sibling-topic", "20"],
      ["sibling-account", "21"],
      ["blocked-sender", "22"],
      ["unauthenticated", "23"],
      ["never-seen", "24"],
      ["readable", "23"],
      ["readable", "25"],
    ]) {
      expect((await download({ fileId, messageId }))?.details).toMatchObject({ ok: false });
    }
    for (const overrides of [
      { requesterSenderId: undefined },
      { sessionKey: undefined },
      { accountId: "other" },
      { toolContext: { ...context().toolContext, currentChannelProvider: "discord" } },
    ]) {
      await expect(
        download(
          {
            fileId: "readable",
            messageId: "24",
            requesterSenderId: "1",
            sessionKey: SESSION,
          },
          overrides,
        ),
      ).rejects.toThrow();
    }
    const siblingTopicSession = { ...context().toolContext, currentThreadTs: "78" };
    expect(
      (
        await download(
          { fileId: "readable", messageId: "24" },
          { toolContext: siblingTopicSession },
        )
      )?.details,
    ).toMatchObject({ ok: false });
    await expect(download({ fileId: "readable", messageId: "24", to: "-1002" })).rejects.toThrow(
      /exact topic/,
    );
    await expect(download({ fileId: "../readable", messageId: "24" })).rejects.toThrow(
      /not a Telegram file/,
    );
  });
});
