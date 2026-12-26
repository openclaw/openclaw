import path from "node:path";
import type { BotCommand, Chat } from "grammy/types";
import type { OpenClawConfig, TelegramAccountConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  getSessionBindingService,
  registerSessionBindingAdapter,
  unregisterSessionBindingAdapter,
  type SessionBindingAdapter,
} from "openclaw/plugin-sdk/conversation-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type {
  OpenAsyncKeyedStoreOptions,
  OpenKeyedStoreOptions,
} from "openclaw/plugin-sdk/plugin-state-runtime";
import {
  addChannelAllowFromStoreEntry,
  createPluginStateKeyedStoreForTests,
} from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { prepareSkillCommandsForAgents } from "openclaw/plugin-sdk/skill-commands-runtime";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { writeSkill } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  apiCalls,
  apiResponses,
  chat as dmChat,
  commandMessage,
  createBot,
  from,
  harness,
  publishTelegramTestConfig,
  settleMenuSyncs,
} from "./bot.create-telegram-bot.native-pipeline.test-support.js";
import { beginTelegramPollRegistration } from "./poll-answer-context.js";
import { recordTelegramPollRegistryEntry } from "./poll-registry.js";
import { getTelegramRuntime, setTelegramRuntime } from "./runtime.js";
import {
  resolveStoredBindingKey,
  TELEGRAM_THREAD_BINDINGS_MAX_ENTRIES,
  TELEGRAM_THREAD_BINDINGS_NAMESPACE,
  type TelegramThreadBindingRecord,
} from "./thread-bindings-store.js";

const groupChat = { id: -42001, type: "supergroup", title: "Project", is_forum: true } as const;
const commandCollisionDirs = useAutoCleanupTempDirTracker(afterEach);

function createGroupBot(telegram: TelegramAccountConfig = {}, config: OpenClawConfig = {}) {
  return createBot(true, true, {
    commands: { native: true },
    ...config,
    channels: {
      telegram: {
        groupPolicy: "open",
        groupAllowFrom: [String(from.id)],
        groups: { "*": { requireMention: false } },
        streaming: { mode: "off" },
        ...telegram,
      },
    },
  });
}

function topicMessage(text: string, threadId = 42, chat: Chat.SupergroupChat = groupChat) {
  return { ...commandMessage(text), chat, message_thread_id: threadId, is_topic_message: true };
}

function menus() {
  return apiCalls.mock.calls
    .filter(([method]) => method === "setMyCommands")
    .map(([, payload]) => payload as { commands: BotCommand[]; language_code?: string });
}

describe("registered native command routing through the message pipeline", () => {
  it("pins a skill to the menu without replacing the built-in command it collides with", async () => {
    const workspace = commandCollisionDirs.make("telegram-command-collision-");
    await writeSkill({
      dir: path.join(workspace, "skills", "export-session"),
      name: "export-session",
      description: "Collision probe",
      frontmatterExtra: "user-invocable: true",
    });
    const cfg: OpenClawConfig = {
      commands: { native: true, nativeSkills: true },
      agents: { entries: { main: { workspace, skills: ["export-session"] } } },
      channels: {
        telegram: {
          commands: { native: true, nativeSkills: true },
          customCommands: [
            { command: "export_session_2", description: "My export skill" },
            { command: "export_session", description: "Must lose" },
          ],
          dmPolicy: "open",
          allowFrom: ["*"],
          streaming: { mode: "off" },
        },
      },
    };
    const bot = await createBot(true, true, cfg);
    await settleMenuSyncs();
    const commands = menus().find((menu) => !menu.language_code)?.commands ?? [];
    expect(commands[0]).toEqual({ command: "export_session_2", description: "My export skill" });
    expect(commands.map(({ command }) => command)).toEqual([
      "export_session_2",
      "new",
      "stop",
      "status",
      "model",
      "skill",
      "commands",
      "help",
    ]);
    await bot.handleUpdate({ update_id: 1001, message: commandMessage("/export_session") });
    expect(harness.replySpy).toHaveBeenCalledOnce();
    expect(harness.replySpy.mock.calls[0]?.[0]).toMatchObject({
      CommandSource: "native",
      CommandBody: "/export-session",
      RawBody: "/export_session",
    });
    harness.replySpy.mockClear();
    await bot.handleUpdate({ update_id: 1002, message: commandMessage("/export_session_2") });
    expect(harness.replySpy).toHaveBeenCalledOnce();
    expect(harness.replySpy.mock.calls[0]?.[0]).toMatchObject({
      CommandSource: "native",
      CommandBody: "/export_session_2",
    });
  });

  it("pages an old skill list with the topic's new agent", async () => {
    const topics = { "42": { agentId: "alpha" } };
    const cfg: OpenClawConfig = {
      commands: { native: true },
      agents: { entries: { alpha: {}, beta: {} } },
      bindings: [{ agentId: "alpha", match: { channel: "telegram", accountId: "default" } }],
      channels: {
        telegram: {
          groupPolicy: "open",
          groupAllowFrom: [String(from.id)],
          groups: { "-42001": { requireMention: false, topics } },
          streaming: { mode: "off" },
        },
      },
    };
    harness.prepareSkillCommandsForAgents.mockImplementation(async ({ agentIds }) =>
      Array.from({ length: 9 }, (_, index) => ({
        name: `${agentIds?.[0]}_${index + 1}`,
        skillName: `${agentIds?.[0]}-${index + 1}`,
        description: "Demo",
      })),
    );
    const bot = await createBot(true, true, cfg);
    const press = async (updateId: number, data: string) => {
      apiCalls.mockClear();
      await bot.handleUpdate({
        update_id: updateId,
        callback_query: {
          id: String(updateId),
          from,
          chat_instance: "topic",
          data,
          message: {
            message_id: 500,
            date: 1736380800,
            chat: groupChat,
            from: { id: bot.botInfo.id, is_bot: true, first_name: "OpenClaw" },
            text: "Skills",
            message_thread_id: 42,
            is_topic_message: true,
            reply_markup: { inline_keyboard: [[{ text: "Button", callback_data: data }]] },
          },
        },
      });
      return JSON.stringify(apiCalls.mock.calls.filter(([method]) => method === "editMessageText"));
    };
    expect(await press(1001, "skills_page_2:alpha")).toContain("tgcmd:/skill alpha_9");

    topics["42"].agentId = "beta";
    publishTelegramTestConfig(cfg);
    const page = await press(1002, "skills_page_2:alpha");
    expect(page).toContain("tgcmd:/skill beta_9");
    expect(page).not.toContain("alpha");

    harness.replySpy.mockClear();
    await press(1003, "tgcmd:/skill beta_9");
    expect(harness.replySpy).toHaveBeenCalledOnce();
    expect(harness.replySpy.mock.calls[0]?.[0]).toMatchObject({
      CommandBody: "/skill /beta_9",
      SessionKey: "agent:beta:telegram:group:-42001:topic:42",
    });
  });

  it("routes /reset to the topic agent and chat session", async () => {
    const bot = await createGroupBot(
      {
        streaming: undefined,
        groups: {
          "-42001": { requireMention: false, topics: { "42": { agentId: "topic-agent" } } },
        },
      },
      {
        agents: { entries: { main: {}, "topic-agent": {} } },
        bindings: [{ agentId: "main", match: { channel: "telegram", accountId: "default" } }],
      },
    );
    await bot.handleUpdate({ update_id: 1001, message: topicMessage("/reset") });
    expect(harness.replySpy.mock.calls[0]?.[0]).toMatchObject({
      CommandSource: "native",
      SessionKey: "agent:topic-agent:telegram:group:-42001:topic:42",
      From: "telegram:group:-42001:topic:42",
      ChatType: "group",
      ConversationRoutePeerId: "-42001:topic:42",
      MessageThreadId: 42,
      OriginatingTo: "telegram:-42001:topic:42",
      ThreadParentId: "-42001",
    });
  });

  it("routes native commands through a bound top-level group session with a synchronous external adapter", async () => {
    const conversationId = "-42002";
    const bot = await createGroupBot(
      {},
      {
        agents: { entries: { main: {}, "bound-agent": {} } },
        bindings: [{ agentId: "main", match: { channel: "telegram", accountId: "default" } }],
      },
    );
    const bindingId = `binding:${conversationId}`;
    const sessionKey = `agent:bound-agent:session:${conversationId}`;
    const resolveByConversation = vi.fn<SessionBindingAdapter["resolveByConversation"]>(
      (conversation) =>
        conversation.conversationId === conversationId
          ? {
              bindingId,
              targetSessionKey: sessionKey,
              targetKind: "session",
              conversation,
              status: "active",
              boundAt: 1,
            }
          : null,
    );
    const touch = vi.fn<NonNullable<SessionBindingAdapter["touch"]>>();
    const adapter: SessionBindingAdapter = {
      channel: "telegram",
      accountId: "default",
      listBySession: () => [],
      resolveByConversation,
      touch,
    };
    registerSessionBindingAdapter(adapter);
    try {
      await bot.handleUpdate({
        update_id: 1001,
        message: {
          ...commandMessage("/status"),
          chat: { id: -42002, type: "group", title: "Project" },
        },
      });

      expect(resolveByConversation).toHaveBeenCalledWith({
        channel: "telegram",
        accountId: "default",
        conversationId,
      });
      expect(touch).toHaveBeenCalledWith(bindingId, undefined);
      expect(harness.replySpy).toHaveBeenCalledOnce();
      expect(harness.replySpy.mock.calls[0]?.[0]).toMatchObject({
        CommandSource: "native",
        SessionKey: sessionKey,
        OriginatingTo: `telegram:${conversationId}`,
        ConversationRoutePeerId: conversationId,
      });
    } finally {
      unregisterSessionBindingAdapter({ channel: "telegram", accountId: "default", adapter });
    }
  });

  it.for(["ordinary message", "native command"] as const)(
    "awaits durable worker activity before dispatching a bound %s",
    async (kind, { signal }) => {
      const runtime = getTelegramRuntime();
      const entered = createDeferred<void>();
      const release = createDeferred<void>();
      let holdNextWrite = false;
      const syncBindingOpen = vi.fn();
      setTelegramRuntime({
        ...runtime,
        state: {
          ...runtime.state,
          openKeyedStoreV2: <T>(options: OpenAsyncKeyedStoreOptions) => {
            const store = runtime.state.openKeyedStoreV2<T>(options);
            if (options.namespace !== TELEGRAM_THREAD_BINDINGS_NAMESPACE) {
              return store;
            }
            return {
              ...store,
              register: async (...args: Parameters<typeof store.register>) => {
                if (holdNextWrite) {
                  holdNextWrite = false;
                  entered.resolve();
                  await release.promise;
                }
                await store.register(...args);
              },
            };
          },
          openSyncKeyedStore: <T>(options: OpenKeyedStoreOptions) => {
            if (options.namespace === TELEGRAM_THREAD_BINDINGS_NAMESPACE) {
              syncBindingOpen();
              throw new Error("Bundled routing must not open synchronous binding storage");
            }
            return runtime.state.openSyncKeyedStore<T>(options);
          },
        },
      });
      const onAbort = () => release.resolve();
      signal.addEventListener("abort", onAbort, { once: true });
      let receiving: Promise<void> | undefined;
      const clock = vi.spyOn(Date, "now");
      try {
        const bot = await createGroupBot({ threadBindings: { enabled: true } });
        const conversation = {
          channel: "telegram",
          accountId: "default",
          conversationId: "-42001:topic:42",
        };
        const sessionKey = "agent:main:subagent:worker-touch";
        await getSessionBindingService().bind({
          conversation,
          targetKind: "subagent",
          targetSessionKey: sessionKey,
        });
        const store = createPluginStateKeyedStoreForTests<TelegramThreadBindingRecord>("telegram", {
          namespace: TELEGRAM_THREAD_BINDINGS_NAMESPACE,
          maxEntries: TELEGRAM_THREAD_BINDINGS_MAX_ENTRIES,
        });
        const key = resolveStoredBindingKey(conversation);
        const initial = await store.lookup(key);
        if (!initial) {
          throw new Error("Expected the real manager to persist the topic binding");
        }
        const activityAt = initial.lastActivityAt + 1_000;
        clock.mockReturnValue(activityAt);
        const durableAtAdmission: Array<TelegramThreadBindingRecord | undefined> = [];
        harness.replySpy.mockImplementation(async () => {
          durableAtAdmission.push(await store.lookup(key));
          return { text: "Bound response" };
        });
        holdNextWrite = true;
        receiving = bot.handleUpdate({
          update_id: 17001,
          message: {
            ...topicMessage(kind === "native command" ? "/status" : "Continue this topic"),
            ...(kind === "ordinary message" ? { entities: [] } : {}),
          },
        });
        expect(
          await Promise.race([
            entered.promise.then(() => "worker write"),
            receiving.then(() => "update completed"),
          ]),
        ).toBe("worker write");
        expect(syncBindingOpen).not.toHaveBeenCalled();
        expect(harness.replySpy).not.toHaveBeenCalled();
        expect((await store.lookup(key))?.lastActivityAt).toBe(initial.lastActivityAt);
        release.resolve();
        await receiving;
        expect(syncBindingOpen).not.toHaveBeenCalled();
        expect(harness.replySpy).toHaveBeenCalledOnce();
        expect(harness.replySpy.mock.calls[0]?.[0]).toMatchObject({ SessionKey: sessionKey });
        expect(durableAtAdmission).toEqual([
          expect.objectContaining({ targetSessionKey: sessionKey, lastActivityAt: activityAt }),
        ]);
      } finally {
        release.resolve();
        try {
          await receiving;
        } finally {
          signal.removeEventListener("abort", onAbort);
          clock.mockRestore();
          setTelegramRuntime(runtime);
        }
      }
    },
  );

  it("treats an authorized native command as a mention even with unsupported arguments", async () => {
    const bot = await createGroupBot({
      streaming: undefined,
      groups: { "*": { requireMention: true } },
    });
    await bot.handleUpdate({
      update_id: 1001,
      message: { ...commandMessage("/stop later"), chat: groupChat },
    });
    expect(harness.replySpy.mock.calls[0]?.[0]).toMatchObject({
      CommandSource: "native",
      CommandBody: "/stop later",
      WasMentioned: true,
    });
  });

  it("does not dispatch the same update twice", async () => {
    const bot = await createBot();
    const update = { update_id: 1001, message: commandMessage("/status") };
    await bot.handleUpdate(update);
    await bot.handleUpdate(update);
    expect(harness.replySpy).toHaveBeenCalledTimes(1);
  });
  it("publishes account-scoped skills and keeps omitted bound skills callable", async () => {
    const workspace = commandCollisionDirs.make("telegram-native-skills-");
    for (const name of ["alpha", "beta"]) {
      await writeSkill({
        dir: path.join(workspace, "skills", `${name}-skill`),
        name: `${name}-skill`,
        description: `${name} skill`,
      });
    }
    const cfg: OpenClawConfig = {
      commands: { native: true, nativeSkills: true },
      agents: {
        ownership: "explicit",
        defaults: { systemAgent: { agentId: "alpha" } },
        entries: {
          alpha: { workspace, skills: ["alpha-skill"] },
          beta: { workspace, skills: ["beta-skill"] },
        },
      },
      bindings: [{ agentId: "beta", match: { channel: "telegram", accountId: "bot-a" } }],
      channels: {
        telegram: {
          dmPolicy: "open",
          allowFrom: ["*"],
          streaming: { mode: "off" },
          accounts: {
            "bot-a": { botToken: "424242:native-test-token" },
            "bot-b": { botToken: "424243:native-test-token" },
          },
        },
      },
    };
    harness.prepareSkillCommandsForAgents.mockImplementation(prepareSkillCommandsForAgents);
    const publishMenu = async (config: OpenClawConfig, accountId: string) => {
      apiCalls.mockClear();
      const bot = await createBot(true, true, config, false, accountId);
      await settleMenuSyncs();
      const published = menus();
      return {
        bot,
        commands:
          published.find((menu) => !menu.language_code)?.commands.map(({ command }) => command) ??
          [],
      };
    };
    const bound = await publishMenu(cfg, "bot-a");
    const fallback = await publishMenu(cfg, "bot-b");
    const nativeTurns = async (bot: typeof bound.bot, updateId: number, text: string) => {
      harness.replySpy.mockClear();
      await bot.handleUpdate({ update_id: updateId, message: commandMessage(text) });
      return harness.replySpy.mock.calls
        .map(([ctx]) => ctx)
        .filter(({ CommandSource }) => CommandSource === "native");
    };
    for (const { commands } of [bound, fallback]) {
      expect(commands).toContain("skill");
      expect(commands).not.toContain("alpha_skill");
      expect(commands).not.toContain("beta_skill");
    }
    expect(await nativeTurns(bound.bot, 15590, "/beta_skill run")).toEqual([
      expect.objectContaining({ SessionKey: "agent:beta:main" }),
    ]);
    expect(await nativeTurns(bound.bot, 15591, "/alpha_skill run")).toEqual([]);
    expect(await nativeTurns(fallback.bot, 15592, "/alpha_skill run")).toEqual([
      expect.objectContaining({ SessionKey: `agent:alpha:telegram:bot-b:direct:${from.id}` }),
    ]);
    expect(await nativeTurns(fallback.bot, 15593, "/beta_skill run")).toEqual([]);
    const pressure = await publishMenu(
      {
        ...cfg,
        channels: {
          telegram: {
            ...cfg.channels?.telegram,
            customCommands: Array.from({ length: 100 }, (_, index) => ({
              command: `custom_${index}`,
              description: `Custom ${index}`,
            })),
          },
        },
      },
      "bot-a",
    );
    expect(pressure.commands).toHaveLength(100);
    expect(pressure.commands).toContain("custom_0");
    expect(pressure.commands).not.toContain("beta_skill");
    expect(pressure.commands).not.toContain("skill");
    expect(await nativeTurns(pressure.bot, 15598, "/skill beta-skill run")).toEqual([
      expect.objectContaining({
        CommandBody: "/skill beta-skill run",
        SessionKey: "agent:beta:main",
      }),
    ]);
    harness.replySpy.mockClear();
    harness.replySpy.mockResolvedValue({ text: "Hidden skill reached the agent." });
    await pressure.bot.handleUpdate({
      update_id: 15599,
      message: commandMessage("/beta_skill run"),
    });
    expect(harness.replySpy.mock.calls[0]?.[0]).toMatchObject({
      CommandSource: "native",
      CommandTurn: { kind: "native", body: "/beta_skill run", authorized: true },
      SessionKey: "agent:beta:main",
    });
    expect(apiCalls).toHaveBeenCalledWith(
      "sendMessage",
      expect.objectContaining({ text: "Hidden skill reached the agent." }),
    );
  });
});

describe("registered poll-answer lane admission", () => {
  it.each([true, false])(
    "holds only the pending poll topic until registration settles (accepted: %s)",
    async (accepted) => {
      const bot = await createGroupBot(
        { groupAllowFrom: undefined },
        { commands: { native: false } },
      );
      apiResponses.set("getChatMember", { ok: true, result: { status: "member", user: from } });
      const entry = {
        pollId: "pending-topic-poll",
        messageId: 500,
        chat: groupChat,
        threadSpec: { scope: "forum" as const, id: 99 },
        question: "Ready?",
        options: ["Yes", "No"],
      };
      const registration = beginTelegramPollRegistration({ accountId: "default", entry });
      let pollSettled = false;
      const poll = bot
        .handleUpdate({
          update_id: 16000,
          poll_answer: {
            poll_id: entry.pollId,
            option_ids: [0],
            option_persistent_ids: ["yes"],
            user: from,
          },
        })
        .then(() => {
          pollSettled = true;
        });
      const sameTopic = bot.handleUpdate({
        update_id: 16001,
        message: {
          ...topicMessage("same topic follows", 99),
          entities: [],
        },
      });
      const pending = Promise.allSettled([poll, sameTopic]);
      try {
        await bot.handleUpdate({
          update_id: 16002,
          message: {
            ...topicMessage("independent topic", 100),
            entities: [],
          },
        });
        expect(pollSettled).toBe(false);
        expect(harness.replySpy.mock.calls.map(([ctx]) => ctx.RawBody)).toEqual([
          "independent topic",
        ]);
        registration.complete(accepted ? await recordTelegramPollRegistryEntry(entry) : null);
        expect((await pending).map(({ status }) => status)).toEqual(["fulfilled", "fulfilled"]);
        expect(harness.replySpy.mock.calls.map(([ctx]) => ctx.RawBody)).toEqual([
          "independent topic",
          ...(accepted ? ['Poll response to "Ready?": Yes'] : []),
          "same topic follows",
        ]);
      } finally {
        registration.complete(null);
        await pending;
      }
    },
  );
});

describe("native command auth in groups", () => {
  const authGroupChat = {
    id: -100999,
    type: "supergroup",
    title: "Test group",
    is_forum: true,
  } as const;

  function groupCommand(text = "/status") {
    return topicMessage(text, 42, authGroupChat);
  }

  async function setup(
    params: {
      telegram?: TelegramAccountConfig;
      commands?: OpenClawConfig["commands"];
    } = {},
  ) {
    const bot = await createGroupBot(
      {
        dmPolicy: "allowlist",
        allowFrom: [],
        groupAllowFrom: [],
        ...params.telegram,
      },
      { commands: { native: true, text: true, ...params.commands } },
    );
    return { bot, sendMessage: vi.spyOn(bot.api, "sendMessage") };
  }

  it.each<[string, NonNullable<Parameters<typeof setup>[0]>, boolean]>([
    ["DM allowlist store is not group authority", {}, true],
    [
      "topic is disabled",
      {
        commands: { allowFrom: { telegram: [String(from.id)] } },
        telegram: {
          groups: {
            [String(authGroupChat.id)]: {
              groupPolicy: "open",
              topics: { "42": { groupPolicy: "disabled" } },
            },
          },
        },
      },
      false,
    ],
    [
      "group is outside the chat allowlist",
      {
        commands: { allowFrom: { telegram: [String(from.id)] } },
        telegram: { groups: { "-100888": { requireMention: false } } },
      },
      false,
    ],
  ])("silently drops native commands when %s", async (_name, config, storedDmSender) => {
    if (storedDmSender) {
      await addChannelAllowFromStoreEntry({
        channel: "telegram",
        entry: from.id,
        accountId: "default",
      });
    }
    const { bot, sendMessage } = await setup(config);
    await bot.handleUpdate({ update_id: 1001, message: groupCommand() });
    expect(harness.replySpy).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("replies in the originating forum topic when command menu auth is rejected", async () => {
    const { bot, sendMessage } = await setup({
      telegram: { allowFrom: ["99999"], groupAllowFrom: ["99999"] },
    });

    await bot.handleUpdate({ update_id: 1001, message: groupCommand("/think") });

    expect(harness.replySpy).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledWith(
      authGroupChat.id,
      "You are not authorized to use this command.",
      { message_thread_id: 42 },
    );
  });
});

describe("native command admission in DMs", () => {
  it.each<[string, TelegramAccountConfig]>([
    ["account allowlist", {}],
    ["scoped direct-chat allowlist", { direct: { "*": { allowFrom: ["99999"] } } }],
    ["disabled DM policy", { dmPolicy: "disabled" }],
  ])("drops /think silently when the %s does not admit the sender", async (_name, scope) => {
    const bot = await createBot(true, true, {
      channels: {
        telegram: {
          dmPolicy: "allowlist",
          allowFrom: ["99999"],
          streaming: { mode: "off" },
          ...scope,
        },
      },
    });
    const sendMessage = vi.spyOn(bot.api, "sendMessage");

    await bot.handleUpdate({ update_id: 2001, message: commandMessage("/think") });

    expect(harness.replySpy).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("still answers an admitted /think sender who lacks command permission", async () => {
    const bot = await createBot(true, true, {
      commands: { allowFrom: { telegram: ["99999"] } },
      channels: {
        telegram: {
          dmPolicy: "allowlist",
          allowFrom: [String(from.id)],
          streaming: { mode: "off" },
        },
      },
    });
    const sendMessage = vi.spyOn(bot.api, "sendMessage");

    await bot.handleUpdate({ update_id: 2002, message: commandMessage("/think") });

    expect(harness.replySpy).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledWith(
      dmChat.id,
      "You are not authorized to use this command.",
      expect.anything(),
    );
  });

  it("keeps the /think menu available to an explicitly authorized sender outside the DM allowlist", async () => {
    const bot = await createBot(true, true, {
      agents: { defaults: { model: { primary: "openai/gpt-5.6-sol" } } },
      commands: { allowFrom: { telegram: [String(from.id)] } },
      channels: {
        telegram: {
          dmPolicy: "allowlist",
          allowFrom: ["99999"],
          streaming: { mode: "off" },
        },
      },
    });
    const sendMessage = vi.spyOn(bot.api, "sendMessage");

    await bot.handleUpdate({ update_id: 2003, message: commandMessage("/think") });

    expect(harness.replySpy).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledWith(
      dmChat.id,
      expect.stringContaining("Current thinking level:"),
      expect.objectContaining({
        reply_markup: expect.objectContaining({ inline_keyboard: expect.any(Array) }),
      }),
    );
    expect(sendMessage).not.toHaveBeenCalledWith(
      dmChat.id,
      "You are not authorized to use this command.",
      expect.anything(),
    );
  });
});
