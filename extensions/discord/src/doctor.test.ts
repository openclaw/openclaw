import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { describe, expect, it, vi } from "vitest";
import {
  collectDiscordMissingEnvTokenWarnings,
  collectDiscordNumericIdWarnings,
  discordDoctor,
  maybeRepairDiscordNumericIds,
} from "./doctor.js";

function discordConfig(discord: Record<string, unknown>): OpenClawConfig {
  return { channels: { discord } } as OpenClawConfig;
}

function normalize(discord: Record<string, unknown>) {
  const normalizeConfig = discordDoctor.normalizeCompatibilityConfig;
  if (!normalizeConfig) {
    throw new Error("Expected discord compatibility normalizer");
  }
  return normalizeConfig({ cfg: discordConfig(discord) });
}

const realtime = (wakeNames: string[]) => ({ voice: { realtime: { wakeNames } } });

describe("discord doctor", () => {
  it("strips retired gateway, queue, and retry tuning at root and account scope", () => {
    const providers = { custom: { retry: { attempts: 9 }, eventQueue: { maxConcurrency: 2 } } };
    const result = normalize({
      gatewayInfoTimeoutMs: 1,
      gatewayReadyTimeoutMs: 2,
      gatewayRuntimeReadyTimeoutMs: 3,
      eventQueue: { listenerTimeout: 4 },
      retry: { attempts: 5 },
      voice: { realtime: { providers: structuredClone(providers) } },
      accounts: {
        work: { eventQueue: { maxConcurrency: 6 }, retry: { attempts: 7 } },
      },
    });

    expect(result.config.channels?.discord).toEqual({
      voice: { realtime: { providers } },
      accounts: { work: {} },
    });
    expect(result.changes).toContain("Removed retired Discord tuning knobs.");
  });

  it.each([undefined, "progress"] as const)(
    "migrates delivery aliases without inventing preview mode (legacy mode=%s)",
    (mode) => {
      const result = normalize({ blockStreaming: true, ...(mode ? { streamMode: mode } : {}) });
      const discord = result.config.channels?.discord as Record<string, unknown>;
      expect(discord).toEqual({
        streaming: { ...(mode ? { mode } : {}), block: { enabled: true } },
      });
    },
  );

  it("seeds the inherited root streaming settings when migrating account delivery aliases", () => {
    // Account `streaming` objects replace the root object wholesale on merge,
    // so the migrated account must carry the settings it previously inherited.
    const result = normalize({
      streaming: { mode: "off", block: { coalesce: { idleMs: 5 } } },
      accounts: { work: { chunkMode: "newline" } },
    });

    expect(result.config.channels?.discord).toEqual({
      streaming: { mode: "off", block: { coalesce: { idleMs: 5 } } },
      accounts: {
        work: {
          streaming: {
            mode: "off",
            chunkMode: "newline",
            block: { coalesce: { idleMs: 5 } },
          },
        },
      },
    });
  });

  it("preserves supported provider maps and channel bindings", () => {
    const cfg: OpenClawConfig = {
      channels: {
        discord: {
          voice: { tts: { providers: { openai: { voice: "alloy" } } } },
          guilds: { agentId: { channels: { allow: { enabled: false } } } },
        },
      },
      bindings: [{ agentId: "main", match: { channel: "discord" } }],
    };
    expect(discordDoctor.normalizeCompatibilityConfig?.({ cfg })).toEqual({
      config: cfg,
      changes: [],
    });
  });

  it("removes unsupported Discord realtime wake names", () => {
    const result = normalize({
      ...realtime(["Claw", "Claw Bot Helper", "Open Claw"]),
      accounts: {
        work: realtime(["Work Bot Helper", "Work Bot"]),
        invalid: realtime(["Only Three Words"]),
        empty: realtime([]),
      },
    });

    const discord = result.config.channels?.discord;
    expect([
      discord?.voice?.realtime?.wakeNames,
      discord?.accounts?.work?.voice?.realtime?.wakeNames,
      discord?.accounts?.invalid?.voice?.realtime?.wakeNames,
      discord?.accounts?.empty?.voice?.realtime?.wakeNames,
    ]).toEqual([["Claw", "Claw Bot", "Open Claw"], ["Work Bot"], ["Only Three"], undefined]);
  });

  it("rekeys complete guild rules in their authored scope and retains conflicting destinations", async () => {
    const rule = {
      users: ["123"],
      roles: ["234"],
      tools: { deny: ["exec"] },
      channels: { "*": { requireMention: true } },
    };
    const cfg = discordConfig({
      guilds: { ops: rule, "456": {}, "*": {} },
      accounts: { work: { guilds: { support: rule, "789": { requireMention: true } } } },
    });
    const rename = vi.fn().mockResolvedValueOnce("567").mockResolvedValueOnce("789");
    const result = await discordDoctor.repairConfig?.({
      cfg,
      doctorFixCommand: "openclaw doctor --fix",
      requestText: rename,
    });
    expect(rename).toHaveBeenCalledTimes(2);
    expect(result?.config.channels?.discord).toEqual({
      guilds: { "567": rule, "456": {}, "*": {} },
      accounts: cfg.channels?.discord?.accounts,
    });
    expect(result?.warnings?.join("\n")).toContain("already has a rule");
    expect(cfg.channels?.discord?.guilds?.ops).toEqual(rule);
  });

  it("persists account-specific pauses through serialized config until the name rule is rekeyed", async () => {
    const { resolveDiscordAccount } = await import("./accounts.js");
    const { authorizeDiscordVoiceIngress } = await import("./voice/access.js");
    const { discordPausedGuildIds } = await import("./guild-pause.js");
    const guilds = await import("./guilds.js");
    const directory = vi.spyOn(guilds, "listGuilds").mockResolvedValue([
      { id: "123", name: "Ops", slug: "ops" },
      { id: "456", name: "OPS", slug: "ops" },
      { id: "789", name: "Elsewhere", slug: "elsewhere" },
    ]);
    try {
      const cfg = discordConfig({
        accounts: { Work: { token: "fixture", guilds: { ops: { roles: ["11"] }, "789": {} } } },
      });
      const result = await discordDoctor.repairConfig?.({
        cfg,
        doctorFixCommand: "openclaw doctor --fix",
        env: {},
      });
      const serialized = JSON.stringify(result?.config);
      const persisted: OpenClawConfig = JSON.parse(serialized);
      const entries = persisted.channels?.discord?.accounts?.Work?.guilds;
      expect(discordPausedGuildIds(entries, "work")).toEqual(new Set(["123", "456"]));
      expect(discordPausedGuildIds(entries, "other")).toEqual(new Set());
      const account = resolveDiscordAccount({ cfg: persisted, accountId: "work" });
      const voiceAccess = await authorizeDiscordVoiceIngress({
        cfg: persisted,
        discordConfig: account.config,
        accountId: account.accountId,
        guildId: "123",
        guildName: "Ops",
        channelId: "77",
        channelSlug: "general",
        memberRoleIds: ["11"],
        sender: { id: "88" },
      });
      expect(voiceAccess).toMatchObject({ ok: false, message: expect.stringContaining("paused") });
      const migrated = await discordDoctor.repairConfig?.({
        cfg: persisted,
        doctorFixCommand: "openclaw doctor --fix",
        requestText: async () => "123",
      });
      const repaired = migrated?.config.channels?.discord?.accounts?.Work?.guilds;
      expect(repaired).toEqual({ "123": { roles: ["11"] }, "789": {} });
      expect(directory).toHaveBeenCalledTimes(1);
    } finally {
      directory.mockRestore();
    }
  });

  it("repairs numeric ids across Discord scopes without changing string entries", () => {
    const cfg = discordConfig({
      allowFrom: [123],
      dm: { allowFrom: ["ok", 99], groupChannels: [456] },
      execApprovals: { approvers: [789] },
      guilds: {
        main: { users: [111], roles: [222], channels: { general: { users: [333], roles: [444] } } },
      },
    });

    const result = maybeRepairDiscordNumericIds(cfg, "openclaw doctor --fix");
    expect(result.config.channels?.discord).toMatchObject({
      allowFrom: ["123"],
      dm: { allowFrom: ["ok", "99"], groupChannels: ["456"] },
      execApprovals: { approvers: ["789"] },
      guilds: {
        main: {
          users: ["111"],
          roles: ["222"],
          channels: { general: { users: ["333"], roles: ["444"] } },
        },
      },
    });
    expect(result.changes).not.toHaveLength(0);
    expect(result.warnings).toStrictEqual([]);
  });

  it("formats repair guidance for unsafe numeric ids", () => {
    const warnings = collectDiscordNumericIdWarnings({
      hits: [{ path: "channels.discord.allowFrom[0]", entry: 106232522769186816, safe: false }],
      doctorFixCommand: "openclaw doctor --fix",
    });

    expect(warnings[0]).toContain("cannot be auto-repaired");
    expect(warnings[1]).toContain("openclaw doctor --fix");
  });

  it("recommends the supported name-matching config key", async () => {
    const warnings = await discordDoctor.collectMutableAllowlistWarnings?.({
      cfg: { channels: { discord: { allowFrom: ["alice"] } } },
    });
    expect(warnings?.join("\n")).toContain("channels.discord.dangerouslyAllowNameMatching=true");
  });

  it("warns when default env fallback token is missing after migration", async () => {
    const cfg = discordConfig({ allowFrom: ["123"] });

    const missingTokenWarning =
      "- channels.discord: default account has no available bot token, and DISCORD_BOT_TOKEN is absent in this doctor environment. After migration, verify DISCORD_BOT_TOKEN is present in the state-dir .env or configure channels.discord.token / channels.discord.accounts.default.token as a SecretRef.";
    expect(collectDiscordMissingEnvTokenWarnings({ cfg, env: {} })).toStrictEqual([
      missingTokenWarning,
    ]);
    expect(
      collectDiscordMissingEnvTokenWarnings({ cfg, env: { DISCORD_BOT_TOKEN: "Bot tok" } }),
    ).toStrictEqual([]);
    expect(
      await discordDoctor.collectPreviewWarnings?.({
        cfg,
        doctorFixCommand: "openclaw doctor --fix",
        env: {},
      }),
    ).toStrictEqual([missingTokenWarning]);
  });

  it("warns when Discord transcript auto-start cannot choose between voice accounts", async () => {
    const cfg = {
      transcripts: {
        autoStart: [
          { providerId: "discord-voice", guildId: "guild-1", channelId: "channel-1" },
          {
            providerId: "discord-voice",
            accountId: "alpha",
            guildId: "guild-1",
            channelId: "channel-2",
          },
          { providerId: "meeting", meetingUrl: "https://meet.example.test/standup" },
        ],
      },
      channels: {
        discord: {
          accounts: {
            alpha: { token: "alpha-token", voice: { enabled: true } },
            bravo: { token: "bravo-token", voice: { enabled: true } },
          },
        },
      },
    } as unknown as OpenClawConfig;

    const warnings =
      (await discordDoctor.collectPreviewWarnings?.({
        cfg,
        doctorFixCommand: "openclaw doctor --fix",
        env: {},
      })) ?? [];

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("transcripts.autoStart[0]");
    expect(warnings[0]).toContain("Multiple Discord accounts are enabled for voice");
    expect(warnings[0]).toContain("transcripts.autoStart[0].accountId");
    expect(warnings[0]).toContain("channels.discord.defaultAccount");
  });
});
