import type { DiscordAccountConfig, OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDiscordPluginBase, discordConfigAdapter } from "./shared.js";
import * as discordToken from "./token.js";

const makePlugin = () => createDiscordPluginBase({ setupContract: {} as never });
const config = (discord: NonNullable<OpenClawConfig["channels"]>["discord"]): OpenClawConfig => ({
  channels: { discord },
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("createDiscordPluginBase", () => {
  it("owns Discord native command name overrides", () => {
    const resolve = makePlugin().commands?.resolveNativeCommandName;
    expect(resolve?.({ commandKey: "tts", defaultName: "tts" })).toBe("voice");
    expect(resolve?.({ commandKey: "status", defaultName: "status" })).toBe("status");
    expect(resolve?.({ commandKey: "login", defaultName: "login" })).toBe("login");
  });

  it("reports duplicate-token accounts as disabled to gateway startup", () => {
    vi.stubEnv("DISCORD_BOT_TOKEN", "same-token");
    const plugin = makePlugin();
    const cfg = config({ accounts: { work: { token: "same-token" } } });

    const defaultAccount = plugin.config.resolveAccount(cfg, "default");
    const workAccount = plugin.config.resolveAccount(cfg, "work");

    expect(plugin.config.isEnabled?.(defaultAccount, cfg)).toBe(false);
    expect(plugin.config.disabledReason?.(defaultAccount, cfg)).toBe(
      'duplicate bot token; using account "work"',
    );
    expect(plugin.config.isEnabled?.(workAccount, cfg)).toBe(true);
  });

  it("describes unresolved SecretRef tokens as startup-configured so startup reports the resolver error", () => {
    const plugin = makePlugin();
    const cfg = config({ token: { source: "env", provider: "default", id: "DISCORD_BOT_TOKEN" } });

    const account = plugin.config.resolveAccount(cfg, "default");
    const described = plugin.config.describeAccount?.(account, cfg);

    expect(account).toMatchObject({
      token: "",
      tokenSource: "config",
      tokenStatus: "configured_unavailable",
    });
    expect(plugin.config.isConfigured?.(account, cfg)).toBe(true);
    expect(described).toMatchObject({ configured: true, tokenStatus: "configured_unavailable" });
  });
});

describe("discordConfigAdapter", () => {
  it("ignores retired nested dm.allowFrom", () => {
    const cfg = {
      channels: { discord: { accounts: { default: { dm: { allowFrom: ["456"] } } } } },
    } as OpenClawConfig;

    expect(discordConfigAdapter.resolveAllowFrom?.({ cfg, accountId: "default" })).toEqual([]);
  });

  it("keeps read-only accessors from resolving token SecretRefs", () => {
    const cfg = {
      secrets: {
        providers: {
          discord_token: {
            source: "file",
            path: "/tmp/openclaw-missing-discord-token",
            mode: "singleValue",
          },
        },
      },
      channels: {
        discord: {
          token: { source: "file", provider: "discord_token", id: "value" },
          allowFrom: ["1128540374256849009"],
          defaultTo: "1498959610751750304",
        },
      },
    } as OpenClawConfig;

    expect(discordConfigAdapter.resolveAllowFrom?.({ cfg, accountId: "default" })).toEqual([
      "1128540374256849009",
    ]);
    expect(discordConfigAdapter.resolveDefaultTo?.({ cfg, accountId: "default" })).toBe(
      "1498959610751750304",
    );
  });
});

describe("Discord model profile ownership", () => {
  const model = "example/chat@voice-profile";
  const collect = makePlugin().config.collectModelProfileRefs!;
  const makeConfig = (
    discord: NonNullable<OpenClawConfig["channels"]>["discord"],
  ): OpenClawConfig => ({
    channels: { discord },
    agents: {
      ownership: "explicit",
      defaults: { systemAgent: { agentId: "main" } },
      entries: { main: {}, helper: {}, roles: {}, team: {} },
    },
    bindings: [
      {
        agentId: "helper",
        match: { channel: "discord", accountId: "*", peer: { kind: "direct", id: "2002" } },
      },
      {
        agentId: "roles",
        match: { channel: "discord", accountId: "*", guildId: "guild-1", roles: ["speaker"] },
      },
      { agentId: "team", match: { channel: "discord", accountId: "*", teamId: "team-1" } },
    ],
  });

  it("attributes target-session model pins to the destination agent, not the voice route", () => {
    const voice: DiscordAccountConfig["voice"] = {
      model,
      agentSession: { mode: "target", target: "user:2002" },
    };
    const cfg = makeConfig({ voice });
    expect(collect({ cfg, accountId: "default", agentId: "main" })).toEqual([]);
    expect(collect({ cfg, accountId: "default", agentId: "helper" })).toEqual([model]);

    const normal = makeConfig({
      voice: { ...voice, agentSession: { mode: "voice", target: "user:2002" } },
    });
    expect(collect({ cfg: normal, accountId: "default", agentId: "main" })).toEqual([model]);
    for (const agentId of ["helper", "roles", "team"]) {
      expect(collect({ cfg: normal, accountId: "default", agentId })).toEqual([]);
    }
  });

  it("uses the effective account model without resolving its token", () => {
    const resolveToken = vi.spyOn(discordToken, "resolveDiscordToken");
    const cfg = makeConfig({
      token: { source: "env", provider: "default", id: "DISCORD_TOKEN_NOT_RESOLVED" },
      voice: { model, agentSession: { mode: "target", target: "user:2002" } },
      accounts: {
        inherited: {},
        explicit: {
          voice: {
            model: "example/chat@account-profile",
            agentSession: { mode: "target", target: "user:2002" },
          },
        },
        replaced: { voice: { enabled: true } },
        disabled: { enabled: false },
        silent: { voice: { enabled: false, model } },
      },
    });
    expect(collect({ cfg, accountId: "inherited", agentId: "helper" })).toEqual([model]);
    expect(collect({ cfg, accountId: "explicit", agentId: "helper" })).toEqual([
      "example/chat@account-profile",
    ]);
    for (const accountId of ["replaced", "disabled", "silent"]) {
      expect(collect({ cfg, accountId, agentId: "helper" })).toEqual([]);
      expect(collect({ cfg, accountId, agentId: "main" })).toEqual([]);
    }
    const disabled = {
      ...cfg,
      channels: { discord: { ...cfg.channels?.discord, enabled: false } },
    };
    expect(collect({ cfg: disabled, accountId: "inherited", agentId: "helper" })).toEqual([]);
    expect(resolveToken).not.toHaveBeenCalled();
  });

  it("does not guess channel destination metadata or an unconfigured target owner", () => {
    for (const target of ["channel:2002", "2002", "@invalid", "", undefined]) {
      const cfg = makeConfig({
        voice: {
          model,
          allowedChannels:
            target === "2002" ? [{ guildId: "guild-2", channelId: "1001" }] : undefined,
          agentSession: { mode: "target", target },
        },
      });
      for (const agentId of ["main", "helper"]) {
        expect(collect({ cfg, accountId: "default", agentId })).toEqual([]);
      }
    }
    const cfg = makeConfig({
      voice: { model, agentSession: { mode: "target", target: "user:3003" } },
    });
    cfg.agents = { ownership: "explicit", entries: { main: {}, helper: {} } };
    expect(collect({ cfg, accountId: "default", agentId: "main" })).toEqual([]);
    expect(collect({ cfg, accountId: "default", agentId: "helper" })).toEqual([]);
  });

  it.each(["voice", "target"] as const)(
    "restricts %s session model pins to configured allowed voice channels",
    (mode) => {
      const voice: DiscordAccountConfig["voice"] = {
        model,
        agentSession: { mode, target: "channel:1001" },
        allowedChannels: [{ guildId: "guild-2", channelId: "1001" }],
      };
      const cfg = makeConfig({ voice });
      cfg.bindings?.push({ agentId: "helper", match: { channel: "discord", guildId: "guild-2" } });
      expect(collect({ cfg, accountId: "default", agentId: "main" })).toEqual([]);
      expect(collect({ cfg, accountId: "default", agentId: "helper" })).toEqual([model]);

      const noChannels = makeConfig({ voice: { ...voice, allowedChannels: [] } });
      expect(collect({ cfg: noChannels, accountId: "default", agentId: "main" })).toEqual([]);
    },
  );
});
