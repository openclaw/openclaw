import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { join } from "node:path";
import type { OpenClawConfig, TelegramAccountConfig } from "openclaw/plugin-sdk/config-contracts";
import type * as NativeCommandRegistry from "openclaw/plugin-sdk/native-command-registry";
import { PLUGIN_COMMAND_DISPATCH } from "openclaw/plugin-sdk/plugin-command-runtime";
import type {
  OpenClawPluginCommandDefinition,
  PluginCommandResult,
} from "openclaw/plugin-sdk/plugin-entry";
import { matchPluginCommand, registerPluginCommand } from "openclaw/plugin-sdk/plugin-runtime";
import {
  addTestHook,
  createEmptyPluginRegistry,
  getActivePluginRegistry,
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  parseSqliteSessionFileMarker,
  resolveStorePath,
  upsertSessionEntry,
} from "openclaw/plugin-sdk/session-store-runtime";
import {
  appendSessionTranscriptMessageByIdentity,
  readLatestAssistantTextByIdentity,
  readVisibleSessionTranscriptMessageEntries,
} from "openclaw/plugin-sdk/session-transcript-runtime";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  apiCalls,
  chat,
  commandMessage,
  createBot,
  from,
  groupChat,
  groupCommand,
  harness,
  photo,
} from "./bot.create-telegram-bot.native-pipeline.test-support.js";
import { resetTelegramClientOptionsCacheForTests } from "./send.js";
import {
  resolveTelegramTestUpload,
  useTelegramHttpFixture,
} from "./send.telegram-http.test-support.js";

const { loadCommandArgMenuModelCatalog } = vi.hoisted(() => ({
  loadCommandArgMenuModelCatalog:
    vi.fn<typeof NativeCommandRegistry.loadCommandArgMenuModelCatalog>(),
}));
vi.mock("openclaw/plugin-sdk/native-command-registry", async (importOriginal) => ({
  ...(await importOriginal<typeof NativeCommandRegistry>()),
  loadCommandArgMenuModelCatalog,
}));

function commandConfig(overrides: Partial<OpenClawConfig> = {}): OpenClawConfig {
  return {
    commands: { native: true },
    session: { store: join(process.env.OPENCLAW_STATE_DIR!, `${randomUUID()}.json`) },
    channels: {
      telegram: {
        botToken: "123:test-token",
        dmPolicy: "open",
        allowFrom: ["*"],
        streaming: { mode: "off" },
      },
    },
    ...overrides,
  };
}

type MenuPayload = {
  text: string;
  reply_markup: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
};

function sentMenu(): MenuPayload {
  const call = apiCalls.mock.calls.find(([method]) => method === "sendMessage");
  assert(call, "No command response reached the Bot API");
  return call[1] as MenuPayload;
}

function expectSend(payload: Record<string, unknown>) {
  expect(apiCalls).toHaveBeenCalledWith("sendMessage", expect.objectContaining(payload));
}

function quotedReply(text: string, media = false) {
  return {
    reply_to_message: {
      message_id: 100,
      date: 1736380790,
      chat,
      from,
      ...(media ? { photo, caption: text } : { text }),
      reply_to_message: undefined,
    },
    quote: { text, position: 0 },
  };
}

async function dispatchCommand(
  cfg: OpenClawConfig,
  text: string,
  updateId: number,
  message: Partial<ReturnType<typeof groupCommand>> = {},
  dmTopics = false,
) {
  const bot = await createBot(true, true, cfg, dmTopics);
  await bot.handleUpdate({ update_id: updateId, message: { ...commandMessage(text), ...message } });
}

beforeEach(() => {
  loadCommandArgMenuModelCatalog.mockReset().mockImplementation(async () => {
    return [
      {
        provider: "native-test",
        id: "reasoner",
        name: "Prepared reasoner",
        reasoning: true,
        compat: { supportedReasoningEfforts: ["max"] },
      },
      { provider: "native-test", id: "plain", name: "Plain", reasoning: false },
    ];
  });
});

describe("Telegram typed command delivery", () => {
  it("replies to the selected photo quote for a native command", async () => {
    harness.replySpy.mockResolvedValue({ text: "Checked the photo.", replyToId: "30101" });
    const bot = await createBot(true, true, {
      commands: { native: true },
      channels: {
        telegram: {
          dmPolicy: "open",
          allowFrom: ["*"],
          streaming: { mode: "off" },
          replyToMode: "first",
        },
      },
    });
    await bot.handleUpdate({
      update_id: 3001,
      message: {
        ...commandMessage("/btw check this pls"),
        message_id: 30101,
        ...quotedReply("Photo to check", true),
      },
    });
    expect(harness.replySpy).toHaveBeenCalledTimes(1);
    expect(harness.replySpy.mock.calls[0]?.[0]).toMatchObject({
      CommandSource: "native",
      CommandTurn: { kind: "native", body: "/btw check this pls" },
      ReplyToBody: expect.stringContaining("Photo to check"),
      media: expect.arrayContaining([expect.objectContaining({ path: "/tmp/replied-photo.jpg" })]),
    });
    expectSend({
      chat_id: String(chat.id),
      text: "Checked the photo.",
      reply_parameters: expect.objectContaining({ message_id: 100, quote: "Photo to check" }),
    });
  });

  it("records a quoted command once when native quoting requires fallback delivery", async () => {
    const cfg = commandConfig();
    cfg.channels!.telegram!.replyToMode = "first";
    const scope = {
      agentId: "main",
      sessionKey: "agent:main:main",
      sessionId: "quoted-command",
      storePath: cfg.session!.store!,
    };
    await upsertSessionEntry({
      ...scope,
      entry: { sessionId: scope.sessionId, updatedAt: 1 },
    });
    await appendSessionTranscriptMessageByIdentity({
      ...scope,
      message: { role: "assistant", content: "Earlier answer", timestamp: 1 },
    });
    harness.replySpy.mockResolvedValue({ text: "Thinking level set to low.", replyToId: "30102" });
    await dispatchCommand(cfg, "/think low", 3002, {
      message_id: 30102,
      ...quotedReply("Earlier answer"),
    });
    expectSend({
      text: "Thinking level set to low.",
      reply_parameters: expect.objectContaining({ message_id: 100, quote: "Earlier answer" }),
    });
    const messages = (await readVisibleSessionTranscriptMessageEntries(scope)).map(
      ({ message }) => message,
    );
    expect(messages).toMatchObject([
      { role: "assistant", content: "Earlier answer" },
      { role: "user", content: [{ type: "text", text: "/think low" }] },
      { role: "assistant", content: [{ type: "text", text: "Thinking level set to low." }] },
    ]);
  });

  it("preserves the builtin catalog choice when a plugin registers fast", async () => {
    const previousRegistry = getActivePluginRegistry();
    try {
      expect(
        registerPluginCommand("fast-controls", {
          name: "fast",
          description: "Fast controls",
          acceptsArgs: true,
          handler: async () => ({ text: "Plugin fast reply" }),
        }),
      ).toEqual({ ok: true });
      expect(matchPluginCommand("/fast on", { channel: "telegram" })).toMatchObject({
        command: { name: "fast", pluginId: "fast-controls" },
        args: "on",
      });
      const bot = await createBot();
      await bot.handleUpdate({ update_id: 3004, message: commandMessage("/fast on") });
      expect(harness.replySpy).toHaveBeenCalledOnce();
      expect(harness.replySpy.mock.calls[0]?.[0]).toMatchObject({
        CommandSource: "native",
        CommandTurn: { kind: "native", body: "/fast on" },
      });
      expect(harness.replySpy.mock.calls[0]?.[1]).toMatchObject({
        [PLUGIN_COMMAND_DISPATCH]: { kind: "non-plugin" },
      });
    } finally {
      if (previousRegistry) {
        setActivePluginRegistry(previousRegistry);
      } else {
        resetPluginRuntimeStateForTest();
      }
    }
  });
});

describe("Telegram native argument menus", () => {
  it("dispatches bare ACP to help without an incomplete spawn keyboard", async () => {
    harness.replySpy.mockResolvedValue({ text: "ACP command help." });
    await dispatchCommand(commandConfig(), "/acp", 3102);
    expect(harness.replySpy).toHaveBeenCalled();
    expectSend({ text: "ACP command help." });
    expect(apiCalls).not.toHaveBeenCalledWith(
      "sendMessage",
      expect.objectContaining({ reply_markup: expect.anything() }),
    );
  });
  it("records native menus in the configured store despite a stale default binding", async () => {
    const cfg = commandConfig();
    const sessionKey = "agent:main:main";
    await upsertSessionEntry({
      agentId: "main",
      storePath: resolveStorePath(undefined, { agentId: "main" }),
      sessionKey,
      entry: { sessionId: "stale-default", updatedAt: 1 },
    });
    await upsertSessionEntry({
      agentId: "main",
      storePath: cfg.session!.store!,
      sessionKey,
      entry: { sessionId: "configured-native", updatedAt: 1 },
    });
    await dispatchCommand(cfg, "/think", 3100, {}, true);
    const latest = await readLatestAssistantTextByIdentity({
      agentId: "main",
      sessionKey,
      sessionId: "configured-native",
      storePath: cfg.session!.store!,
    });
    expect(latest?.text).toContain(sentMenu().text);
  });

  it("reads and records a menu in the agent's global chat", async () => {
    const store = join(process.env.OPENCLAW_STATE_DIR!, `${randomUUID()}.json`);
    const cfg = commandConfig({
      session: { store, scope: "global" },
      agents: {
        ownership: "explicit",
        defaults: { model: "native-test/plain" },
        entries: { main: {}, alpha: {} },
      },
      bindings: [{ agentId: "alpha", match: { channel: "telegram", accountId: "default" } }],
    });
    for (const [sessionKey, fastMode] of [
      ["agent:alpha:main", false],
      ["global", true],
    ] as const) {
      await upsertSessionEntry({
        agentId: "alpha",
        storePath: store,
        sessionKey,
        entry: { sessionId: `alpha-${fastMode}`, updatedAt: 1, fastMode },
      });
    }
    await dispatchCommand(cfg, "/fast", 3116, {}, true);
    expect(sentMenu().text).toContain("Current fast mode: on");
    const latest = await readLatestAssistantTextByIdentity({
      agentId: "alpha",
      sessionKey: "global",
      sessionId: "alpha-true",
      storePath: store,
    });
    expect(latest?.text).toContain(sentMenu().text);
  });

  it("uses the routed agent cutoff in both the /fast status and button", async () => {
    const cfg = commandConfig({
      agents: {
        ownership: "explicit",
        defaults: {
          model: "native-test/plain",
          models: { "native-test/plain": { params: { fastAutoOnSeconds: 30 } } },
        },
        entries: {
          main: {},
          alpha: {
            fastModeDefault: "auto",
            models: { "native-test/plain": { params: { fastAutoOnSeconds: 15 } } },
          },
        },
      },
      bindings: [{ agentId: "alpha", match: { channel: "telegram", accountId: "default" } }],
    });
    await dispatchCommand(cfg, "/fast", 3115, {}, true);
    const menu = sentMenu();
    expect(menu.text).toContain("Current fast mode: auto (15 sec)");
    expect(menu.text).not.toContain("30 sec");
    expect(menu.reply_markup.inline_keyboard.flat()).toContainEqual({
      text: "auto (15 sec)",
      callback_data: "tgcmd:/fast auto",
    });
  });

  it.each(["parent", "off"] as const)(
    "uses the %s model settings for a DM-topic keyboard",
    async (thinking) => {
      const inherited = thinking === "parent";
      const cfg = commandConfig({
        agents: {
          defaults: {
            model: inherited ? "native-test/plain" : "native-test/reasoner",
            thinkingDefault: inherited ? "low" : "medium",
            models: { "native-test/reasoner": inherited ? {} : { params: { thinking: "low" } } },
          },
          ...(inherited
            ? {}
            : {
                ownership: "explicit" as const,
                entries: {
                  main: {},
                  alpha: { models: { "native-test/reasoner": { params: { thinking } } } },
                },
              }),
        },
        ...(inherited
          ? {}
          : {
              bindings: [
                { agentId: "alpha", match: { channel: "telegram", accountId: "default" } },
              ],
            }),
      });
      if (inherited) {
        await upsertSessionEntry({
          storePath: cfg.session!.store!,
          sessionKey: "agent:main:main",
          entry: {
            sessionId: "parent",
            updatedAt: 1,
            providerOverride: "native-test",
            modelOverride: "reasoner",
            modelOverrideSource: "user",
          },
        });
      }
      await dispatchCommand(cfg, "/think", 3101, { message_thread_id: 77 }, true);
      if (inherited) {
        expect(sentMenu().reply_markup.inline_keyboard.flat()).toContainEqual({
          text: "max",
          callback_data: "tgcmd:/think max",
        });
      } else {
        expect(sentMenu().text).toContain(`Current thinking level: ${thinking}.\n`);
      }
      expectSend({ message_thread_id: 77 });
    },
  );
});

describe("Telegram registered plugin delivery", () => {
  const http = useTelegramHttpFixture();
  let nextMessageId = 700;
  let rejectEdit = false;
  let previousRegistry = getActivePluginRegistry();
  let registry = createEmptyPluginRegistry();
  const mediaDirs = useAutoCleanupTempDirTracker(afterEach);

  beforeEach(() => {
    http.handleRequest = (method, _payload, response) => {
      response.setHeader("connection", "close");
      if (method === "editMessageText" && rejectEdit) {
        response.statusCode = 400;
        response.end(
          JSON.stringify({
            ok: false,
            error_code: 400,
            description: "Bad Request: message to edit not found",
          }),
        );
        return true;
      }
      return false;
    };
    http.responseFor = (method, payload) =>
      method === "getChat"
        ? { ...groupChat, id: Number(payload.chat_id) }
        : [
              "deleteMessage",
              "setMessageReaction",
              "sendChatAction",
              "answerCallbackQuery",
              "setMyCommands",
              "deleteMyCommands",
            ].includes(method)
          ? true
          : {
              message_id: method.startsWith("edit") ? Number(payload.message_id) : ++nextMessageId,
              date: 1736380800,
              chat: Number(payload.chat_id) === groupChat.id ? groupChat : chat,
              ...(payload.message_thread_id === undefined
                ? {}
                : { message_thread_id: Number(payload.message_thread_id) }),
            };
    nextMessageId = 700;
    rejectEdit = false;
    previousRegistry = getActivePluginRegistry();
    registry = createEmptyPluginRegistry();
    setActivePluginRegistry(registry);
  });

  afterEach(() => {
    resetGlobalHookRunner();
    resetTelegramClientOptionsCacheForTests();
    if (previousRegistry) {
      setActivePluginRegistry(previousRegistry);
    } else {
      resetPluginRuntimeStateForTest();
    }
  });

  function pluginConfig(telegram: TelegramAccountConfig = {}): OpenClawConfig {
    const cfg = commandConfig();
    Object.assign(
      cfg.channels!.telegram!,
      { apiRoot: http.cfg.channels.telegram.apiRoot },
      telegram,
    );
    return cfg;
  }

  function registerCommand(
    handler: OpenClawPluginCommandDefinition["handler"],
    options: { progress?: boolean; acceptsArgs?: boolean } = {},
  ) {
    const result = registerPluginCommand("delivery-test", {
      name: "plug",
      description: "Exercise registered delivery",
      acceptsArgs: options.acceptsArgs ?? true,
      requireAuth: false,
      ...(options.progress === false ? {} : { nativeProgressMessages: { telegram: "Working..." } }),
      handler,
    });
    if (!result.ok) {
      throw new Error(result.error);
    }
  }

  function effects() {
    return http.requests
      .map(({ method, fields }) => ({ method, payload: fields }))
      .filter(
        ({ method }) =>
          !["sendChatAction", "getChat", "setMyCommands", "deleteMyCommands"].includes(method),
      );
  }

  function expectMethods(...methods: string[]) {
    expect(effects().map(({ method }) => method)).toEqual(methods);
  }

  function expectOnlyMessage(payload: Record<string, unknown>) {
    expect(effects()).toEqual([
      { method: "sendMessage", payload: expect.objectContaining(payload) },
    ]);
  }

  it.each([false, true])("settles a progress edit once (rejected: %s)", async (rejected) => {
    rejectEdit = rejected;
    const cfg = pluginConfig({ silentErrorReplies: rejected });
    const sent = vi.fn();
    addTestHook({ registry, pluginId: "delivery-test", hookName: "message_sent", handler: sent });
    initializeGlobalHookRunner(registry);
    registerCommand(async () =>
      rejected
        ? { text: "Deployment failed", isError: true }
        : {
            text: "Choose a deployment",
            channelData: { telegram: { buttons: [[{ text: "Deploy", callback_data: "deploy" }]] } },
          },
    );
    await dispatchCommand(cfg, "/plug", 3200);
    expectMethods(
      ...(rejected
        ? ["sendMessage", "editMessageText", "deleteMessage", "sendMessage"]
        : ["sendMessage", "editMessageText"]),
    );
    if (rejected) {
      expect(effects()[2]?.payload).toMatchObject({ message_id: 701 });
      expect(effects()[3]?.payload).toMatchObject({
        text: "Deployment failed",
        disable_notification: true,
      });
    } else {
      expect([chat.id, String(chat.id)]).toContain(effects()[1]?.payload.chat_id);
      expect(effects()[1]?.payload).toMatchObject({
        message_id: 701,
        text: "Choose a deployment",
        reply_markup: { inline_keyboard: [[{ text: "Deploy", callback_data: "deploy" }]] },
      });
      expect(sent).toHaveBeenCalledOnce();
      expect(sent.mock.calls[0]?.[0]).toMatchObject({
        success: true,
        messageId: "701",
        content: "Choose a deployment",
      });
    }
  });

  it("delivers plugin media only from the routed agent workspace", async () => {
    const root = mediaDirs.make("telegram-command-workspaces-", process.cwd());
    const routedWorkspace = join(root, "attachments");
    const otherWorkspace = join(root, "main");
    await fs.mkdir(routedWorkspace);
    await fs.mkdir(otherWorkspace);
    const allowed = join(routedWorkspace, "report.pdf");
    const forbidden = join(otherWorkspace, "private.pdf");
    const content = "%PDF-1.7\nRouted workspace report\n%%EOF";
    await fs.writeFile(allowed, content);
    await fs.writeFile(forbidden, "%PDF-1.7\nUnrelated workspace\n%%EOF");
    const cfg = pluginConfig();
    cfg.agents = {
      entries: {
        main: { workspace: otherWorkspace },
        attachments: { workspace: routedWorkspace },
      },
    };
    cfg.bindings = [{ agentId: "main", match: { channel: "telegram", accountId: "default" } }];
    cfg.channels!.telegram!.groupPolicy = "open";
    cfg.channels!.telegram!.groupAllowFrom = [String(from.id)];
    cfg.channels!.telegram!.groups = {
      "*": { requireMention: false, topics: { "77": { agentId: "attachments" } } },
    };
    let mediaUrl = allowed;
    registerCommand(async () => ({ text: "Workspace report", mediaUrl }));
    const bot = await createBot(true, true, cfg);
    await bot.handleUpdate({ update_id: 3210, message: groupCommand("/plug", 77) });
    expectMethods("sendMessage", "deleteMessage", "sendDocument");
    const payload = effects()[2]!.payload;
    const upload = resolveTelegramTestUpload(payload, "document");
    expect(await upload.text()).toBe(content);
    expect(payload.message_thread_id).toBe("77");
    mediaUrl = forbidden;
    await bot.handleUpdate({ update_id: 3211, message: groupCommand("/plug", 77) });
    expect(effects().filter(({ method }) => method === "sendDocument")).toHaveLength(1);
    expect(effects().at(-1)?.payload).toMatchObject({
      text: "Workspace report\n⚠️ private.pdf: Delivery failed. Try again.",
      message_thread_id: 77,
    });
  });

  it.each(["presentation", "reaction"] as const)(
    "cleans progress before delivering non-editable %s results",
    async (kind) => {
      const cfg = pluginConfig({ richMessages: kind === "presentation" });
      const result: PluginCommandResult =
        kind === "reaction"
          ? { channelData: { telegram: { reaction: { emoji: "\u{1f44d}" } } } }
          : {
              presentation: {
                blocks: [
                  {
                    type: "table",
                    caption: "Deployment status",
                    headers: ["Job", "State"],
                    rows: [["Build", "Ready"]],
                  },
                  {
                    type: "buttons",
                    buttons: [{ label: "Deploy", action: { type: "command", command: "/deploy" } }],
                  },
                ],
              },
            };
      registerCommand(async () => result);
      await dispatchCommand(cfg, "/plug", 3201, { message_id: 32101 });
      expectMethods(
        "sendMessage",
        "deleteMessage",
        kind === "reaction" ? "setMessageReaction" : "sendRichMessage",
      );
      expect(effects()[1]?.payload).toMatchObject({ message_id: 701 });
      const delivered = effects()[2]?.payload;
      if (kind === "reaction") {
        expect(delivered).toMatchObject({
          message_id: 32101,
          reaction: [{ type: "emoji", emoji: "\u{1f44d}" }],
        });
      } else {
        expect(delivered).toMatchObject({
          reply_markup: { inline_keyboard: [[{ text: "Deploy", callback_data: "tgcmd:/deploy" }]] },
        });
        expect(JSON.stringify(delivered?.rich_message)).toContain("Ready");
        expect(JSON.stringify(delivered?.rich_message)).not.toContain("No response generated");
      }
    },
  );

  it.each(["explicit suppressReply", "metadata-only", "button-only"] as const)(
    "distinguishes %s results from an empty response",
    async (kind) => {
      const suppressed = kind === "explicit suppressReply";
      const cfg = pluginConfig();
      if (suppressed) {
        cfg.channels!.telegram!.execApprovals = {
          enabled: true,
          approvers: [String(from.id)],
          target: "dm",
        };
      }
      registerCommand(
        async () =>
          kind === "explicit suppressReply"
            ? { suppressReply: true }
            : kind === "metadata-only"
              ? { channelData: { plugin: { traceId: "trace-1" } } }
              : {
                  channelData: {
                    telegram: { buttons: [[{ text: "Retry", callback_data: "retry" }]] },
                  },
                },
        { progress: suppressed },
      );
      await dispatchCommand(cfg, "/plug", 3203);
      if (suppressed) {
        expect(effects()).toMatchObject([
          { method: "sendMessage" },
          { method: "deleteMessage", payload: { message_id: 701 } },
        ]);
      } else {
        expect(effects()).toHaveLength(1);
        const delivered = effects()[0]?.payload;
        if (kind === "button-only") {
          expect(delivered).toMatchObject({
            reply_markup: { inline_keyboard: [[{ text: "Retry", callback_data: "retry" }]] },
          });
          expect(delivered?.text).not.toContain("No response generated");
        } else {
          expect(delivered?.text).toContain("No response generated");
        }
      }
    },
  );

  it.each([
    { label: "true", continueAgent: true as const },
    { label: "a replacement prompt", continueAgent: { prompt: "Recall request: now" } },
  ])("continues a plugin command with $label as an agent turn", async ({ continueAgent }) => {
    const handler = vi.fn(async () => ({ continueAgent }));
    registerCommand(handler, { progress: false });

    await dispatchCommand(pluginConfig(), "/plug now", 3206);
    await harness.settleUpdates();

    expect(handler).toHaveBeenCalledOnce();
    expect(harness.replySpy).toHaveBeenCalledOnce();
    const [ctx, opts] = harness.replySpy.mock.calls[0]!;
    expect(ctx).toMatchObject({ CommandSource: "native", BodyForAgent: "/plug now" });
    expect((opts as Record<PropertyKey, unknown>)[PLUGIN_COMMAND_DISPATCH]).toMatchObject({
      kind: "plugin",
    });
    expect(effects().filter(({ method }) => method === "sendMessage")).toEqual([
      { method: "sendMessage", payload: expect.objectContaining({ text: "Test response" }) },
    ]);
  });

  it("rejects unmatched arguments outside a forum topic", async () => {
    registerCommand(
      async () => {
        throw new Error("Unmatched arguments must not execute");
      },
      { progress: false, acceptsArgs: false },
    );
    const message = groupCommand("/plug unexpected");
    await (
      await createBot(true, true, pluginConfig())
    ).handleUpdate({
      update_id: 3205,
      message: {
        ...message,
        chat: { id: groupChat.id, type: "supergroup", title: "Forum" },
        message_thread_id: undefined,
        is_topic_message: false,
      },
    });
    expectOnlyMessage({ text: "Command not found." });
    expect([groupChat.id, String(groupChat.id)]).toContain(effects()[0]?.payload.chat_id);
    expect(effects()[0]?.payload).not.toHaveProperty("message_thread_id");
    expect(harness.replySpy).not.toHaveBeenCalled();
  });

  it("exposes a typed target only after the first command creates its transcript", async () => {
    const cfg = pluginConfig();
    const hasTarget: boolean[] = [];
    registerCommand(
      async (ctx) => {
        hasTarget.push(Boolean(ctx.sessionTarget));
        if (!ctx.sessionTarget) {
          return { text: "First command" };
        }
        const latest = await readLatestAssistantTextByIdentity(ctx.sessionTarget);
        return { text: `Previous reply was ${latest?.text}` };
      },
      { progress: false },
    );
    await dispatchCommand(cfg, "/plug", 3207, { message_id: 32107 });
    await dispatchCommand(cfg, "/plug", 3208, { message_id: 32108 });
    expect(hasTarget).toEqual([false, true]);
    expect(effects().map(({ payload }) => payload.text)).toEqual([
      "First command",
      "Previous reply was First command",
    ]);
  });

  it("gives a plugin the global chat with its own session", async () => {
    const cfg = pluginConfig();
    cfg.session = { ...cfg.session, scope: "global" };
    for (const sessionKey of ["agent:main:main", "global"]) {
      await upsertSessionEntry({
        agentId: "main",
        storePath: cfg.session.store!,
        sessionKey,
        entry: { sessionId: `plugin-${sessionKey.replaceAll(":", "-")}`, updatedAt: 1 },
      });
    }
    registerCommand(
      async (ctx) => ({
        text: [ctx.sessionKey, ctx.sessionTarget?.sessionKey, ctx.sessionId].join(" "),
      }),
      { progress: false },
    );
    await dispatchCommand(cfg, "/plug", 3207);
    expectOnlyMessage({ text: "global global plugin-global" });
  });

  it("lets a plugin read the persisted forum transcript despite a stale legacy file", async () => {
    const cfg = pluginConfig({
      groupAllowFrom: [String(from.id)],
      groups: { "*": { requireMention: false } },
    });
    const sessionKey = `agent:main:telegram:group:${groupChat.id}:topic:77`;
    for (const [key, id, text] of [
      ["agent:main:main", "plugin-forum-wrong-session", "Wrong conversation"],
      [sessionKey, "plugin-forum-current-session", "Bound forum transcript answer"],
    ] as const) {
      await upsertSessionEntry({
        storePath: cfg.session!.store!,
        sessionKey: key,
        entry: { sessionId: id, sessionFile: "stale-legacy.jsonl", updatedAt: 1 },
      });
      await appendSessionTranscriptMessageByIdentity({
        agentId: "main",
        storePath: cfg.session!.store!,
        sessionKey: key,
        sessionId: id,
        message: { role: "assistant", content: text, timestamp: 1 },
        eventId: `${id}-assistant`,
      });
    }
    registerCommand(
      async (ctx) => {
        if (!ctx.sessionTarget) {
          return { text: "No usable transcript identity" };
        }
        expect(ctx.sessionTarget).toEqual({
          agentId: "main",
          sessionId: "plugin-forum-current-session",
          sessionKey,
          storePath: cfg.session!.store!,
        });
        expect(parseSqliteSessionFileMarker(ctx.sessionFile)).toEqual({
          agentId: ctx.sessionTarget.agentId,
          sessionId: ctx.sessionId,
          storePath: ctx.sessionTarget.storePath,
        });
        const latest = await readLatestAssistantTextByIdentity(ctx.sessionTarget);
        return { text: latest?.text ?? "No transcript found" };
      },
      { progress: false },
    );
    await dispatchCommand(cfg, "/plug", 3206, groupCommand("/plug", 77));
    expectOnlyMessage({ text: "Bound forum transcript answer", message_thread_id: 77 });
  });
});
