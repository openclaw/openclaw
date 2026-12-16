import type { CommandsListResult } from "../../../../packages/gateway-protocol/src/index.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { canPresentGatewayMethod } from "../gateway-methods.ts";
import {
  buildFallbackSlashCommands,
  buildSlashCommandsFromEntries,
  replaceSlashCommands,
  type SlashCommandDef,
} from "./commands.ts";

let refreshSeq = 0;
const REMOTE_SLASH_COMMAND_CACHE_TTL_MS = 60_000;

type RemoteSlashCommandCacheEntry = {
  commands?: SlashCommandDef[];
  expiresAt: number;
  inFlight?: Promise<SlashCommandDef[]>;
};

const remoteSlashCommandCache = new WeakMap<
  GatewayBrowserClient,
  Map<string, Map<string, RemoteSlashCommandCacheEntry>>
>();

type RemoteSlashCommandScope = {
  agentId?: string;
  sessionKey?: string;
  projectId?: string;
  sessionSkillScope?: string;
};

function sessionCacheKey(scope: { agentId?: string; sessionKey?: string }): string {
  return JSON.stringify([scope.agentId ?? null, scope.sessionKey ?? null]);
}

function loadRemoteSlashCommands(
  client: GatewayBrowserClient,
  scope: RemoteSlashCommandScope,
): Promise<SlashCommandDef[]> {
  const { agentId, sessionKey, projectId } = scope;
  if (
    !canPresentGatewayMethod(client, "commands.list", "operator.read", {
      requireAdvertisement: false,
    })
  ) {
    return Promise.resolve(buildFallbackSlashCommands());
  }
  let cache = remoteSlashCommandCache.get(client);
  if (!cache) {
    cache = new Map();
    remoteSlashCommandCache.set(client, cache);
  }
  let variants = cache.get(sessionCacheKey(scope));
  if (!variants) {
    variants = new Map();
    cache.set(sessionCacheKey(scope), variants);
  }
  const key = JSON.stringify([projectId ?? null, scope.sessionSkillScope ?? null]);
  const cached = variants.get(key);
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
      return buildSlashCommandsFromEntries(result.commands);
    } catch {
      return undefined;
    }
  })()
    .then((commands) => {
      if (commands && sessionKey) {
        entry.commands = commands;
        entry.expiresAt = Date.now() + REMOTE_SLASH_COMMAND_CACHE_TTL_MS;
      }
      return commands ?? cached?.commands ?? buildFallbackSlashCommands();
    })
    .finally(() => {
      delete entry.inFlight;
      if (!sessionKey) {
        variants.delete(key);
      }
    });
  entry.inFlight = inFlight;
  variants.set(key, entry);
  return inFlight;
}

export function resetSlashCommands(): void {
  refreshSeq += 1;
  replaceSlashCommands(buildFallbackSlashCommands());
}

export function clearSlashCommandCache(client: GatewayBrowserClient): void {
  remoteSlashCommandCache.delete(client);
  resetSlashCommands();
}

export function invalidateSessionSlashCommands(
  client: GatewayBrowserClient,
  scope: { agentId?: string; sessionKey: string },
): void {
  refreshSeq += 1;
  remoteSlashCommandCache.get(client)?.delete(sessionCacheKey(scope));
}

export async function refreshSlashCommands(params: {
  client: GatewayBrowserClient | null;
  agentId?: string | null;
  sessionKey?: string;
  projectId?: string;
  sessionSkillScope?: string;
  shouldApply?: () => boolean;
  onResolved?: (commands: readonly SlashCommandDef[]) => void;
}): Promise<void> {
  const seq = ++refreshSeq;
  const agentId = params.agentId?.trim() || undefined;
  const projectId = params.sessionKey ? undefined : params.projectId?.trim() || undefined;
  const pending = params.client
    ? loadRemoteSlashCommands(params.client, {
        agentId,
        sessionKey: params.sessionKey,
        projectId,
        sessionSkillScope: params.sessionKey ? params.sessionSkillScope || undefined : undefined,
      })
    : undefined;
  const cache = params.client ? remoteSlashCommandCache.get(params.client) : undefined;
  const commands = await pending;
  if (
    (params.client && remoteSlashCommandCache.get(params.client) !== cache) ||
    params.shouldApply?.() === false
  ) {
    return;
  }
  if (seq === refreshSeq) {
    replaceSlashCommands(commands ?? buildFallbackSlashCommands());
  }
  if (commands) {
    params.onResolved?.(commands);
  }
}
