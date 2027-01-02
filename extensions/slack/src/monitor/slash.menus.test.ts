import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  PLUGIN_COMMAND_DISPATCH,
  type PluginCommandCatalogDecision,
} from "openclaw/plugin-sdk/plugin-command-runtime";
import * as sessionStore from "openclaw/plugin-sdk/session-store-runtime";
import { beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { getSlackRuntime } from "../runtime.js";
import type { SlackMonitorContext } from "./context.js";
import { registerSlackBlockActionHandler } from "./events/interactions.block-actions.js";
import type { deliverSlackSlashReplies } from "./replies.js";
import {
  buildPreparedModelsProviderDataMock,
  createArgMenusHarness,
  createSlashCommand,
  encodeValue,
  expectArgMenuLayout,
  expectSingleDispatchedSlashBody,
  findFirstActionsBlock,
  firstDispatchArg,
  getCommandArgMenuValues,
  getSlackCommandFixtures,
  mockSixDispatchedReplies,
  registerCommands,
  requireHandler,
  runArgMenuAction,
  runCommandAndResolveActionsBlock,
  runCommandHandler,
  setAsyncDispatchMock,
} from "./slash.commands.test-harness.js";
import { firstCallPayload, getSlackSlashMocks } from "./slash.test-harness.js";

const {
  dispatchMock,
  deliverSlackSlashRepliesMock,
  recordDeliveredCommandExchangeMock,
  resolveAgentRouteMock,
  turnPlanMock,
} = getSlackSlashMocks();
const { pluginCommandFixtures, skillCommandFixtures } = getSlackCommandFixtures();
type SlashReplies = Parameters<typeof deliverSlackSlashReplies>[0];
type MenuElement = {
  type?: string;
  action_id?: string;
  text?: { text?: string };
  value?: string;
  options?: Array<{ value?: string }>;
  confirm?: { text?: { text?: string } };
};
type MenuPayload = {
  blocks?: Array<{ type: string; elements?: MenuElement[] }>;
};
const menuValue = (command = "usage", value = "tokens") =>
  encodeValue({ command, arg: "mode", value, userId: "U1" });

type DispatchParams = {
  dispatcherOptions: {
    deliver: (payload: { text: string }, info: { kind: "block" | "final" }) => Promise<void>;
  };
};

function expectObjectCall(mock: unknown, fields: object) {
  expect(mock).toHaveBeenCalledWith(expect.objectContaining(fields));
}

describe("Slack native command argument menus", () => {
  let harness: ReturnType<typeof createArgMenusHarness>;
  let argMenuHandler: (args: unknown) => Promise<void>;
  let argMenuOptionsHandler: (args: unknown) => Promise<void>;
  const trackEvent = vi.fn();
  const command = (name: string, testHarness = harness) =>
    requireHandler(testHarness.commands, `/${name}`, `/${name}`);
  const click = (options: Partial<Parameters<typeof runArgMenuAction>[1]> = {}) =>
    runArgMenuAction(argMenuHandler, { action: { value: menuValue() }, ...options });
  const recordedText = () => recordDeliveredCommandExchangeMock.mock.calls.at(-1)?.[0].replyText;
  function registerBlockActions(testHarness: typeof harness) {
    const ctx = Object.assign(testHarness.ctx, {
      resolveSlackSystemEventRoute: async () => ({ agentId: "main", sessionKey: "session:1" }),
    }) as unknown as SlackMonitorContext;
    registerSlackBlockActionHandler({ ctx, handleSlackMessage: vi.fn() });
  }

  async function clickRegisteredMenu(testHarness: typeof harness, action: Record<string, unknown>) {
    using enqueue = vi.spyOn(getSlackRuntime().system, "enqueueSessionEvent");
    const ack = vi.fn().mockResolvedValue(undefined);
    const actionId = String(action.action_id);
    const listeners = [...testHarness.actions].filter(([matcher]) =>
      matcher instanceof RegExp ? matcher.test(actionId) : matcher === actionId,
    );
    await runArgMenuAction(
      async (args) => {
        await Promise.all(listeners.map(([, handler]) => handler({ ...(args as object), ack })));
      },
      { action, message: { ts: "171.222" } },
    );
    expect.soft(ack).toHaveBeenCalledOnce();
    expect.soft(enqueue).not.toHaveBeenCalled();
  }

  async function menu(name: string, testHarness = harness) {
    const { respond } = await runCommandHandler(command(name, testHarness));
    expect(respond).toHaveBeenCalledTimes(1);
    const payload = firstCallPayload(respond, "response") as MenuPayload;
    const actions = (payload.blocks ?? []).filter((block) => block.type === "actions");
    return { respond, payload, actions, element: actions[0]?.elements?.[0] };
  }
  function expectEphemeral() {
    const payload = firstCallPayload(harness.postEphemeral, "postEphemeral");
    expect(payload).toMatchObject({ token: "bot-token", channel: "C1", user: "U1" });
    return payload;
  }
  function expectDelivery(count: number, replies: Array<{ text: string }>) {
    expect(deliverSlackSlashRepliesMock).toHaveBeenCalledTimes(count);
    expect(deliverSlackSlashRepliesMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ replies }),
    );
  }
  async function requestOptions(value: string, user?: { id: string }, existingBlockId?: string) {
    const blockId =
      existingBlockId ??
      (await runCommandAndResolveActionsBlock(command("reportexternal"))).blockId;
    expect(blockId).toContain("openclaw_cmdarg_ext:");
    const ack = vi.fn().mockResolvedValue(undefined);
    trackEvent.mockClear();
    await argMenuOptionsHandler({
      ack,
      body: { user, value, actions: [{ block_id: blockId }] },
    });
    expect(ack).toHaveBeenCalledTimes(1);
    return ack;
  }

  async function selectedDecision(
    testHarness: ReturnType<typeof createArgMenusHarness>,
    name: string,
    text = "",
  ) {
    let selected: PluginCommandCatalogDecision | undefined;
    setAsyncDispatchMock(async ({ replyOptions }) => {
      selected = replyOptions?.[PLUGIN_COMMAND_DISPATCH] as
        | PluginCommandCatalogDecision
        | undefined;
      return { counts: { final: 1, tool: 0, block: 0 } };
    });
    await registerCommands(testHarness.ctx, testHarness.account);
    await runCommandHandler(requireHandler(testHarness.commands, name, name), { text });
    return selected;
  }

  beforeAll(async () => {
    harness = createArgMenusHarness();
    registerBlockActions(harness);
    expect(await registerCommands(harness.ctx, harness.account, trackEvent)).toEqual({
      mode: "native",
    });
    argMenuHandler = requireHandler(harness.actions, /^openclaw_cmdarg/, "arg-menu action");
    argMenuOptionsHandler = requireHandler(harness.options, "openclaw_cmdarg", "arg-menu options");
  });

  beforeEach(() => {
    trackEvent.mockClear();
    harness.postEphemeral.mockClear();
    (harness.ctx as { dispatchReplyFromConfig?: unknown }).dispatchReplyFromConfig = undefined;
  });

  it("delivers native /login block replies before the command finishes", async () => {
    const loginFinished = createDeferred<void>();
    const codeDelivered = createDeferred<void>();
    deliverSlackSlashRepliesMock.mockImplementation(async (params: unknown) => {
      const replies = (params as SlashReplies).replies;
      if (replies.some((reply) => reply.text === "Use code ABCD")) {
        codeDelivered.resolve();
      }
    });
    dispatchMock.mockImplementation(async ({ dispatcherOptions: { deliver } }: DispatchParams) => {
      await deliver({ text: "Use code ABCD" }, { kind: "block" });
      await loginFinished.promise;
      await deliver({ text: "Codex login complete." }, { kind: "final" });
      return { counts: { final: 1, tool: 0, block: 1 } };
    });

    const runPromise = runCommandHandler(command("login"));
    await codeDelivered.promise;
    expectDelivery(1, [{ text: "Use code ABCD" }]);

    loginFinished.resolve();
    await runPromise;
    expectDelivery(2, [{ text: "Codex login complete." }]);
  });

  it("batches non-login block streams with the terminal reply", async () => {
    dispatchMock.mockImplementation(async ({ dispatcherOptions: { deliver } }: DispatchParams) => {
      for (let index = 1; index <= 5; index += 1) {
        await deliver({ text: `progress ${String(index)}` }, { kind: "block" });
      }
      await deliver({ text: "final answer" }, { kind: "final" });
      return { counts: { final: 1, tool: 0, block: 5 } };
    });

    await runCommandHandler(command("agentstatus"));

    expectDelivery(1, [
      ...Array.from({ length: 5 }, (_, i) => ({ text: `progress ${i + 1}` })),
      { text: "final answer" },
    ]);
  });

  it("prefers the configured slash command over native commands", async () => {
    pluginCommandFixtures.specs = [
      { name: "slackplugin", description: "Plugin command", acceptsArgs: false },
    ];
    const configuredHarness = createArgMenusHarness();
    configuredHarness.ctx.slashCommand.enabled = true;
    const registration = await registerCommands(configuredHarness.ctx, configuredHarness.account);

    expect(registration).toEqual({ mode: "single", name: "openclaw" });
    expect(
      [...configuredHarness.commands.keys()].some(
        (matcher) => matcher instanceof RegExp && matcher.test("/openclaw"),
      ),
    ).toBe(true);
    expect(configuredHarness.commands.has("/usage")).toBe(false);
    expect(configuredHarness).toMatchObject({ actions: { size: 0 }, options: { size: 0 } });
  });

  it("executes the exact selected plugin candidate with its native arguments", async () => {
    const execute = vi.fn(async (args?: string) => ({ text: `plugin:${args}` }));
    pluginCommandFixtures.specs = [
      {
        name: "slackplugin",
        description: "Unique plugin command",
        acceptsArgs: true,
        execute,
      },
      { name: "reportlong", description: "Colliding plugin command", acceptsArgs: false },
    ];
    const pluginHarness = createArgMenusHarness();
    const selectedDispatch = await selectedDecision(pluginHarness, "/slackplugin", "now please");
    if (selectedDispatch?.kind !== "plugin") {
      throw new Error("selected plugin dispatch missing");
    }
    await selectedDispatch.execute({
      channel: "slack",
      isAuthorizedSender: true,
      commandBody: "/slackplugin now please",
      config: {},
    });
    expect(execute).toHaveBeenCalledWith("now please");
  });

  it.each([
    ["primary native command", "reportlong", "reportlong", "day", false],
    ["dash/underscore route skill", "foo-bar", "foo_bar", "", true],
  ] as const)(
    "keeps the %s over a colliding plugin",
    async (_label, name, selected, text, skills) => {
      const execute = vi.fn(async () => ({ text: "wrong owner" }));
      pluginCommandFixtures.specs = [
        { name, description: "Colliding plugin", acceptsArgs: false, execute },
      ];
      const config: OpenClawConfig = { commands: { native: true, nativeSkills: skills } };
      const testHarness = createArgMenusHarness(config);
      if (skills) {
        skillCommandFixtures.commands = [
          { name: selected, skillName: "Selected Skill", description: "Selected skill" },
        ];
        (testHarness.account as { config: OpenClawConfig }).config = config;
      }
      expect(await selectedDecision(testHarness, `/${selected}`, text)).toEqual({
        kind: "non-plugin",
      });
      expect(execute).not.toHaveBeenCalled();
    },
  );

  it.each(["config", "parent", "global"])(
    "renders /think choices from the %s model",
    async (source) => {
      const parentKey = source === "global" ? "global" : "agent:main:slack:channel:c1";
      const sessionKey = source === "global" ? "agent:main:main" : `${parentKey}:thread:100`;
      if (source !== "config") {
        const reader = vi
          .spyOn(sessionStore, "getSessionEntryAsync")
          .mockImplementation(async (params) =>
            params.sessionKey === parentKey
              ? {
                  sessionId: "parent",
                  updatedAt: 1,
                  providerOverride: "openai",
                  modelOverride: "gpt-5.6-luna",
                }
              : undefined,
          );
        onTestFinished(() => reader.mockRestore());
        resolveAgentRouteMock.mockReturnValue({
          agentId: "main",
          sessionKey,
          accountId: "acct",
        });
      }
      const testHarness = createArgMenusHarness({
        ...(source === "global" ? { session: { scope: "global" as const } } : {}),
        commands: { native: true, nativeSkills: false },
        agents: {
          defaults: {
            model: { primary: source === "config" ? "openai/gpt-5.6-luna" : "openai/gpt-5.4" },
            models: {
              "openai/gpt-5.6-luna": { agentRuntime: { id: "codex" } },
            },
          },
        },
      });
      await registerCommands(testHarness.ctx, testHarness.account);
      const values = await getCommandArgMenuValues(command("think", testHarness));
      expect(values).toContain("ultra");
    },
  );

  it("offers only the routed agent's allowed /model choices", async () => {
    const sessionEntry = {
      sessionId: "model-menu",
      updatedAt: 1,
      providerOverride: "fixture",
      modelOverride: "allowed",
      authProfileOverride: "profile-1",
      authProfileOverrideSource: "user" as const,
    };
    const reader = vi.spyOn(sessionStore, "getSessionEntryAsync").mockResolvedValue(sessionEntry);
    onTestFinished(() => reader.mockRestore());
    buildPreparedModelsProviderDataMock.mockResolvedValueOnce({
      providers: ["fixture"],
      byProvider: new Map([["fixture", new Set(["allowed", "also-allowed"])]]),
      modelNames: new Map([
        ["fixture/allowed", "Allowed"],
        ["fixture/also-allowed", "Also Allowed"],
      ]),
      modelCatalog: [],
    });
    const testHarness = createArgMenusHarness({
      commands: { native: true, nativeSkills: false },
      agents: {
        defaults: {
          model: "fixture/allowed",
          models: { "fixture/allowed": {}, "fixture/also-allowed": {}, "fixture/embed": {} },
        },
      },
    });
    await registerCommands(testHarness.ctx, testHarness.account);
    await expect(getCommandArgMenuValues(command("model", testHarness))).resolves.toEqual([
      "fixture/allowed",
      "fixture/also-allowed",
    ]);
    expect(buildPreparedModelsProviderDataMock).toHaveBeenCalledWith(expect.anything(), "main", {
      sessionEntry,
    });
  });

  it("keeps large /model menus searchable when one reference exceeds select limits", async () => {
    const longModel = `long-${"x".repeat(160)}`;
    const catalog = [
      ...Array.from({ length: 300 }, (_value, index) => ({
        provider: "fixture",
        id: `model-${String(index + 1).padStart(3, "0")}`,
        name: `Model ${String(index + 1).padStart(3, "0")}`,
      })),
      { provider: "fixture", id: longModel, name: longModel },
    ];
    buildPreparedModelsProviderDataMock.mockResolvedValueOnce({
      providers: ["fixture"],
      byProvider: new Map([["fixture", new Set(catalog.map((entry) => entry.id))]]),
      modelNames: new Map(catalog.map((entry) => [`${entry.provider}/${entry.id}`, entry.name])),
      modelCatalog: [],
    });
    const models = Object.fromEntries(
      catalog.map((entry) => [`${entry.provider}/${entry.id}`, {}]),
    );
    const testHarness = createArgMenusHarness({
      commands: { native: true, nativeSkills: false },
      agents: { defaults: { model: "fixture/model-001", models } },
    });
    registerBlockActions(testHarness);
    await registerCommands(testHarness.ctx, testHarness.account);
    const { payload, blockId } = await runCommandAndResolveActionsBlock(
      command("model", testHarness),
    );
    expect(findFirstActionsBlock(payload)?.elements?.[0]).toMatchObject({
      type: "external_select",
    });
    expect(blockId).toMatch(/^openclaw_cmdarg_ext:[A-Za-z0-9_-]{24}$/);

    const optionsHandler = requireHandler(
      testHarness.options,
      "openclaw_cmdarg",
      "model arg-menu options",
    );
    const deniedAck = vi.fn().mockResolvedValue(undefined);
    await optionsHandler({
      ack: deniedAck,
      body: { user: { id: "U2" }, value: "model-300", actions: [{ block_id: blockId }] },
    });
    expect(deniedAck).toHaveBeenCalledWith({ options: [] });

    const allowedAck = vi.fn().mockResolvedValue(undefined);
    await optionsHandler({
      ack: allowedAck,
      body: { user: { id: "U1" }, value: "model-300", actions: [{ block_id: blockId }] },
    });
    const lateOption = firstCallPayload(allowedAck, "model options ack") as {
      options: Array<{ value: string }>;
    };
    expect(lateOption.options).toHaveLength(1);
    expect(lateOption.options[0]?.value.length).toBeLessThanOrEqual(150);

    const longAck = vi.fn().mockResolvedValue(undefined);
    await optionsHandler({
      ack: longAck,
      body: { user: { id: "U1" }, value: "long-", actions: [{ block_id: blockId }] },
    });
    const longOption = firstCallPayload(longAck, "long model options ack") as {
      options: Array<{ value: string }>;
    };
    expect(longOption.options).toHaveLength(1);
    expect(longOption.options[0]?.value.length).toBeLessThanOrEqual(150);

    await clickRegisteredMenu(testHarness, {
      action_id: "openclaw_cmdarg",
      type: "external_select",
      selected_option: longOption.options[0],
    });
    expectSingleDispatchedSlashBody(`/model fixture/${longModel}`);
  });

  it("falls back to static menus when app.options() throws during registration", async () => {
    const testHarness = createArgMenusHarness();
    const runtimeLog = vi.fn();
    testHarness.ctx.runtime = { log: runtimeLog };
    testHarness.app.options = () => {
      throw new Error("Cannot read properties of undefined (reading 'listeners')");
    };

    await registerCommands(testHarness.ctx, testHarness.account);
    expect(runtimeLog).toHaveBeenCalledOnce();
    expect((await menu("reportexternal", testHarness)).element?.type).toBe("static_select");
  });

  it.each([
    { name: "tools", type: "button" },
    { name: "usage", type: "overflow" },
  ])("renders the $type argument menu for /$name", async ({ name, type }) => {
    const { respond } = await runCommandHandler(command(name));
    const actions = expectArgMenuLayout(respond);
    const element = actions.elements?.[0];
    expect(element).toMatchObject({ type, confirm: expect.anything() });
    expectObjectCall(recordDeliveredCommandExchangeMock, {
      commandText: `/${name}`,
    });
    const text = recordDeliveredCommandExchangeMock.mock.calls[0]?.[0].replyText;
    expect(text).toContain(firstCallPayload(respond, "menu").text);
    expect(text).not.toContain("openclaw_cmdarg");
    if (type === "button") {
      await clickRegisteredMenu(harness, { ...element, type });
      expectSingleDispatchedSlashBody("/tools compact");
    } else {
      expect(text).toContain("tokens");
      expect(element?.action_id).toBe("openclaw_cmdarg");
    }
  });

  it("does not retain an argument menu when Slack rejects delivery", async () => {
    const respond = vi
      .fn()
      .mockRejectedValueOnce(new Error("delivery rejected"))
      .mockResolvedValue(undefined);
    await command("tools")({
      command: createSlashCommand(),
      ack: vi.fn().mockResolvedValue(undefined),
      respond,
    });
    expect(respond).toHaveBeenCalledTimes(2);
    expect(recordDeliveredCommandExchangeMock).not.toHaveBeenCalled();
  });

  it("uses static_select when encoded values fit Slack option limits", async () => {
    const { respond, element: firstElement } = await menu("reportlong");
    expectArgMenuLayout(respond);
    expect(firstElement).toMatchObject({
      type: "static_select",
      action_id: "openclaw_cmdarg",
      confirm: expect.anything(),
    });
    const longOption = firstElement?.options?.find((option) => option.value?.includes("xxx"));
    expect(longOption?.value?.length).toBeGreaterThan(75);
    expect(longOption?.value?.length).toBeLessThanOrEqual(150);
    await click({ action: { selected_option: firstElement?.options?.[0] } });
    expectSingleDispatchedSlashBody("/reportlong day");
  });

  it("truncates button labels when static_select value limit would be exceeded", async () => {
    const { element: firstElement } = await menu("reportlongbutton");
    expect(firstElement).toMatchObject({ type: "button", confirm: expect.anything() });
    expect(firstElement?.text?.text).toHaveLength(75);
    expect(firstElement?.text?.text?.endsWith("…")).toBe(true);
    expect(firstElement?.value?.length).toBeGreaterThan(75);
    expect(recordedText()).toContain(firstElement?.text?.text);
    expect(recordedText()).not.toContain("Long button label ".repeat(8));
  });

  it("caps large button fallback menus to Slack's block limit", async () => {
    const fallbackHarness = createArgMenusHarness();
    fallbackHarness.ctx.runtime = { log: vi.fn() };
    fallbackHarness.app.options = () => {
      throw new Error("external menus unavailable");
    };
    await registerCommands(fallbackHarness.ctx, fallbackHarness.account);
    const { payload, actions: actionBlocks } = await menu("reporthugebutton", fallbackHarness);
    expect(payload.blocks).toHaveLength(50);
    expect(actionBlocks).toHaveLength(47);
    expect(actionBlocks.at(-1)?.elements).toHaveLength(5);
  });

  it("drops fallback buttons whose encoded values exceed Slack's button value limit", async () => {
    const { actions: actionBlocks } = await menu("reporthugevalue");
    expect(actionBlocks).toHaveLength(1);
    expect(actionBlocks[0]?.elements).toHaveLength(1);
    const element = actionBlocks[0]?.elements?.[0];
    expect(element?.text?.text).toBe("Valid");
    expect(element?.value?.length).toBeLessThanOrEqual(2000);
    expect(recordedText()).toContain("Valid");
    expect(recordedText()).not.toContain("Overlong");
  });

  it("escapes only entities in confirm dialog text", async () => {
    const { element } = await menu("unsafeconfirm");
    expect(element?.confirm?.text?.text).toContain(
      "Run */unsafeconfirm* with *mode_*`~&lt;&amp;&gt;* set to this value?",
    );
  });

  it("truncates confirm dialog text when long args force button fallback", async () => {
    const { element } = await menu("longconfirm");
    const confirmText = element?.confirm?.text?.text;
    expect(element?.type).toBe("button");
    expect(confirmText).toHaveLength(300);
    expect(confirmText?.endsWith("…")).toBe(true);
  });

  it("keeps the Enterprise Grid team on deferred argument-menu actions", async () => {
    const enterpriseHarness = createArgMenusHarness(
      { commands: { native: true, nativeSkills: false } },
      {
        installationIdentity: { kind: "enterprise", enterpriseId: "EGRID" },
        teamId: "TGRID1",
      },
    );
    await registerCommands(enterpriseHarness.ctx, enterpriseHarness.account);
    const enterpriseArgMenuHandler = requireHandler(
      enterpriseHarness.actions,
      /^openclaw_cmdarg/,
      "Enterprise arg-menu action",
    );

    await runArgMenuAction(enterpriseArgMenuHandler, {
      action: { value: menuValue("tools", "compact") },
    });

    expectObjectCall(resolveAgentRouteMock, {
      teamId: "TGRID1",
      peer: { kind: "direct", id: "team:TGRID1:user:U1" },
    });
    expect(firstDispatchArg().ctx?.OriginatingTo).toBe("team:TGRID1:user:U1");
  });

  it.each([
    ["threaded Web API", "action", true, { ts: "171.222", thread_ts: "170.111" }, "170.111"],
    ["action response URL", "action", false, { ts: "171.222", thread_ts: "170.111" }, "170.111"],
    ["slash response URL", "slash", false, undefined, undefined],
  ] as const)("preserves the %s reply budget", async (_name, source, webApi, message, threadTs) => {
    mockSixDispatchedReplies();
    const dispatchReplyFromConfig = vi.fn();
    if (source === "slash") {
      (harness.ctx as { dispatchReplyFromConfig?: unknown }).dispatchReplyFromConfig =
        dispatchReplyFromConfig;
    }
    const respond =
      source === "slash"
        ? (await runCommandHandler(command("agentstatus"))).respond
        : await click({ message, includeRespond: !webApi });
    expect(trackEvent).toHaveBeenCalledTimes(1);
    if (webApi) {
      expect(harness.postEphemeral).toHaveBeenCalledTimes(6);
      for (const [payload] of harness.postEphemeral.mock.calls) {
        expect(payload.thread_ts).toBe(threadTs);
      }
    } else {
      expect(respond).toHaveBeenCalledTimes(5);
      expect(harness.postEphemeral).not.toHaveBeenCalled();
    }
    if (source === "slash") {
      expectSingleDispatchedSlashBody("/status");
      expectObjectCall(turnPlanMock, { dispatchReplyFromConfig });
    }
  });

  it("keeps Web API action replies ephemeral and table fallback tokens literal", async () => {
    const tableFallback = "Account\tOwner\nprod\t<@U123> & <!channel>";
    deliverSlackSlashRepliesMock.mockImplementation(async (params: unknown) => {
      const { responseBudget } = params as Required<Pick<SlashReplies, "responseBudget">>;
      await responseBudget.respond({
        text: tableFallback,
        mrkdwn: false,
        response_type: "in_channel",
      });
    });
    dispatchMock.mockImplementation(({ dispatcherOptions: { deliver } }: DispatchParams) => {
      void deliver({ text: "table reply" }, { kind: "final" });
      return { counts: { final: 1, tool: 0, block: 0 } };
    });

    await click({ includeRespond: false });

    expectObjectCall(harness.postEphemeral, { text: tableFallback, mrkdwn: false });
  });

  it("truncates served option labels on a surrogate boundary", async () => {
    const { respond, payload, blockId } = await runCommandAndResolveActionsBlock(
      command("reportexternal"),
    );
    expect(respond).toHaveBeenCalledTimes(1);
    const element = findFirstActionsBlock(payload)?.elements?.[0];
    expect(element).toMatchObject({ type: "external_select", action_id: "openclaw_cmdarg" });
    expect(blockId).toMatch(/^openclaw_cmdarg_ext:[A-Za-z0-9_-]{24}$/);

    const ackOptions = await requestOptions("emojioverflow", { id: "U1" }, blockId);
    expect(trackEvent).toHaveBeenCalledTimes(1);
    const optionsPayload = firstCallPayload(ackOptions, "options ack") as {
      options?: Array<{ text?: { text?: string }; value?: string }>;
    };
    const served = optionsPayload.options ?? [];
    expect(served).toHaveLength(1);
    expect(served[0]?.value?.length).toBeLessThanOrEqual(150);
    const text = served[0]?.text?.text ?? "";
    expect(text.length).toBeGreaterThan(0);
    expect(text.length).toBeLessThanOrEqual(75);
    expect(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text),
    ).toBe(false);
    await runArgMenuAction(argMenuHandler, {
      action: { selected_option: { value: served[0]?.value } },
    });
    expectSingleDispatchedSlashBody("/reportexternal emoji-overflow");
  });

  it("rejects external_select option requests without user identity", async () => {
    expect(await requestOptions("period 1")).toHaveBeenCalledWith({ options: [] });
  });

  it("rejects menu clicks from other users", async () => {
    const respond = await click({ userId: "U2", userName: "Eve" });

    expect(dispatchMock).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith({
      text: "That menu is for another user.",
      response_type: "ephemeral",
    });
  });

  it.each([
    ["a top-level action", undefined, undefined, undefined],
    ["the container's parent thread", "169.999", "170.111", "170.111"],
    ["the message's parent thread", "170.111", undefined, "170.111"],
  ] as const)(
    "keeps %s when respond falls back to postEphemeral",
    async (_label, messageThread, containerThread, threadTs) => {
      await click({
        action: { value: "garbage" },
        message: messageThread ? { ts: "171.222", thread_ts: messageThread } : undefined,
        container: messageThread
          ? { message_ts: "171.222", thread_ts: containerThread }
          : undefined,
        includeRespond: false,
      });

      expect(expectEphemeral().thread_ts).toBe(threadTs);
    },
  );

  it("treats malformed percent-encoding as an invalid button", async () => {
    await click({
      action: { value: "cmdarg|%E0%A4%A|mode|on|U1" },
      includeRespond: false,
    });

    expect(expectEphemeral().text).toBe("Sorry, that button is no longer valid.");
  });
});
