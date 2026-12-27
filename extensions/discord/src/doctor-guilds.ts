import type { DiscordGuildEntry, OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { inspectDiscordAccount } from "./account-inspect.js";
import { listDiscordAccountIds } from "./accounts.js";
import { resolveDiscordDirectoryLookupTimeoutMs } from "./api.js";
import { listGuilds } from "./guilds.js";
import { normalizeDiscordSlug } from "./monitor/allow-list.js";

type GuildScope = {
  guilds: Record<string, DiscordGuildEntry>;
  entry: DiscordGuildEntry;
  name: string;
  path: string;
};

export function namedGuildRules(cfg: OpenClawConfig): GuildScope[] {
  const discord = cfg.channels?.discord;
  const rules: GuildScope[] = [];
  const add = (guilds: Record<string, DiscordGuildEntry> | undefined, accountKey?: string) => {
    if (!guilds) {
      return;
    }
    for (const [name, entry] of Object.entries(guilds)) {
      if (name === "*" || /^\d+$/.test(name)) {
        continue;
      }
      const scope =
        accountKey === undefined
          ? "channels.discord"
          : `channels.discord.accounts[${JSON.stringify(accountKey)}]`;
      rules.push({
        guilds,
        entry,
        name,
        path: `${scope}.guilds[${JSON.stringify(name)}]`.replace(/\p{Cc}/gu, " "),
      });
    }
  };
  if (discord) {
    add(discord.guilds);
    for (const [key, account] of Object.entries(discord.accounts ?? {})) {
      add(account.guilds, key);
    }
  }
  return rules;
}

export function guildIdGuidance(path: string, doctorFixCommand: string): string {
  return `- ${path} uses a server name. Rename the key to the numeric server ID in your config or run "${doctorFixCommand}" interactively.`;
}

export async function collectDiscordGuildCollisionWarnings(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
) {
  const rules = namedGuildRules(cfg);
  const warnings: string[] = [];
  if (!rules.length) {
    return warnings;
  }
  for (const accountKey of listDiscordAccountIds(cfg)) {
    const account = inspectDiscordAccount({
      cfg,
      accountId: accountKey,
      envToken: env.DISCORD_BOT_TOKEN,
    });
    const { accountId } = account;
    const effectiveRules = rules.filter(({ guilds }) => guilds === account.config.guilds);
    if (!account.enabled || !effectiveRules.length) {
      continue;
    }
    let guilds;
    try {
      if (!account.token) {
        throw new Error("Discord token unavailable");
      }
      const { createNonExitingRuntime } = await import("openclaw/plugin-sdk/runtime-env");
      const { resolveDiscordRestFetch } = await import("./monitor/rest-fetch.js");
      guilds = await listGuilds(
        account.token,
        resolveDiscordRestFetch(account.config.proxy, createNonExitingRuntime()),
        {
          allPages: true,
          timeoutMs: resolveDiscordDirectoryLookupTimeoutMs(cfg),
        },
      );
    } catch {
      warnings.push(
        `- Discord account ${JSON.stringify(accountId)}: could not check the server directory for name collisions. Check the bot credentials and connection, or replace the name keys with server IDs manually.`,
      );
      continue;
    }
    for (const rule of effectiveRules) {
      const slug = normalizeDiscordSlug(rule.name);
      const matches = new Set(guilds.filter((g) => slug && g.slug === slug).map((g) => g.id));
      if (matches.size > 1) {
        warnings.push(
          `- Discord account ${JSON.stringify(accountId)}: ${rule.path} matches multiple servers (${[...matches].toSorted().join(", ")}). Replace the name with the intended numeric server ID.`,
        );
      }
    }
  }
  return warnings;
}
