import type { DiscordAccountConfig } from "openclaw/plugin-sdk/config-contracts";

export function selectDiscordLivePolicyConfig(config: DiscordAccountConfig) {
  return {
    groupPolicy: config.groupPolicy,
    dmPolicy: config.dmPolicy,
    allowFrom: config.allowFrom,
    dm: config.dm,
    guilds: config.guilds,
    allowBots: config.allowBots,
    dangerouslyAllowNameMatching: config.dangerouslyAllowNameMatching,
  };
}
