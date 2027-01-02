import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChannelPluginCatalogEntry } from "../channels/plugins/catalog.js";
import {
  deleteAccountFromConfigSection,
  setAccountEnabledInConfigSection,
} from "../channels/plugins/config-helpers.js";
import type { ChannelPlugin } from "../channels/plugins/types.plugin.js";
import type { OpenClawConfig } from "../config/config.js";
import { createScopedChannelConfigAdapter } from "../plugin-sdk/channel-config-helpers.js";
import { createPluginCache, withPluginCache } from "../plugins/plugin-cache.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { createChannelTestPluginBase, createTestRegistry } from "../test-utils/channel-plugins.js";
import {
  ensureChannelSetupPluginInstalled,
  loadChannelSetupPluginRegistrySnapshotForChannel,
} from "./channel-setup/plugin-install.js";
import { configMocks, offsetMocks } from "./channels.mock-harness.js";
import {
  createExternalChatCatalogEntry,
  createExternalChatDeletePlugin,
} from "./channels.plugin-install.test-helpers.js";
import { createTestConfigSnapshot, createTestRuntime } from "./test-runtime-config-helpers.js";

let channelsRemoveCommand: typeof import("./channels/remove.js").channelsRemoveCommand;

const catalogMocks = vi.hoisted(() => ({
  listChannelPluginCatalogEntries: vi.fn((): ChannelPluginCatalogEntry[] => []),
}));

const registryRefreshMocks = vi.hoisted(() => ({
  refreshPluginRegistryAfterConfigMutation: vi.fn(async () => undefined),
}));

const gatewayMocks = vi.hoisted(() => ({
  callGateway: vi.fn(async () => ({ stopped: true })),
}));

vi.mock("../channels/plugins/catalog.js", async () => {
  const actual = await vi.importActual<typeof import("../channels/plugins/catalog.js")>(
    "../channels/plugins/catalog.js",
  );
  return {
    ...actual,
    listRawChannelPluginCatalogEntries: catalogMocks.listChannelPluginCatalogEntries,
  };
});

vi.mock("../channels/plugins/bundled.js", async () => {
  const actual = await vi.importActual<typeof import("../channels/plugins/bundled.js")>(
    "../channels/plugins/bundled.js",
  );
  return {
    ...actual,
    getBundledChannelPlugin: vi.fn(() => undefined),
  };
});

vi.mock("./channel-setup/plugin-install.js", async () => {
  const actual = await vi.importActual<typeof import("./channel-setup/plugin-install.js")>(
    "./channel-setup/plugin-install.js",
  );
  const { createMockChannelSetupPluginInstallModule } =
    await import("./channels.plugin-install.test-helpers.js");
  return createMockChannelSetupPluginInstallModule(actual);
});

vi.mock("../plugins/registry-refresh.js", () => registryRefreshMocks);

vi.mock("../gateway/call.js", () => ({
  callGateway: gatewayMocks.callGateway,
}));

const prompterMocks = vi.hoisted(() => ({
  intro: vi.fn(),
  select: vi.fn(),
  outro: vi.fn(),
  confirm: vi.fn(async () => true),
}));

vi.mock("../wizard/clack-prompter.js", () => ({
  createClackPrompter: () => prompterMocks,
}));

const terminalMocks = vi.hoisted(() => ({ isTerminalInteractive: vi.fn(() => true) }));

vi.mock("../cli/terminal-interactivity.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cli/terminal-interactivity.js")>()),
  isTerminalInteractive: terminalMocks.isTerminalInteractive,
}));

const runtime = createTestRuntime();

function firstWrittenChannelsConfig() {
  return configMocks.writeConfigFile.mock.calls[0]?.[0] as
    | { channels?: Record<string, unknown> }
    | undefined;
}

function mockInstalledPlugin(plugin: ChannelPlugin) {
  vi.mocked(loadChannelSetupPluginRegistrySnapshotForChannel).mockResolvedValue(
    createTestRegistry([{ pluginId: "@vendor/external-chat-plugin", plugin, source: "test" }]),
  );
}

describe("channelsRemoveCommand", () => {
  beforeAll(async () => {
    ({ channelsRemoveCommand } = await import("./channels/remove.js"));
  });

  beforeEach(() => {
    resetPluginRuntimeStateForTest();
    configMocks.readConfigFileSnapshot.mockClear();
    configMocks.readConfigFileSnapshot.mockResolvedValue(
      createTestConfigSnapshot({
        channels: {
          "external-chat": {
            enabled: true,
            token: "token-1",
          },
        },
      }),
    );
    configMocks.writeConfigFile.mockClear();
    configMocks.replaceConfigFile
      .mockReset()
      .mockImplementation(async (params: { sourceConfig: unknown }) => {
        await configMocks.writeConfigFile(params.sourceConfig);
      });
    runtime.log.mockClear();
    runtime.error.mockClear();
    runtime.exit.mockClear();
    catalogMocks.listChannelPluginCatalogEntries.mockClear();
    catalogMocks.listChannelPluginCatalogEntries.mockReturnValue([
      createExternalChatCatalogEntry(),
    ]);
    vi.mocked(ensureChannelSetupPluginInstalled).mockClear();
    vi.mocked(ensureChannelSetupPluginInstalled).mockImplementation(async ({ cfg }) => ({
      cfg,
      installed: true,
      status: "installed",
    }));
    vi.mocked(loadChannelSetupPluginRegistrySnapshotForChannel).mockClear();
    vi.mocked(loadChannelSetupPluginRegistrySnapshotForChannel).mockResolvedValue(
      createTestRegistry(),
    );
    registryRefreshMocks.refreshPluginRegistryAfterConfigMutation.mockClear();
    gatewayMocks.callGateway.mockClear();
    prompterMocks.select.mockReset();
    prompterMocks.outro.mockClear();
    prompterMocks.confirm.mockClear();
    terminalMocks.isTerminalInteractive.mockReset().mockReturnValue(true);
    gatewayMocks.callGateway.mockResolvedValue({ stopped: true });
    setActivePluginRegistry(createTestRegistry());
  });

  it.each([false, true])(
    "skips empty removal pickers (channel present: %s)",
    async (hasChannel) => {
      configMocks.readConfigFileSnapshot.mockResolvedValue(createTestConfigSnapshot({}));
      if (hasChannel) {
        const plugin = createExternalChatDeletePlugin();
        plugin.config.listAccountIds = () => [];
        setActivePluginRegistry(
          createTestRegistry([{ pluginId: plugin.id, plugin, source: "test" }]),
        );
        prompterMocks.select.mockResolvedValueOnce(plugin.id);
      }

      vi.stubEnv("OPENCLAW_PROFILE", "default");
      await channelsRemoveCommand({}, runtime, { hasFlags: false });

      expect(prompterMocks.select).toHaveBeenCalledTimes(hasChannel ? 1 : 0);
      expect(prompterMocks.outro).toHaveBeenCalledWith(
        expect.stringContaining(hasChannel ? "No accounts available" : "No channels available"),
      );
      expect(prompterMocks.outro).toHaveBeenCalledWith(
        expect.stringContaining("openclaw --profile default channels list"),
      );
      expect(prompterMocks.confirm).not.toHaveBeenCalled();
      expect(gatewayMocks.callGateway).not.toHaveBeenCalled();
      expect(configMocks.writeConfigFile).not.toHaveBeenCalled();
    },
  );

  it("asks users to add an external channel plugin before removing its account", async () => {
    configMocks.readConfigFileSnapshot.mockResolvedValue(
      createTestConfigSnapshot({
        agents: {
          ownership: "explicit",
          entries: {
            research: { workspace: "/tmp/research-workspace" },
            ops: { workspace: "/tmp/ops-workspace" },
          },
        },
        channels: {
          "external-chat": {
            enabled: true,
            token: "token-1",
          },
        },
      }),
    );

    await channelsRemoveCommand(
      {
        channel: "external-chat",
        agent: "ops",
        account: "default",
        delete: true,
      },
      runtime,
      { hasFlags: true },
    );

    expect(ensureChannelSetupPluginInstalled).not.toHaveBeenCalled();
    expect(loadChannelSetupPluginRegistrySnapshotForChannel).toHaveBeenCalledTimes(1);
    expect(loadChannelSetupPluginRegistrySnapshotForChannel).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceDir: "/tmp/ops-workspace" }),
    );
    expect(configMocks.writeConfigFile).not.toHaveBeenCalled();
    expect(runtime.error).toHaveBeenCalledWith(
      'Channel plugin "external-chat" is not installed. Run openclaw channels add --channel external-chat first.',
    );
    expect(runtime.exit).toHaveBeenCalledWith(1);
  });

  it("cleans up telegram update offset when deleting a telegram account", async () => {
    offsetMocks.deleteTelegramUpdateOffset.mockClear();
    const plugin = {
      ...createChannelTestPluginBase({ id: "telegram", label: "Telegram" }),
      config: createScopedChannelConfigAdapter({
        sectionKey: "telegram",
        listAccountIds: (cfg) => Object.keys(cfg.channels?.telegram?.accounts ?? { default: {} }),
        resolveAccount: (cfg, accountId) =>
          cfg.channels?.telegram?.accounts?.[accountId ?? "default"] ?? cfg.channels?.telegram,
        defaultAccountId: () => "default",
        clearBaseFields: ["botToken", "name", "dmPolicy", "allowFrom", "groupPolicy", "streaming"],
        resolveAllowFrom: () => [],
        formatAllowFrom: (allowFrom) => allowFrom.map(String),
      }),
      lifecycle: {
        onAccountRemoved: async ({ accountId }: { accountId: string }) => {
          await offsetMocks.deleteTelegramUpdateOffset({ accountId });
        },
      },
    };
    setActivePluginRegistry(createTestRegistry([{ pluginId: "telegram", plugin, source: "test" }]));
    configMocks.readConfigFileSnapshot.mockResolvedValue(
      createTestConfigSnapshot({ channels: { telegram: { botToken: "123:abc", enabled: true } } }),
    );

    await channelsRemoveCommand(
      { channel: "telegram", account: "default", delete: true },
      runtime,
      { hasFlags: true },
    );

    expect(offsetMocks.deleteTelegramUpdateOffset).toHaveBeenCalledWith({ accountId: "default" });
  });

  it("rejects an unknown channel before asking for confirmation", async () => {
    await channelsRemoveCommand({ channel: "nope" }, runtime, { hasFlags: true });
    expect(prompterMocks.confirm).not.toHaveBeenCalled();
    expectNoRemoval('Unknown channel "nope"');
  });

  it("keeps omitted removal on literal default when the plugin selects another default", async () => {
    const plugin = createExternalChatDeletePlugin();
    const defaultAccountId = vi.fn(() => "work");
    plugin.config.defaultAccountId = defaultAccountId;
    mockInstalledPlugin(plugin);
    terminalMocks.isTerminalInteractive.mockReturnValue(false);

    await channelsRemoveCommand({ channel: "external-chat", delete: true }, runtime, {
      hasFlags: true,
    });

    expect(prompterMocks.confirm).not.toHaveBeenCalled();
    expect(plugin.config.deleteAccount).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: "default" }),
    );
    expect(defaultAccountId).not.toHaveBeenCalled();
    expect(firstWrittenChannelsConfig()?.channels?.["external-chat"]).toBeUndefined();
    expect(runtime.log).toHaveBeenCalledWith('Deleted external-chat account "default".');
  });

  function installWorkAccountChannel() {
    configMocks.readConfigFileSnapshot.mockResolvedValue(
      createTestConfigSnapshot({
        channels: {
          "external-chat": {
            enabled: true,
            accounts: { work: { enabled: true, token: "token-1" } },
          },
        },
      }),
    );
    const sectionKey = "external-chat";
    const scopedPlugin: ChannelPlugin = {
      ...createExternalChatDeletePlugin(),
      config: {
        listAccountIds: (cfg: OpenClawConfig) => {
          const accounts = (cfg.channels?.[sectionKey] as { accounts?: Record<string, unknown> })
            ?.accounts;
          const ids = accounts ? Object.keys(accounts) : [];
          return ids.length ? ids : ["default"];
        },
        resolveAccount: () => ({}),
        deleteAccount: vi.fn((params: { cfg: OpenClawConfig; accountId: string }) =>
          deleteAccountFromConfigSection({ ...params, sectionKey }),
        ),
        setAccountEnabled: vi.fn(
          (params: { cfg: OpenClawConfig; accountId: string; enabled: boolean }) =>
            setAccountEnabledInConfigSection({ ...params, sectionKey, allowTopLevel: true }),
        ),
      },
    };
    mockInstalledPlugin(scopedPlugin);
    return scopedPlugin;
  }

  it.each([
    { deleteConfig: true, action: "delete", allowConfigSizeDrop: true },
    { deleteConfig: false, action: "disable", allowConfigSizeDrop: undefined },
  ])(
    "allows an intentional size drop only when $action removes config",
    async ({ deleteConfig, allowConfigSizeDrop }) => {
      installWorkAccountChannel();

      await channelsRemoveCommand(
        { channel: "external-chat", account: "work", delete: deleteConfig },
        runtime,
        { hasFlags: true },
      );

      const writeOptions = configMocks.replaceConfigFile.mock.lastCall?.[0].writeOptions as
        | { allowConfigSizeDrop?: boolean }
        | undefined;
      expect(writeOptions?.allowConfigSizeDrop).toBe(allowConfigSizeDrop);
    },
  );

  function expectNoRemoval(message: string) {
    expect(gatewayMocks.callGateway).not.toHaveBeenCalled();
    expect(configMocks.writeConfigFile).not.toHaveBeenCalled();
    expect(runtime.log).not.toHaveBeenCalled();
    expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining(message));
    expect(runtime.exit).toHaveBeenCalledWith(1);
  }

  it.each([
    { deleteConfig: true, label: "delete" },
    { deleteConfig: false, label: "disable" },
  ])("rejects an unknown --account before $label mutates config", async ({ deleteConfig }) => {
    const plugin = installWorkAccountChannel();
    const onAccountRemoved = vi.fn();
    const onAccountConfigChanged = vi.fn();
    plugin.lifecycle = { onAccountRemoved, onAccountConfigChanged };
    plugin.gateway = { startAccount: vi.fn() };

    await channelsRemoveCommand(
      { channel: "external-chat", account: "ghost", delete: deleteConfig },
      runtime,
      { hasFlags: true },
    );

    expectNoRemoval('external-chat has no account "ghost" to remove.');
    expect(plugin.config.deleteAccount).not.toHaveBeenCalled();
    expect(plugin.config.setAccountEnabled).not.toHaveBeenCalled();
    expect(onAccountRemoved).not.toHaveBeenCalled();
    expect(onAccountConfigChanged).not.toHaveBeenCalled();
  });

  it("disables a listed default without authored config and runs its lifecycle hook", async () => {
    const plugin = installWorkAccountChannel();
    plugin.config.listAccountIds = () => ["default", "work"];
    const onAccountConfigChanged = vi.fn();
    plugin.lifecycle = { onAccountConfigChanged };

    vi.stubEnv("OPENCLAW_PROFILE", "default");
    terminalMocks.isTerminalInteractive.mockReturnValue(false);
    prompterMocks.intro.mockClear();
    await channelsRemoveCommand({ agent: "main" }, runtime, { hasFlags: false });
    expect(prompterMocks.intro).not.toHaveBeenCalled();
    expect(prompterMocks.select).not.toHaveBeenCalled();
    expect(gatewayMocks.callGateway).not.toHaveBeenCalled();
    expect(configMocks.writeConfigFile).not.toHaveBeenCalled();
    expect(runtime.exit).toHaveBeenCalledWith(1);
    const wizardRefusal = runtime.error.mock.calls[0]?.[0];
    expect(wizardRefusal).toContain("requires a TTY");
    expect(wizardRefusal).toContain("openclaw --profile default channels list");
    expect(wizardRefusal).toContain(
      "openclaw --profile default channels remove --agent main --channel <id> --account <id>",
    );
    expect(wizardRefusal).toContain("interactive terminal");
    expect(wizardRefusal).toContain("--delete");

    runtime.error.mockClear();
    runtime.exit.mockClear();
    await channelsRemoveCommand({ channel: "external-chat", agent: "main" }, runtime, {
      hasFlags: true,
    });
    expect(prompterMocks.confirm).not.toHaveBeenCalled();
    expect(plugin.config.setAccountEnabled).not.toHaveBeenCalled();
    expect(configMocks.writeConfigFile).not.toHaveBeenCalled();
    expect(runtime.exit).toHaveBeenCalledWith(1);
    const refusal = runtime.error.mock.calls[0]?.[0];
    expect(refusal).toContain("needs a TTY to confirm");
    expect(refusal).toContain(
      "openclaw --profile default channels remove --agent main --channel external-chat --account default",
    );
    expect(refusal).toContain("interactive terminal");
    expect(refusal).toContain("--delete");
    expect(refusal).not.toContain("config set channels.");

    terminalMocks.isTerminalInteractive.mockReturnValue(true);
    runtime.error.mockClear();
    runtime.exit.mockClear();
    await channelsRemoveCommand({ channel: "external-chat" }, runtime, { hasFlags: true });

    expect(firstWrittenChannelsConfig()?.channels?.["external-chat"]).toEqual({
      enabled: true,
      accounts: {
        work: { enabled: true, token: "token-1" },
        default: { enabled: false },
      },
    });
    expect(onAccountConfigChanged).toHaveBeenCalledExactlyOnceWith({
      prevCfg: {
        channels: {
          "external-chat": {
            enabled: true,
            accounts: { work: { enabled: true, token: "token-1" } },
          },
        },
      },
      nextCfg: firstWrittenChannelsConfig(),
      accountId: "default",
      runtime,
    });
    expect(runtime.log).toHaveBeenCalledWith('Disabled external-chat account "default".');
    expect(runtime.error).not.toHaveBeenCalled();
  });

  it("points a no-agent non-TTY retry at an explicit agent when the profile requires one", async () => {
    configMocks.readConfigFileSnapshot.mockResolvedValue(
      createTestConfigSnapshot({
        agents: {
          ownership: "explicit",
          entries: { ops: {}, research: {} },
        },
        channels: { telegram: { botToken: "123:abc", enabled: true } },
      }),
    );

    vi.stubEnv("OPENCLAW_PROFILE", "default");
    terminalMocks.isTerminalInteractive.mockReturnValue(false);
    prompterMocks.intro.mockClear();
    await channelsRemoveCommand({}, runtime, { hasFlags: false });

    expect(prompterMocks.intro).not.toHaveBeenCalled();
    expect(runtime.exit).toHaveBeenCalledWith(1);
    const wizardRefusal = runtime.error.mock.calls[0]?.[0];
    expect(wizardRefusal).toContain("requires a TTY");
    expect(wizardRefusal).toContain(
      "openclaw --profile default channels remove --agent <id> --channel <id> --account <id>",
    );
    expect(wizardRefusal).toContain("openclaw --profile default agents list");
    expect(wizardRefusal).toContain("several explicit agents and no system agent");
    expect(wizardRefusal).toContain("installed only in another agent's workspace");

    runtime.error.mockClear();
    runtime.exit.mockClear();
    await channelsRemoveCommand({ agent: "ops" }, runtime, { hasFlags: false });
    const agentRefusal = runtime.error.mock.calls[0]?.[0];
    expect(agentRefusal).toContain(
      "openclaw --profile default channels remove --agent ops --channel <id> --account <id>",
    );
    expect(agentRefusal).not.toContain("--agent <id>");
    expect(agentRefusal).not.toContain("several explicit agents and no system agent");
    expect(agentRefusal).toContain("installed only in another agent's workspace");

    runtime.error.mockClear();
    runtime.exit.mockClear();
    await channelsRemoveCommand({ agent: "" }, runtime, { hasFlags: false });
    const blankRefusal = runtime.error.mock.calls[0]?.[0];
    expect(blankRefusal).toContain("channels remove --agent <id> --channel <id> --account <id>");
    expect(blankRefusal).toContain("openclaw --profile default agents list");

    runtime.error.mockClear();
    runtime.exit.mockClear();
    await channelsRemoveCommand({ agent: "oops" }, runtime, { hasFlags: false });
    const unknownRefusal = runtime.error.mock.calls[0]?.[0];
    expect(unknownRefusal).toContain("channels remove --agent <id> --channel <id> --account <id>");
    expect(unknownRefusal).toContain("openclaw --profile default agents list");
    expect(unknownRefusal).not.toContain("--agent oops");

    runtime.error.mockClear();
    runtime.exit.mockClear();
    await channelsRemoveCommand({ agent: "oops\nEVIL" }, runtime, { hasFlags: false });
    const controlRefusal = runtime.error.mock.calls[0]?.[0];
    expect(controlRefusal).toContain('"oops\\nEVIL" is not a configured agent');
    expect(controlRefusal).not.toContain("\n");
  });

  it("does not fall back to `main` for an unrepresentable --agent when main is in the roster", async () => {
    configMocks.readConfigFileSnapshot.mockResolvedValue(
      createTestConfigSnapshot({
        agents: {
          ownership: "explicit",
          entries: { main: {}, ops: {} },
        },
        channels: { telegram: { botToken: "123:abc", enabled: true } },
      }),
    );

    vi.stubEnv("OPENCLAW_PROFILE", "default");
    terminalMocks.isTerminalInteractive.mockReturnValue(false);
    prompterMocks.intro.mockClear();
    await channelsRemoveCommand({ agent: "???" }, runtime, { hasFlags: false });

    expect(runtime.exit).toHaveBeenCalledWith(1);
    const refusal = runtime.error.mock.calls[0]?.[0];
    expect(refusal).toContain("channels remove --agent <id> --channel <id> --account <id>");
    expect(refusal).toContain('"???" is not a configured agent');
    expect(refusal).not.toContain("--agent main");
  });

  it("qualifies the list hint when the system agent differs from the removal agent", async () => {
    configMocks.readConfigFileSnapshot.mockResolvedValue(
      createTestConfigSnapshot({
        agents: {
          ownership: "explicit",
          defaults: { systemAgent: { agentId: "research" } },
          entries: { ops: {}, research: {} },
        },
        channels: { telegram: { botToken: "123:abc", enabled: true } },
      }),
    );

    vi.stubEnv("OPENCLAW_PROFILE", "default");
    terminalMocks.isTerminalInteractive.mockReturnValue(false);
    prompterMocks.intro.mockClear();
    await channelsRemoveCommand({ agent: "ops" }, runtime, { hasFlags: false });

    const refusal = runtime.error.mock.calls[0]?.[0];
    expect(refusal).toContain(
      "openclaw --profile default channels remove --agent ops --channel <id> --account <id>",
    );
    expect(refusal).toContain("installed only in another agent's workspace");

    runtime.error.mockClear();
    runtime.exit.mockClear();
    await channelsRemoveCommand({ agent: "oops" }, runtime, { hasFlags: false });
    const unknownRefusal = runtime.error.mock.calls[0]?.[0];
    expect(unknownRefusal).toContain("openclaw --profile default channels remove --agent <id>");
    expect(unknownRefusal).not.toContain("--agent oops");
    expect(unknownRefusal).not.toContain("--agent research");

    runtime.error.mockClear();
    runtime.exit.mockClear();
    await channelsRemoveCommand({ agent: "" }, runtime, { hasFlags: false });
    const blankRefusal = runtime.error.mock.calls[0]?.[0];
    expect(blankRefusal).toContain(
      "openclaw --profile default channels remove --agent <id> --channel <id> --account <id>",
    );
    expect(blankRefusal).toContain("--agent must not be blank");
    expect(blankRefusal).not.toContain("--agent research");

    runtime.error.mockClear();
    runtime.exit.mockClear();
    await channelsRemoveCommand({}, runtime, { hasFlags: false });
    const bareRefusal = runtime.error.mock.calls[0]?.[0];
    expect(bareRefusal).toContain(
      "openclaw --profile default channels remove --channel <id> --account <id>",
    );
    expect(bareRefusal).toContain("openclaw --profile default channels list to find");
    expect(bareRefusal).not.toContain("installed only in another agent's workspace");
  });

  it("refuses a fresh no-op deletion result before runtime, lifecycle, or config effects", async () => {
    const plugin = installWorkAccountChannel();
    plugin.config.listAccountIds = () => ["default"];
    plugin.config.deleteAccount = vi.fn(() => ({ channels: undefined }));
    plugin.gateway = { startAccount: vi.fn() };
    const onAccountRemoved = vi.fn();
    plugin.lifecycle = { onAccountRemoved };
    configMocks.readConfigFileSnapshot.mockResolvedValue(createTestConfigSnapshot({}));

    await channelsRemoveCommand({ channel: "external-chat", delete: true }, runtime, {
      hasFlags: true,
    });

    expect(plugin.config.deleteAccount).toHaveBeenCalledExactlyOnceWith({
      cfg: {},
      accountId: "default",
    });
    expectNoRemoval('external-chat account "default" has no configuration to delete.');
    expect(onAccountRemoved).not.toHaveBeenCalled();
  });

  it("rejects an omitted --account when the channel has no default account", async () => {
    installWorkAccountChannel();

    await channelsRemoveCommand({ channel: "external-chat" }, runtime, { hasFlags: true });

    expectNoRemoval("external-chat has no default account to remove.");
    expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("Known accounts: work."));
  });

  it("normalizes a listed deletion before stopping runtime, running lifecycle, and persisting", async () => {
    const callOrder: string[] = [];
    const cfg = {
      channels: {
        "external-chat": {
          accounts: {
            default: { token: "default-token" },
            work: { token: "work-token" },
          },
        },
      },
    };
    const plugin = installWorkAccountChannel();
    configMocks.readConfigFileSnapshot.mockResolvedValue(createTestConfigSnapshot(cfg));
    plugin.config.listAccountIds = () => ["Default", "Work"];
    plugin.config.deleteAccount = vi.fn((params) => {
      callOrder.push("delete");
      return deleteAccountFromConfigSection({ ...params, sectionKey: "external-chat" });
    });
    plugin.gateway = { startAccount: vi.fn() };
    const onAccountRemoved = vi.fn(() => {
      callOrder.push("lifecycle");
    });
    plugin.lifecycle = { onAccountRemoved };
    gatewayMocks.callGateway.mockImplementationOnce(async () => {
      callOrder.push("stop");
      return { stopped: true };
    });
    configMocks.writeConfigFile.mockImplementationOnce(async () => {
      callOrder.push("persist");
    });
    runtime.log.mockImplementationOnce(() => {
      callOrder.push("output");
    });

    const removeWork = () =>
      channelsRemoveCommand({ channel: "external-chat", account: "Work", delete: true }, runtime, {
        hasFlags: true,
      });
    await removeWork();

    expect(plugin.config.deleteAccount).toHaveBeenCalledExactlyOnceWith({ cfg, accountId: "work" });
    expect(gatewayMocks.callGateway).toHaveBeenCalledWith({
      config: cfg,
      method: "channels.stop",
      params: { channel: "external-chat", accountId: "work" },
      mode: "backend",
      clientName: "gateway-client",
      deviceIdentity: null,
    });
    expect(onAccountRemoved).toHaveBeenCalledExactlyOnceWith({
      prevCfg: cfg,
      accountId: "work",
      runtime,
    });
    expect(firstWrittenChannelsConfig()?.channels?.["external-chat"]).toEqual({
      accounts: { default: { token: "default-token" } },
    });
    expect(callOrder).toEqual(["delete", "stop", "lifecycle", "persist", "output"]);
    expect(runtime.log).toHaveBeenCalledWith('Deleted external-chat account "work".');

    configMocks.writeConfigFile.mockClear();
    const scope = new AsyncWorkScope();
    const reason = new Error("channels remove interrupted");
    gatewayMocks.callGateway.mockImplementation(async () => {
      scope.beginClose(reason);
      throw new Error("gateway unavailable");
    });
    await expect(scope.run(removeWork)).rejects.toBe(reason);
    expect(gatewayMocks.callGateway).toHaveBeenLastCalledWith(
      expect.objectContaining({ signal: scope.signal }),
    );
    expect(configMocks.writeConfigFile).not.toHaveBeenCalled();
    await scope.drain();
  });

  it.each([
    { deleteConfig: true, action: "delete" },
    { deleteConfig: false, action: "disable" },
  ])(
    "leaves runtime and lifecycle untouched when $action is unsupported",
    async ({ deleteConfig, action }) => {
      const plugin = installWorkAccountChannel();
      if (deleteConfig) {
        delete plugin.config.deleteAccount;
      } else {
        delete plugin.config.setAccountEnabled;
      }
      plugin.gateway = { startAccount: vi.fn() };
      const onAccountRemoved = vi.fn();
      const onAccountConfigChanged = vi.fn();
      plugin.lifecycle = { onAccountRemoved, onAccountConfigChanged };

      await channelsRemoveCommand(
        { channel: "external-chat", account: "work", delete: deleteConfig },
        runtime,
        { hasFlags: true },
      );

      expectNoRemoval(`Channel "external-chat" does not support ${action}.`);
      expect(onAccountRemoved).not.toHaveBeenCalled();
      expect(onAccountConfigChanged).not.toHaveBeenCalled();
    },
  );

  it.each([
    { name: "read-only", error: "OPENCLAW_NIX_MODE=1", prompts: 0 },
    { name: "changed during the prompt", error: "config changed since last load", prompts: 1 },
  ])("keeps the account running when the config is $name", async ({ name, error, prompts }) => {
    const plugin = installWorkAccountChannel();
    plugin.gateway = { startAccount: vi.fn() };
    const onAccountConfigChanged = vi.fn();
    plugin.lifecycle = { onAccountConfigChanged };
    if (name === "read-only") {
      vi.stubEnv("OPENCLAW_NIX_MODE", "1");
    } else {
      const snapshot = await configMocks.readConfigFileSnapshot();
      configMocks.readConfigFileSnapshot.mockResolvedValue({ ...snapshot, hash: "loaded" });
      prompterMocks.confirm.mockImplementationOnce(async () => {
        configMocks.readConfigFileSnapshot.mockResolvedValue({ ...snapshot, hash: "edited" });
        return true;
      });
    }

    await expect(
      channelsRemoveCommand({ channel: "external-chat", account: "work" }, runtime, {
        hasFlags: true,
      }),
    ).rejects.toThrow(error);

    expect(prompterMocks.confirm).toHaveBeenCalledTimes(prompts);
    expect(gatewayMocks.callGateway).not.toHaveBeenCalled();
    expect(onAccountConfigChanged).not.toHaveBeenCalled();
    expect(configMocks.writeConfigFile).not.toHaveBeenCalled();
  });

  it("keeps a setup-only account when interrupted during the config reread", async () => {
    const plugin = installWorkAccountChannel();
    const onAccountRemoved = vi.fn();
    plugin.lifecycle = { onAccountRemoved };
    const snapshot = await configMocks.readConfigFileSnapshot();
    const scope = new AsyncWorkScope();
    const reason = new Error("channels remove interrupted");
    configMocks.readConfigFileSnapshot
      .mockResolvedValueOnce(snapshot)
      .mockImplementationOnce(async () => {
        scope.beginClose(reason);
        return snapshot;
      });

    await expect(
      scope.run(() =>
        channelsRemoveCommand(
          { channel: "external-chat", account: "work", delete: true },
          runtime,
          {
            hasFlags: true,
          },
        ),
      ),
    ).rejects.toBe(reason);

    expect(onAccountRemoved).not.toHaveBeenCalled();
    expect(configMocks.writeConfigFile).not.toHaveBeenCalled();
    await scope.drain();
  });

  it("channelsRemoveCommand refuses a colliding delete before runtime, lifecycle, or config effects", async () => {
    const plugin = installWorkAccountChannel();
    const cfg = {
      channels: {
        "external-chat": {
          accounts: { "Work Phone": { account: "shadow" }, "work-phone": { account: "selected" } },
        },
      },
    };
    const metadata = createPluginMetadataSnapshotFixture({
      plugins: [
        {
          id: "external-chat",
          channels: ["external-chat"],
          channelAccountKeyPolicies: {
            "external-chat": { canonicalAliasesRequireOwnField: "account" },
          },
        },
      ],
    });
    configMocks.readConfigFileSnapshotForWrite.mockResolvedValueOnce({
      snapshot: createTestConfigSnapshot(cfg),
      writeOptions: {
        basePluginMetadataSnapshot: {
          ...metadata,
          bundledManifestRegistry: metadata.manifestRegistry,
        },
      },
    });
    plugin.gateway = { startAccount: vi.fn() };
    const onAccountRemoved = vi.fn();
    plugin.lifecycle = { onAccountRemoved };

    await expect(
      withPluginCache(createPluginCache(), () =>
        channelsRemoveCommand(
          { channel: "external-chat", account: "work-phone", delete: true },
          runtime,
          { hasFlags: true },
        ),
      ),
    ).rejects.toThrow('stored keys "work-phone" and "Work Phone"');
    expect(gatewayMocks.callGateway).not.toHaveBeenCalled();
    expect(onAccountRemoved).not.toHaveBeenCalled();
    expect(configMocks.writeConfigFile).not.toHaveBeenCalled();
    expect(runtime.log).not.toHaveBeenCalled();
    expect(Object.keys(cfg.channels["external-chat"].accounts)).toEqual([
      "Work Phone",
      "work-phone",
    ]);
  });
});
