import type { CommandsListResult } from "../../../../packages/gateway-protocol/src/index.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import {
  buildFallbackSlashCommands,
  buildSlashCommandsFromEntries,
  type SlashCommandDef,
} from "./commands.ts";

const REMOTE_SLASH_COMMAND_CACHE_TTL_MS = 60_000;

export type RemoteSlashCommandCacheEntry = {
  commands?: SlashCommandDef[];
  expiresAt: number;
  inFlight?: Promise<SlashCommandDef[]>;
};

export function loadScopedSlashCommands(
  client: GatewayBrowserClient,
  scope: { agentId?: string; sessionKey?: string; projectId?: string },
  variants: Map<string, RemoteSlashCommandCacheEntry>,
  variant: string,
): Promise<SlashCommandDef[]> {
  const { agentId, sessionKey, projectId } = scope;
  const cached = variants.get(variant);
  const now = Date.now();
  if (cached?.commands && cached.expiresAt > now) {
    return Promise.resolve(cached.commands);
  }
  if (cached?.inFlight) {
    return cached.inFlight;
  }
  const entry: RemoteSlashCommandCacheEntry = {
    commands: cached?.commands,
    expiresAt: cached?.expiresAt ?? 0,
  };
  const inFlight = (async () => {
    try {
      const result = await client.request<CommandsListResult>("commands.list", {
        ...(agentId ? { agentId } : {}),
        ...(sessionKey ? { sessionKey } : {}),
        ...(projectId ? { projectId } : {}),
        includeArgs: true,
        scope: "text",
      });
      entry.commands = buildSlashCommandsFromEntries(result.commands);
      entry.expiresAt = Date.now() + REMOTE_SLASH_COMMAND_CACHE_TTL_MS;
    } catch {
      // Keep the last successful catalog when the refresh fails.
    }
    return entry.commands ?? buildFallbackSlashCommands();
  })().finally(() => {
    delete entry.inFlight;
  });
  entry.inFlight = inFlight;
  variants.set(variant, entry);
  return inFlight;
}
