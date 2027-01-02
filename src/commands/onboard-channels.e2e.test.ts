import { beforeEach, describe, expect, it, vi } from "vitest";
import { createExitThrowingRuntime, createWizardPrompter } from "../../test/helpers/auth-wizard.js";
import type { ChannelPluginCatalogEntry } from "../channels/plugins/catalog.js";
import type {
  ChannelSetupWizard,
  ChannelSetupWizardAdapter,
} from "../channels/plugins/setup-wizard-types.js";
import {
  ensureChannelSetupPluginInstalled,
  loadChannelSetupPluginRegistrySnapshotForChannel,
} from "../commands/channel-setup/plugin-install.js";
import type { OpenClawConfig } from "../config/config.js";
import { UnresolvedSecretInputError } from "../config/types.secrets.js";
import { makeCatalogEntry, makeMeta } from "../flows/channel-setup.test-helpers.js";
import { createEmptyPluginRegistry } from "../plugins/registry.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { createChannelTestPluginBase, createTestRegistry } from "../test-utils/channel-plugins.js";
import type { WizardPrompter } from "../wizard/prompts.js";

const catalogMocks = vi.hoisted(() => ({
  listChannelPluginCatalogEntries: vi.fn(),
}));

const manifestRegistryMocks = vi.hoisted(() => ({
  loadPluginManifestRegistryCore: vi.fn(() => ({ plugins: [], diagnostics: [] })),
}));

function createPrompter(overrides: Partial<WizardPrompter>): WizardPrompter {
  return createWizardPrompter(overrides, { defaultSelect: "__done__" });
}

function registerDiscord(
  setupWizard: ChannelSetupWizardAdapter,
  config?: Parameters<typeof createChannelTestPluginBase>[0]["config"],
  chatTypes: ("direct" | "group")[] = ["direct"],
) {
  setActivePluginRegistry(
    createTestRegistry([
      {
        pluginId: "discord",
        source: "test",
        plugin: {
          ...createChannelTestPluginBase({
            id: "discord",
            label: "Discord",
            capabilities: { chatTypes },
            config,
          }),
          setupWizard,
        },
      },
    ]),
  );
}

function createUnexpectedPromptGuards() {
  return {
    multiselect: vi.fn(async () => {
      throw new Error("unexpected multiselect");
    }),
    text: vi.fn(async ({ message }: { message: string }) => {
      throw new Error(`unexpected text prompt: ${message}`);
    }) as unknown as WizardPrompter["text"],
  };
}

type SetupChannels = typeof import("../flows/channel-setup.js").setupChannels;
let setupChannels: SetupChannels;

type SetupChannelsOptions = Parameters<SetupChannels>[3];

function runSetupChannels(
  cfg: OpenClawConfig,
  prompter: WizardPrompter,
  options?: SetupChannelsOptions,
) {
  return setupChannels(cfg, createExitThrowingRuntime(), prompter, {
    skipConfirm: true,
    ...options,
  });
}

function createMSTeamsCatalogEntry(): ChannelPluginCatalogEntry {
  return makeCatalogEntry("external-chat", "External Chat", {
    pluginId: "@openclaw/external-chat-plugin",
    meta: makeMeta("external-chat", "External Chat", {
      blurb: "external chat channel",
    }),
  });
}

function createMSTeamsPluginRegistryEntry(params?: { includeSetupWizard?: boolean }) {
  return {
    pluginId: "@openclaw/external-chat-plugin",
    source: "test",
    plugin: {
      id: "external-chat",
      meta: createMSTeamsCatalogEntry().meta,
      capabilities: { chatTypes: ["direct"] as const },
      config: {
        listAccountIds: () => [],
        resolveAccount: () => ({ accountId: "default" }),
      },
      ...(params?.includeSetupWizard
        ? {
            setupWizard: {
              channel: "external-chat",
              status: {
                configuredLabel: "configured",
                unconfiguredLabel: "installed",
                resolveConfigured: () => false,
                resolveStatusLines: async () => [],
                resolveSelectionHint: async () => "installed",
              },
              credentials: [],
            },
          }
        : {}),
      outbound: { deliveryMode: "direct" as const },
    },
  };
}

function mockMSTeamsRegistrySnapshot(params?: { includeSetupWizard?: boolean }) {
  vi.mocked(loadChannelSetupPluginRegistrySnapshotForChannel).mockImplementation(
    async ({ channel }: { channel: string }) => {
      const registry = createEmptyPluginRegistry();
      if (channel === "external-chat") {
        if (params?.includeSetupWizard) {
          registry.channelSetups.push(createMSTeamsPluginRegistryEntry(params) as never);
        } else {
          registry.channels.push(createMSTeamsPluginRegistryEntry(params) as never);
        }
      }
      return registry;
    },
  );
}

vi.mock("../channels/plugins/catalog.js", async () => {
  const actual = await vi.importActual<typeof import("../channels/plugins/catalog.js")>(
    "../channels/plugins/catalog.js",
  );
  const listRawChannelPluginCatalogEntries = (
    ...args: Parameters<typeof actual.listRawChannelPluginCatalogEntries>
  ) => {
    const implementation = catalogMocks.listChannelPluginCatalogEntries.getMockImplementation();
    if (implementation) {
      return catalogMocks.listChannelPluginCatalogEntries(...args);
    }
    return actual.listRawChannelPluginCatalogEntries(...args);
  };
  return {
    ...actual,
    listRawChannelPluginCatalogEntries,
  };
});

vi.mock("../plugins/manifest-registry.js", async () => {
  const actual = await vi.importActual<typeof import("../plugins/manifest-registry.js")>(
    "../plugins/manifest-registry.js",
  );
  return {
    ...actual,
    loadPluginManifestRegistryCore: manifestRegistryMocks.loadPluginManifestRegistryCore,
  };
});

// mock-isolation: Channel setup exercises the synthetic plugin catalog, not bundled plugin loading.
vi.mock("../channels/plugins/bundled.js", () => ({
  getBundledChannelSetupPlugin: () => undefined,
}));

vi.mock("./onboard-helpers.js", () => ({
  detectBinary: vi.fn(async () => false),
}));

vi.mock("../commands/channel-setup/plugin-install.js", async () => {
  const actual = await vi.importActual("../commands/channel-setup/plugin-install.js");
  return {
    ...(actual as Record<string, unknown>),
    ensureChannelSetupPluginInstalled: vi.fn(async ({ cfg }: { cfg: OpenClawConfig }) => ({
      cfg,
      installed: true,
    })),
    loadChannelSetupPluginRegistrySnapshotForChannel: vi.fn(async () =>
      createEmptyPluginRegistry(),
    ),
  };
});

describe("setupChannels", () => {
  beforeEach(async () => {
    ({ setupChannels } = await import("../flows/channel-setup.js"));
    catalogMocks.listChannelPluginCatalogEntries.mockReset();
    catalogMocks.listChannelPluginCatalogEntries.mockReturnValue([]);
    manifestRegistryMocks.loadPluginManifestRegistryCore.mockReset();
    manifestRegistryMocks.loadPluginManifestRegistryCore.mockReturnValue({
      plugins: [],
      diagnostics: [],
    });
    vi.mocked(ensureChannelSetupPluginInstalled).mockClear();
    vi.mocked(ensureChannelSetupPluginInstalled).mockImplementation(async ({ cfg }) => ({
      cfg,
      installed: true,
      status: "installed",
    }));
    vi.mocked(loadChannelSetupPluginRegistrySnapshotForChannel).mockClear();
  });

  it.each<[string, boolean, boolean, string[] | undefined, string[] | undefined]>([
    ["explicitly confirmed", true, true, undefined, ["account:discord:default:123456789012345678"]],
    ["skipped", false, false, undefined, undefined],
    ["declined at confirmation", true, false, undefined, undefined],
    ["already configured", true, true, ["telegram:existing-owner"], ["telegram:existing-owner"]],
  ])(
    "keeps Discord guild-only owner setup %s",
    async (_name, configureOwner, confirmOwner, owners, expected) => {
      const channels: OpenClawConfig["channels"] = {
        discord: {
          enabled: true,
          dm: { enabled: false },
          allowFrom: ["987654321098765432"],
          guilds: { "234567890123456789": { users: ["987654321098765432"] } },
        },
      };
      const configure = async ({ cfg }: { cfg: OpenClawConfig }) => ({ cfg, accountId: "default" });
      registerDiscord(
        {
          channel: "discord",
          getStatus: async () => ({ channel: "discord", configured: true, statusLines: [] }),
          configure,
          configureInteractive: configure,
        },
        undefined,
        ["direct", "group"],
      );
      const prompter = createPrompter({
        select: vi.fn(async ({ message, options }: Parameters<WizardPrompter["select"]>[0]) => {
          const value = configureOwner ? "setup" : "skip";
          if (options.some((entry) => entry.value === value)) {
            return value;
          }
          throw new Error(`unexpected selection: ${message}`);
        }) as WizardPrompter["select"],
        text: vi.fn(async () => "123456789012345678"),
        confirm: vi.fn(async () => confirmOwner),
      });
      const next = await runSetupChannels(
        { channels, commands: { restart: false, ownerAllowFrom: owners } },
        prompter,
        {
          initialSelection: ["discord"],
          finishAfterInitialSelection: true,
          skipDmPolicyPrompt: true,
        },
      );

      expect(next.commands?.ownerAllowFrom).toEqual(expected);
      expect(next.commands?.restart).toBe(false);
      expect(next.channels).toEqual(channels);
      if (!owners) {
        const setupPrompt = vi
          .mocked(prompter.select)
          .mock.calls.find(([prompt]) =>
            prompt.options.some(({ value }) => value === "setup"),
          )?.[0];
        expect(setupPrompt?.initialValue).toBe("skip");
      }
      if (owners || !configureOwner) {
        expect(prompter.text).not.toHaveBeenCalled();
        expect(prompter.confirm).not.toHaveBeenCalled();
      } else {
        expect(prompter.text).toHaveBeenCalledWith(
          expect.objectContaining({
            message: "Your personal Discord user ID (not a bot, server, or channel ID)",
          }),
        );
        expect(vi.mocked(prompter.text).mock.calls[0]?.[0].initialValue).toBeUndefined();
        expect(prompter.confirm).toHaveBeenCalledWith({
          message:
            "This is my account: allow account:discord:default:123456789012345678 to administer this installation?",
          initialValue: false,
        });
      }
    },
  );

  it.each(["incomplete", "removed", "disabled", "account-disabled", "unverifiable"] as const)(
    "offers owner setup only for final configured channels: %s",
    async (outcome) => {
      let setupReturned = false;
      const setupWizard: ChannelSetupWizardAdapter = {
        channel: "discord",
        getStatus: async ({ cfg }) => {
          if (setupReturned && outcome === "unverifiable") {
            throw new Error("controlled status failure");
          }
          return {
            channel: "discord",
            configured: Boolean(cfg.channels?.discord?.token),
            statusLines: [],
          };
        },
        configure: async ({ cfg }) => {
          setupReturned = true;
          return {
            cfg: {
              ...cfg,
              channels: {
                ...cfg.channels,
                discord: {
                  ...cfg.channels?.discord,
                  ...(outcome === "incomplete" ? {} : { token: "synthetic-token" }),
                  ...(outcome === "account-disabled"
                    ? { accounts: { secondary: { enabled: false } } }
                    : {}),
                },
              },
            },
            accountId: outcome === "account-disabled" ? "secondary" : "default",
          };
        },
      };
      registerDiscord(setupWizard, {
        resolveAccount: (cfg, accountId) =>
          cfg.channels?.discord?.accounts?.[accountId ?? "default"] ?? cfg.channels?.discord ?? {},
        deleteAccount: ({ cfg }) => {
          const channels = { ...cfg.channels };
          delete channels.discord;
          return { ...cfg, channels };
        },
        setAccountEnabled: ({ cfg, enabled }) => ({
          ...cfg,
          channels: {
            ...cfg.channels,
            discord: { ...cfg.channels?.discord, enabled },
          },
        }),
      });
      const choices = [
        "discord",
        ...(outcome === "removed" || outcome === "disabled" ? ["discord"] : []),
        "__done__",
      ];
      const prompter = createPrompter({
        select: vi.fn(async ({ message, options }: Parameters<WizardPrompter["select"]>[0]) => {
          if (options.some(({ value }) => value === "__done__")) {
            return choices.shift();
          }
          if (options.some(({ value }) => value === "update")) {
            return outcome === "removed" ? "delete" : "disable";
          }
          if (options.some(({ value }) => value === "setup")) {
            return "setup";
          }
          throw new Error(`unexpected selection: ${message}`);
        }) as WizardPrompter["select"],
        text: vi.fn(async () => "123456789012345678"),
        confirm: vi.fn(async () => true),
      });
      const next = await runSetupChannels(
        { channels: { discord: { enabled: true, allowFrom: ["987654321098765432"] } } },
        prompter,
        { allowDisable: true, skipDmPolicyPrompt: true },
      );

      expect(next.commands?.ownerAllowFrom).toBeUndefined();
      expect(next.channels?.discord?.token).toBe(
        ["incomplete", "removed"].includes(outcome) ? undefined : "synthetic-token",
      );
      expect(prompter.text).not.toHaveBeenCalled();
      if (outcome === "unverifiable") {
        expect(prompter.note).toHaveBeenCalledWith(
          expect.stringContaining("controlled status failure"),
          "Channel status",
        );
      }
    },
  );

  it.each([
    ["first setup", { enabled: true }, false],
    ["saved account", { enabled: true, token: "synthetic-token" }, true],
  ] as const)(
    "asks which account to set up only when one is saved: %s",
    async (_name, discord, expectAccountPrompt) => {
      setActivePluginRegistry(
        createTestRegistry([
          {
            pluginId: "discord",
            source: "test",
            plugin: {
              ...createChannelTestPluginBase({ id: "discord", label: "Discord" }),
              setupWizard: {
                channel: "discord",
                status: {
                  configuredLabel: "configured",
                  unconfiguredLabel: "needs token",
                  resolveConfigured: ({ cfg }) => Boolean(cfg.channels?.discord?.token),
                },
                credentials: [],
              } satisfies ChannelSetupWizard,
            },
          },
        ]),
      );
      const select = vi.fn(async ({ options }: Parameters<WizardPrompter["select"]>[0]) => {
        if (options.some(({ value }) => value === "default")) {
          return "default";
        }
        if (options.some(({ value }) => value === "update")) {
          return "update";
        }
        return options.find((option) => option.value === "skip")?.value ?? "__done__";
      }) as WizardPrompter["select"];
      const prompter = createPrompter({ select });

      await runSetupChannels({ channels: { discord } }, prompter, {
        initialSelection: ["discord"],
        finishAfterInitialSelection: true,
        promptAccountIds: true,
        skipDmPolicyPrompt: true,
      });

      const accountPrompts = vi
        .mocked(select)
        .mock.calls.filter(([prompt]) => prompt.options.some(({ value }) => value === "default"));
      expect(accountPrompts).toHaveLength(expectAccountPrompt ? 1 : 0);
    },
  );

  it("keeps configured external plugin channels visible when the active registry starts empty", async () => {
    setActivePluginRegistry(createEmptyPluginRegistry());
    catalogMocks.listChannelPluginCatalogEntries.mockReturnValue([createMSTeamsCatalogEntry()]);
    mockMSTeamsRegistrySnapshot();
    const select = vi.fn(async ({ options }: Parameters<WizardPrompter["select"]>[0]) => {
      if (options.some(({ value }) => value === "__done__")) {
        const msteams = options.find((entry) => entry.value === "external-chat");
        if (msteams === undefined) {
          throw new Error("expected Teams catalog entry");
        }
        expect(msteams.hint ?? "").not.toContain("plugin");
        expect(msteams.hint ?? "").not.toContain("install");
      }
      return "__done__";
    });
    const { multiselect, text } = createUnexpectedPromptGuards();
    const prompter = createPrompter({
      select: select as unknown as WizardPrompter["select"],
      multiselect,
      text,
    });

    await runSetupChannels(
      {
        channels: {
          "external-chat": {
            tenantId: "tenant-1",
          },
        },
        plugins: {
          entries: {
            "@openclaw/external-chat-plugin": { enabled: true },
          },
        },
      } as OpenClawConfig,
      prompter,
    );

    expect(loadChannelSetupPluginRegistrySnapshotForChannel).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "external-chat",
        pluginId: "@openclaw/external-chat-plugin",
      }),
    );
    expect(multiselect).not.toHaveBeenCalled();
  });

  it("treats installed external plugin channels as installed without reinstall prompts", async () => {
    setActivePluginRegistry(
      createTestRegistry([createMSTeamsPluginRegistryEntry({ includeSetupWizard: true }) as never]),
    );
    catalogMocks.listChannelPluginCatalogEntries.mockReturnValue([createMSTeamsCatalogEntry()]);

    let channelSelectionCount = 0;
    const select = vi.fn(async ({ options }: Parameters<WizardPrompter["select"]>[0]) => {
      if (options.some(({ value }) => value === "__done__")) {
        channelSelectionCount += 1;
        return channelSelectionCount === 1 ? "external-chat" : "__done__";
      }
      return "__done__";
    });
    const { multiselect, text } = createUnexpectedPromptGuards();
    const prompter = createPrompter({
      select: select as unknown as WizardPrompter["select"],
      multiselect,
      text,
    });

    await runSetupChannels({} as OpenClawConfig, prompter);

    expect(ensureChannelSetupPluginInstalled).not.toHaveBeenCalled();
    expect(loadChannelSetupPluginRegistrySnapshotForChannel).not.toHaveBeenCalled();
    expect(multiselect).not.toHaveBeenCalled();
  });

  it.each([
    { name: "a chosen channel", targeted: true },
    { name: "the channel picker", targeted: false },
  ])("compares channels only when setup starts from $name", async ({ targeted }) => {
    registerDiscord({
      channel: "discord",
      getStatus: async () => ({ channel: "discord", configured: false, statusLines: [] }),
      configure: async ({ cfg }) => ({
        cfg: { ...cfg, channels: { discord: { token: "synthetic-token" } } },
        accountId: "default",
      }),
    });
    let picks = 0;
    const prompter = createPrompter({
      select: vi.fn(async ({ message }: { message: string }) => {
        if (message === "Select a channel") {
          picks += 1;
          return picks === 1 ? "discord" : "__done__";
        }
        return "__skip__";
      }) as unknown as WizardPrompter["select"],
    });

    await runSetupChannels({}, prompter, {
      ...(targeted ? { initialSelection: ["discord"], finishAfterInitialSelection: true } : {}),
      skipDmPolicyPrompt: true,
    });

    const titles = new Set(vi.mocked(prompter.note).mock.calls.map(([, title]) => title));
    for (const title of ["How channels work", "Selected channels"]) {
      expect(titles.has(title)).toBe(!targeted);
    }
  });

  describe("with a credential the source config cannot resolve", () => {
    const storeRef = { source: "store", provider: "default", id: "DISCORD_BOT_TOKEN" } as const;
    const channels: OpenClawConfig["channels"] = {
      discord: { enabled: true, token: storeRef, allowFrom: ["987654321098765432"] },
    };

    function registerStrictDiscord() {
      const resolveAllowFrom = vi.fn(() => {
        throw new UnresolvedSecretInputError({ path: "channels.discord.token", ref: storeRef });
      });
      const configure = async ({ cfg }: { cfg: OpenClawConfig }) => ({ cfg, accountId: "default" });
      registerDiscord(
        {
          channel: "discord",
          getStatus: async () => ({ channel: "discord", configured: true, statusLines: [] }),
          configure,
          configureInteractive: configure,
        },
        {
          resolveAllowFrom,
          resolveAccount: () => {
            throw new Error(
              `channels.discord.token: unresolved SecretRef "store:default:DISCORD_BOT_TOKEN"`,
            );
          },
          inspectAccount: (cfg) => ({
            accountId: "default",
            enabled: cfg.channels?.discord?.enabled !== false,
            configured: true,
            tokenStatus: "configured_unavailable",
          }),
        },
      );
      return resolveAllowFrom;
    }

    it("lists the channel on the selection screen", async () => {
      registerStrictDiscord();
      const select = vi.fn(async ({ message }: { message: string }) => {
        if (message === "Select a channel") {
          return "__done__";
        }
        throw new Error(`unexpected selection: ${message}`);
      });
      const prompter = createPrompter({ select: select as unknown as WizardPrompter["select"] });

      const next = await runSetupChannels({ channels }, prompter);

      expect(select).toHaveBeenCalledWith(expect.objectContaining({ message: "Select a channel" }));
      expect(next.channels).toEqual(channels);
    });

    it("accepts a manual owner ID when the allowlist lookup cannot resolve the token", async () => {
      const resolveAllowFrom = registerStrictDiscord();
      const prompter = createPrompter({
        select: vi.fn(async ({ message, options }: Parameters<WizardPrompter["select"]>[0]) => {
          if (message === "Set up administration from your own chat account?") {
            return options.find((option) => option.label === "Set up my operator account")?.value;
          }
          throw new Error(`unexpected selection: ${message}`);
        }) as WizardPrompter["select"],
        text: vi.fn(async () => "123456789012345678"),
        confirm: vi.fn(async () => true),
      });

      const next = await runSetupChannels({ channels }, prompter, {
        initialSelection: ["discord"],
        finishAfterInitialSelection: true,
        skipDmPolicyPrompt: true,
      });

      expect(prompter.note).not.toHaveBeenCalledWith(
        expect.stringContaining("Status unavailable"),
        expect.anything(),
      );
      expect(resolveAllowFrom).toHaveBeenCalledOnce();
      expect(prompter.text).toHaveBeenCalledOnce();
      expect(vi.mocked(prompter.text).mock.calls[0]?.[0].initialValue).toBeUndefined();
      expect(prompter.confirm).toHaveBeenCalledWith({
        message: expect.stringContaining("account:discord:default:123456789012345678"),
        initialValue: false,
      });
      expect(next.commands?.ownerAllowFrom).toEqual(["account:discord:default:123456789012345678"]);
      expect(next.channels?.discord?.token).toEqual(storeRef);
    });
  });
});
