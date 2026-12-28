import { installChannelDmPolicyContractSuite } from "openclaw/plugin-sdk/channel-test-helpers";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  createPluginSetupWizardConfigure,
  createQueuedWizardPrompter,
  runSetupWizardConfigure,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { moveSingleAccountChannelSectionToDefaultAccount } from "openclaw/plugin-sdk/setup";
import { afterEach, describe, expect, it, vi } from "vitest";
import { discordSetupPlugin } from "./channel.setup.js";
import { discordSetupContract } from "./setup-adapter.js";
import { discordSetupWizard } from "./setup-core.js";

const config = (discord: NonNullable<OpenClawConfig["channels"]>["discord"]): OpenClawConfig => ({
  channels: { discord },
});

describe("discordSetupWizard.dmPolicy", () => {
  installChannelDmPolicyContractSuite({
    dmPolicy: discordSetupWizard.dmPolicy!,
    cases: [
      {
        name: "Discord named accounts",
        channel: "discord",
        accountId: "alerts",
        accountConfig: { token: "discord-token" },
        inheritedAllowFrom: ["123"],
      },
    ],
  });
});

describe("discordSetupWizard.status", () => {
  it("uses configured defaultAccount for omitted setup configured state", async () => {
    const configured = await discordSetupWizard.status.resolveConfigured({
      cfg: config({
        defaultAccount: "work",
        token: "discord-root-token",
        accounts: {
          alerts: { token: "discord-alerts-token" },
          work: { token: "" },
        },
      }),
    });

    expect(configured).toBe(false);
  });
});

describe("discordSetupWizard.groupAccess", () => {
  it("writes resolved Discord channel rows to their selected guild and channel", () => {
    const next = discordSetupWizard.groupAccess?.applyAllowlist?.({
      cfg: config({ guilds: { existing: { channels: { keep: { enabled: true } } } } }),
      accountId: "default",
      resolved: [
        {
          input: "OpenClaw/#triage",
          resolved: true,
          guildId: "guild-1",
          channelId: "channel-1",
        },
        { input: "missing", resolved: false },
      ],
    });

    const guilds = next?.channels?.discord?.guilds;
    expect(guilds?.["guild-1"]?.channels?.["channel-1"]).toEqual({ enabled: true });
    expect(guilds?.["*"]).toBeUndefined();
    expect(guilds?.existing?.channels?.keep).toEqual({ enabled: true });
  });
});

describe("Discord setup with existing named accounts", () => {
  afterEach(() => vi.unstubAllEnvs());

  const settings: Parameters<typeof config>[0] = {
    dmPolicy: "allowlist",
    allowFrom: ["123"],
    groupPolicy: "disabled",
    actions: { reactions: false },
  };
  const work = { token: "work-token" };

  it.each<{ name: string; env?: string; discord: Parameters<typeof config>[0] }>([
    { name: "a top-level token", discord: { token: "main-token", accounts: { work } } },
    {
      name: "a protected top-level token",
      discord: {
        token: { source: "env", provider: "default", id: "MAIN_DISCORD" },
        accounts: { work },
      },
    },
    { name: "an environment token", env: "main-token", discord: { accounts: { work } } },
    {
      name: "another default account",
      discord: { defaultAccount: "work", accounts: { default: { token: "main-token" }, work } },
    },
    {
      name: "two named accounts",
      discord: { token: "main-token", accounts: { work, alerts: { token: "alerts-token" } } },
    },
  ])("keeps shared settings in place with $name", async ({ discord, env }) => {
    vi.stubEnv("DISCORD_BOT_TOKEN", env);
    const cfg = config({ ...settings, ...discord });
    const added = discordSetupContract.applyAccountConfig({
      cfg: moveSingleAccountChannelSectionToDefaultAccount({
        cfg,
        channelKey: "discord",
        setupSurface: discordSetupContract,
      }),
      accountId: "ops",
      input: { token: "ops-token" },
    });
    const { prompter, confirm } = createQueuedWizardPrompter({ textValues: ["ops-token"] });
    const guided = await runSetupWizardConfigure({
      configure: createPluginSetupWizardConfigure(discordSetupPlugin),
      cfg,
      prompter,
      accountOverrides: { discord: "ops" },
      options: { secretInputMode: "plaintext" as const },
    });
    for (const next of [added, guided.cfg]) {
      const saved: OpenClawConfig = JSON.parse(JSON.stringify(next));
      const { ops, ...accounts } = saved.channels?.discord?.accounts ?? {};
      expect(ops?.token).toBe("ops-token");
      expect({ ...saved.channels?.discord, enabled: undefined, accounts }).toEqual({
        ...cfg.channels?.discord,
        enabled: undefined,
      });
    }
    expect(confirm).not.toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("token") }),
    );
  });

  it("does not create a default account from the channel name", () => {
    const cfg = config({ name: "Work Bot", accounts: { work } });
    const next = discordSetupContract.applyAccountConfig({
      cfg: moveSingleAccountChannelSectionToDefaultAccount({
        cfg,
        channelKey: "discord",
        setupSurface: discordSetupContract,
      }),
      accountId: "ops",
      input: { token: "ops-token" },
    });
    expect(Object.keys(next.channels?.discord?.accounts ?? {})).toEqual(["work", "ops"]);
    expect(next.channels?.discord?.accounts?.work?.name).toBe("Work Bot");
  });
});
