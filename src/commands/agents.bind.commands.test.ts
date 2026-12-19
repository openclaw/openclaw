import { afterAll, assert, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAccountListHelpers } from "../channels/plugins/account-helpers.js";
import type { ChannelPlugin } from "../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveAgentRoute } from "../routing/resolve-route.js";
import { defaultRuntime } from "../runtime.js";
import {
  loadFreshAgentsBindCommandModuleForTest,
  readConfigFileSnapshotMock,
  replaceConfigFileMock,
  resetAgentsBindTestHarness,
  runtime,
  writeConfigFileMock,
} from "./agents.bind.test-support.js";
import { baseConfigSnapshot } from "./test-runtime-config-helpers.js";

const listContributions = vi.hoisted(() => vi.fn(() => ["external-chat"]));
// mock-isolation: Supply synthetic channel contributions without discovering installed plugins.
vi.mock("../plugins/plugin-registry.js", () => ({
  loadPluginManifestRegistryForPluginRegistry: () => ({ diagnostics: [], plugins: [] }),
  listPluginContributionIds: listContributions,
}));
vi.mock("../channels/plugins/index.js", () => ({ getLoadedChannelPlugin: () => undefined }));
type BindingPlugin = Pick<ChannelPlugin, "id" | "meta" | "capabilities" | "config"> & {
  setupContract?: Pick<NonNullable<ChannelPlugin["setupContract"]>, "resolveBindingAccountId">;
};
const telegramAccounts = createAccountListHelpers("telegram", {
  additionalAccountIds: (cfg) =>
    (cfg.bindings ?? []).flatMap(({ match }) =>
      match.channel === "telegram" && match.accountId && match.accountId !== "*"
        ? [match.accountId]
        : [],
    ),
});
vi.mock("../channels/plugins/bundled.js", () => ({
  getBundledChannelSetupPlugin: (channel: string): BindingPlugin | undefined => {
    const id = channel.trim().toLowerCase();
    if (!["telegram", "signal", "whatsapp"].includes(id)) {
      return undefined;
    }
    return {
      id,
      meta: { id, label: id, selectionLabel: id, docsPath: `/channels/${id}`, blurb: "Fixture" },
      capabilities: { chatTypes: ["direct"] },
      config: {
        listAccountIds: (cfg) => {
          if (id === "telegram") {
            return telegramAccounts.listAccountIds(cfg);
          }
          return id === "whatsapp" ? ["default", "biz"] : [];
        },
        resolveAccount: () => ({}),
      },
      ...(id === "signal"
        ? { setupContract: { resolveBindingAccountId: ({ agentId }) => agentId.toLowerCase() } }
        : {}),
    };
  },
}));

let commands: Awaited<ReturnType<typeof loadFreshAgentsBindCommandModuleForTest>>;
type UpdateOptions = Parameters<typeof commands.agentsUpdateBindingsCommand>[1];
const update = (operation: "bind" | "unbind" | "list", options: UpdateOptions) =>
  operation === "list"
    ? commands.agentsBindingsCommand(options)
    : commands.agentsUpdateBindingsCommand(operation, options);
const setConfig = (config: OpenClawConfig) =>
  readConfigFileSnapshotMock.mockResolvedValue({ ...baseConfigSnapshot, config });
const expectWriteOptions = (options: { allowConfigSizeDrop?: boolean }) =>
  expect(replaceConfigFileMock.mock.lastCall?.[0]).toHaveProperty("writeOptions", {
    unsetPaths: [["legacy"]],
    ...options,
  });
const route = (channel: string, accountId?: string, agentId = "main") => ({
  type: "route" as const,
  agentId,
  match: { channel, ...(accountId ? { accountId } : {}) },
});
const conflictConfig: OpenClawConfig = {
  agents: { entries: { ops: { workspace: "/tmp/ops" } } },
  bindings: [route("telegram", "ops")],
};
const json = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
const expectNoCalls = (...mocks: ReturnType<typeof vi.fn>[]) =>
  mocks.forEach((mock) => expect(mock).not.toHaveBeenCalled());
const unknownAgent = (id: string) =>
  `Agent "${id}" not found. Run openclaw agents list to see configured agents.`;
const explicitAgents = { ownership: "explicit" as const, entries: { main: {}, ops: {} } };
const workChannel = { telegram: { defaultAccount: "work", accounts: { work: {} } } };
type Rejection = [Parameters<typeof update>[0], UpdateOptions, string];

describe("agents bind/unbind commands", () => {
  afterAll(() => vi.restoreAllMocks());
  beforeAll(async () => {
    commands = await loadFreshAgentsBindCommandModuleForTest();
  });
  beforeEach(() => {
    json.mockClear();
    resetAgentsBindTestHarness();
    listContributions.mockReset().mockReturnValue(["external-chat"]);
    setConfig({});
  });

  it("lists routing bindings without plugin validation", async () => {
    setConfig({ bindings: [route("matrix"), route("telegram", "work", "ops")] });
    await update("list", {});
    expect(readConfigFileSnapshotMock).toHaveBeenCalledWith({ skipPluginValidation: true });
    expect(runtime.log).toHaveBeenCalledWith(
      "Routing bindings:\n- main <- matrix\n- ops <- telegram accountId=work",
    );
  });

  it("uses the persisted default ops for bind and unbind", async () => {
    const config: OpenClawConfig = {
      agents: { ...explicitAgents, defaults: { systemAgent: { agentId: "ops" } } },
    };
    setConfig(config);
    await update("bind", { bind: ["telegram:work"] });
    const bound = { ...config, bindings: [route("telegram", "work", "ops")] };
    expect(writeConfigFileMock).toHaveBeenLastCalledWith(bound);
    expectWriteOptions({});

    setConfig(bound);
    await update("unbind", { bind: ["telegram:work"] });
    expectWriteOptions({ allowConfigSizeDrop: true });
    expect(writeConfigFileMock).toHaveBeenLastCalledWith({ ...config, bindings: undefined });
    expect(runtime.exit).not.toHaveBeenCalled();
  });

  it("binds and unbinds the only named account when the channel is selected", async () => {
    const config: OpenClawConfig = {
      agents: explicitAgents,
      channels: workChannel,
    };
    setConfig(config);
    await update("bind", { agent: "ops", bind: ["telegram"] });
    const bound = writeConfigFileMock.mock.calls.at(-1)?.[0];
    assert.isDefined(bound);
    expect(
      resolveAgentRoute({
        cfg: bound,
        channel: "telegram",
        accountId: "work",
        defaultAgentId: "main",
      }),
    ).toMatchObject({ agentId: "ops", matchedBy: "binding.account" });

    setConfig(bound);
    await update("unbind", { agent: "ops", bind: ["telegram"] });
    expect(writeConfigFileMock).toHaveBeenLastCalledWith({ ...config, bindings: undefined });
  });

  it.each([
    { name: "alone", keep: undefined },
    { name: "alongside a named route", keep: [route("telegram", "work", "ops")] },
  ])("unbinds the existing bare route $name", async ({ keep }) => {
    const config = { agents: explicitAgents, channels: workChannel };
    setConfig({ ...config, bindings: [...(keep ?? []), route("telegram", undefined, "ops")] });
    await update("unbind", { agent: "ops", bind: ["telegram"] });
    expect(writeConfigFileMock).toHaveBeenCalledExactlyOnceWith({ ...config, bindings: keep });
  });

  it.each([
    { bind: ["telegram"], keep: "explicit" },
    { bind: ["telegram:default"], keep: "bare" },
    { bind: ["telegram", "telegram"], keep: "explicit" },
    { bind: ["telegram:default", "telegram:default"], keep: "bare" },
    { bind: ["telegram", "telegram:default"], keep: "neither" },
    { bind: ["telegram:default", "telegram"], keep: "neither" },
  ])(
    "removes only the requested default form for $bind in both storage orders",
    async ({ bind, keep }) => {
      const bare = route("telegram", undefined, "ops");
      const explicit = route("telegram", "default", "ops");
      const work = route("telegram", "work", "ops");
      const config = { agents: explicitAgents, channels: workChannel };
      const remaining =
        keep === "explicit" ? [explicit, work] : keep === "bare" ? [bare, work] : [work];
      for (const bindings of [
        [bare, explicit, work],
        [explicit, bare, work],
      ]) {
        setConfig({ ...config, bindings });
        await update("unbind", { agent: "ops", bind });
        expect(writeConfigFileMock).toHaveBeenLastCalledWith({ ...config, bindings: remaining });
        writeConfigFileMock.mockClear();
      }
    },
  );

  it("does not upgrade a bare route into a second explicit default", async () => {
    setConfig({
      agents: explicitAgents,
      channels: workChannel,
      bindings: [route("telegram", undefined, "ops"), route("telegram", "default", "ops")],
    });
    await update("bind", { agent: "ops", bind: ["telegram:default"], json: true });
    expect(writeConfigFileMock).not.toHaveBeenCalled();
    expect(json.mock.lastCall?.[0]).toMatchObject({ skipped: ["telegram accountId=default"] });
  });

  it("removes a legacy wildcard inferred from the full inventory without removing other routes", async () => {
    const config = { agents: explicitAgents, channels: workChannel };
    const old = route("telegram", "old");
    const wildcard = route("telegram", "*", "ops");
    setConfig({ ...config, bindings: [old, wildcard] });
    await update("unbind", { agent: "ops", bind: ["telegram"] });
    expect(writeConfigFileMock).toHaveBeenCalledExactlyOnceWith({ ...config, bindings: [old] });
  });

  it.each([
    {
      initial: [],
      bind: ["telegram:default", "telegram"],
      keep: [route("telegram", "default", "ops")],
    },
    {
      initial: [route("telegram", "old"), route("telegram", "*", "ops")],
      bind: ["telegram"],
      keep: [route("telegram", "old"), route("telegram", "*", "ops")],
    },
  ])("removes the newly bound account and preserves $keep", async ({ initial, bind, keep }) => {
    const config = { agents: explicitAgents, channels: workChannel };
    setConfig({ ...config, bindings: initial });
    await update("bind", { agent: "ops", bind });
    const bound = writeConfigFileMock.mock.lastCall?.[0];
    assert.isDefined(bound);
    expect(bound.bindings).toEqual([...keep, route("telegram", "work", "ops")]);
    setConfig(bound);
    await update("unbind", { agent: "ops", bind: ["telegram"] });
    expect(writeConfigFileMock).toHaveBeenLastCalledWith({ ...config, bindings: keep });
  });

  it.each([{ bind: ["telegram:*", "telegram"] }, { bind: ["telegram", "telegram:*"] }])(
    "resolves wildcard and inferred account independently for $bind",
    async ({ bind }) => {
      const config = { agents: explicitAgents, channels: workChannel };
      const old = route("telegram", "old");
      setConfig({
        ...config,
        bindings: [old, route("telegram", "*", "ops"), route("telegram", "work", "ops")],
      });
      await update("unbind", { agent: "ops", bind });
      expect(writeConfigFileMock).toHaveBeenCalledExactlyOnceWith({ ...config, bindings: [old] });
    },
  );

  it.each([
    { keep: [route("telegram", "*", "ops")] },
    { keep: [route("telegram", "old"), route("telegram", "*")] },
    {
      keep: [
        route("telegram", "old"),
        {
          agentId: "ops",
          match: {
            channel: "telegram",
            accountId: "*",
            peer: { kind: "direct" as const, id: "42" },
          },
        },
      ],
    },
  ])(
    "leaves unrelated wildcards intact when removing the sole account with $keep",
    async ({ keep }) => {
      const config = { agents: explicitAgents, channels: workChannel };
      setConfig({ ...config, bindings: [...keep, route("telegram", "work", "ops")] });
      await update("unbind", { agent: "ops", bind: ["telegram"] });
      expect(writeConfigFileMock).toHaveBeenCalledExactlyOnceWith({ ...config, bindings: keep });
    },
  );

  it("ignores another agent's and peer-specific routes when unbinding the sole account", async () => {
    const keep = [
      route("telegram"),
      {
        agentId: "ops",
        match: { channel: "telegram", peer: { kind: "direct" as const, id: "42" } },
      },
    ];
    const config = { agents: explicitAgents, channels: workChannel };
    setConfig({ ...config, bindings: [...keep, route("telegram", "work", "ops")] });
    await update("unbind", { agent: "ops", bind: ["telegram"] });
    expect(writeConfigFileMock).toHaveBeenCalledExactlyOnceWith({ ...config, bindings: keep });
  });

  it.each([
    { channels: { telegram: {} }, expected: route("telegram", undefined, "ops") },
    { channels: workChannel, expected: route("telegram", "work", "ops") },
  ])(
    "ignores a stale route when inferring a binding for $channels",
    async ({ channels, expected }) => {
      const old = route("telegram", "old");
      const config = { agents: explicitAgents, channels, bindings: [old] };
      setConfig(config);
      await update("bind", { agent: "ops", bind: ["telegram"] });
      expect(writeConfigFileMock).toHaveBeenCalledExactlyOnceWith({
        ...config,
        bindings: [old, expected],
      });
      expect(runtime.exit).not.toHaveBeenCalled();
    },
  );

  it.each([{ bind: ["telegram:default", "telegram"] }, { bind: ["telegram", "telegram:default"] }])(
    "keeps an explicit default when undoing $bind over a bare route",
    async ({ bind }) => {
      const config = { agents: explicitAgents, channels: workChannel };
      const explicit = route("telegram", "default", "ops");
      setConfig({ ...config, bindings: [route("telegram", undefined, "ops")] });
      await update("bind", { agent: "ops", bind, json: true });
      const bound = writeConfigFileMock.mock.lastCall?.[0];
      assert.isDefined(bound);
      expect(bound.bindings).toEqual([explicit, route("telegram", "work", "ops")]);
      expect(json.mock.lastCall?.[0]).toMatchObject({
        updated: ["telegram accountId=default"],
        added: ["telegram accountId=work"],
      });
      setConfig(bound);
      await update("unbind", { agent: "ops", bind: ["telegram"] });
      expect(writeConfigFileMock).toHaveBeenLastCalledWith({ ...config, bindings: [explicit] });
    },
  );

  it("undoes a default-only bind without deleting a legacy wildcard", async () => {
    const config = {
      agents: explicitAgents,
      channels: { telegram: { accounts: { default: {} } } },
      bindings: [route("telegram", "old"), route("telegram", "*", "ops")],
    };
    setConfig(config);
    await update("bind", { agent: "ops", bind: ["telegram"] });
    const bound = writeConfigFileMock.mock.lastCall?.[0];
    assert.isDefined(bound);
    expect(bound.bindings).toEqual([...config.bindings, route("telegram", undefined, "ops")]);
    setConfig(bound);
    await update("unbind", { agent: "ops", bind: ["telegram"] });
    expect(writeConfigFileMock).toHaveBeenLastCalledWith(config);
  });

  it("prefers a stored explicit default to a legacy wildcard on a default-only channel", async () => {
    const keep = [route("telegram", "old"), route("telegram", "*", "ops")];
    const config = {
      agents: explicitAgents,
      channels: { telegram: { accounts: { default: {} } } },
    };
    setConfig({ ...config, bindings: [...keep, route("telegram", "default", "ops")] });
    await update("unbind", { agent: "ops", bind: ["telegram"] });
    expect(writeConfigFileMock).toHaveBeenCalledExactlyOnceWith({ ...config, bindings: keep });
  });

  it("matches channel case-insensitively for bind conflicts and unbind removal (gh-184636)", async () => {
    const config = {
      agents: explicitAgents,
      bindings: [{ ...route("telegram", "default", "ops"), match: { channel: "Telegram" } }],
    };
    setConfig(config);

    await update("bind", { agent: "main", bind: ["telegram:default"], json: true });
    expect(runtime.exit).toHaveBeenCalledWith(1);
    expect(writeConfigFileMock).not.toHaveBeenCalled();

    setConfig({
      agents: explicitAgents,
      bindings: [{ ...route("telegram", "default", "ops"), match: { channel: "Telegram" } }],
    });
    await update("unbind", { agent: "ops", bind: ["telegram:default"] });
    const written = writeConfigFileMock.mock.calls.at(-1)?.[0];
    assert.isDefined(written);
    expect(written.bindings ?? []).toEqual([]);
  });

  it("matches normalized account identities for conflicts, repeats, and removal", async () => {
    const config = { agents: explicitAgents, bindings: [route("telegram", "Work", "ops")] };
    setConfig(config);
    await update("bind", { agent: "main", bind: ["telegram:work"], json: true });
    expect(writeConfigFileMock).not.toHaveBeenCalled();
    expect(runtime.exit).toHaveBeenCalledWith(1);
    expect(json.mock.lastCall).toEqual([
      expect.objectContaining({ conflicts: ["telegram accountId=work (agent=ops)"] }),
      2,
    ]);

    await update("bind", { agent: "ops", bind: ["telegram:WORK"] });
    expect(writeConfigFileMock).not.toHaveBeenCalled();
    await update("unbind", { agent: "ops", bind: ["telegram:work"] });
    expect(writeConfigFileMock).toHaveBeenLastCalledWith({ ...config, bindings: undefined });
  });

  it("binds a mixed batch using one manifest inventory per invocation", async () => {
    await update("bind", {
      bind: [
        "telegram",
        "telegram:*",
        "whatsapp",
        "signal",
        "external-chat:work",
        "external-chat:home",
      ],
    });
    expect(writeConfigFileMock).toHaveBeenCalledExactlyOnceWith({
      bindings: [
        route("telegram"),
        route("telegram", "*"),
        route("whatsapp", "*"),
        route("signal", "main"),
        route("external-chat", "work"),
        route("external-chat", "home"),
      ],
    });
    expect(listContributions).toHaveBeenCalledOnce();
    expect(runtime.exit).not.toHaveBeenCalled();
    listContributions.mockReturnValueOnce([]);
    await expect(update("bind", { bind: ["external-chat:next"] })).rejects.toMatchObject({
      message: expect.stringContaining('Unknown channel "external-chat"'),
    });
    expect(listContributions).toHaveBeenCalledTimes(2);
  });

  it.each<Rejection>([
    ["bind", { agent: "агент✨", bind: ["telegram"] }, unknownAgent("агент✨")],
    ["list", { agent: "ghost" }, unknownAgent("ghost")],
    ["bind", {}, "Provide at least one --bind <channel[:accountId]>."],
    [
      "bind",
      { bind: ["telegram:", "telegram:work:extra", "definitely-not-a-channel"] },
      [
        'Invalid binding "telegram:". Account id is empty. Use <channel>:<account>, for example telegram:default.',
        'Invalid binding "telegram:work:extra". Account id cannot contain ":". Use <channel>:<account>, for example telegram:default.',
        'Unknown channel "definitely-not-a-channel". Run `openclaw channels list --all` to see configured and installable channels.',
      ].join("\n"),
    ],
    ["unbind", { all: true, bind: ["telegram"] }, "Use either --all or --bind, not both."],
  ])("rejects %s %j before mutation", async (command, input, message) => {
    const options = { ...input, json: true };
    await expect(update(command, options)).rejects.toMatchObject({
      name: "ExpectedCliError",
      message,
      humanOutput: message,
      machineOutput: message,
    });
    expectNoCalls(runtime.error, runtime.exit, writeConfigFileMock);
  });

  it("rejects an unusable account ID without unbinding the default or other requested routes", async () => {
    setConfig({ bindings: [route("telegram", "default"), route("telegram", "help")] });

    await expect(
      update("unbind", { bind: ["telegram:help", "telegram:客服"], json: true }),
    ).rejects.toMatchObject({
      name: "ExpectedCliError",
      message: expect.stringContaining('Invalid binding "telegram:客服"'),
    });
    expectNoCalls(writeConfigFileMock);
  });

  it("unbinds all routes for one agent while preserving the others", async () => {
    setConfig({ ...conflictConfig, bindings: [route("matrix"), route("telegram", "work", "ops")] });
    await update("unbind", { agent: "ops", all: true });
    expectWriteOptions({ allowConfigSizeDrop: true });
    const remaining = { ...conflictConfig, bindings: [route("matrix")] };
    expect(writeConfigFileMock).toHaveBeenCalledExactlyOnceWith(remaining);
    expect(runtime.exit).not.toHaveBeenCalled();
  });

  it("reports empty unbind-all as JSON without writes or text logs", async () => {
    await update("unbind", { agent: "main", all: true, json: true });
    expectNoCalls(writeConfigFileMock, runtime.log, runtime.exit);
    expect(json.mock.calls).toEqual([
      [{ agentId: "main", removed: [], missing: [], conflicts: [] }, 2],
    ]);
  });

  it("reports human unbind ownership conflicts without writing", async () => {
    setConfig(conflictConfig);
    await update("unbind", { agent: "ops", bind: ["telegram:ops"] });
    expect(writeConfigFileMock).not.toHaveBeenCalled();
    expect(runtime.error).toHaveBeenCalledWith("Bindings are owned by another agent:");
    expect(runtime.exit).toHaveBeenCalledWith(1);
  });
});
