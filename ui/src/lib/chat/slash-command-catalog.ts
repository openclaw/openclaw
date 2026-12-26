import type { CommandsListResult } from "../../../../packages/gateway-protocol/src/index.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { canPresentGatewayMethod } from "../gateway-methods.ts";
import { peekChatMetadata } from "./chat-metadata-store.ts";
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
  inFlight?: Promise<SlashCommandDef[] | undefined>;
};

const remoteSlashCommandCache = new WeakMap<
  object,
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
): Promise<SlashCommandDef[] | undefined> {
  const { agentId, sessionKey, projectId } = scope;
  const metadata =
    projectId || scope.sessionSkillScope
      ? undefined
      : peekChatMetadata(client, { agentId, sessionKey });
  if (metadata) {
    return Promise.resolve(buildSlashCommandsFromEntries(metadata.commands));
  }
  if (
    !canPresentGatewayMethod(client, "commands.list", "operator.read", {
      requireAdvertisement: false,
    })
  ) {
    return Promise.resolve(undefined);
  }
  const connection = client.hello ?? client;
  let cache = remoteSlashCommandCache.get(connection);
  if (!cache) {
    cache = new Map();
    remoteSlashCommandCache.set(connection, cache);
  }
  let variants = cache.get(sessionCacheKey(scope));
  if (!variants) {
    variants = new Map();
    cache.set(sessionCacheKey(scope), variants);
  }
  const key = JSON.stringify([projectId ?? null, scope.sessionSkillScope ?? null]);
  const cached = variants.get(key);
  if (cached?.commands && cached.expiresAt > Date.now()) {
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
      if (commands) {
        entry.commands = commands;
        entry.expiresAt = Date.now() + REMOTE_SLASH_COMMAND_CACHE_TTL_MS;
      }
      return commands ?? cached?.commands;
    })
    .finally(() => {
      delete entry.inFlight;
    });
  entry.inFlight = inFlight;
  variants.set(key, entry);
  return inFlight;
}

export function invalidateSessionSlashCommands(
  client: GatewayBrowserClient,
  scope: { agentId?: string; sessionKey?: string },
): void {
  refreshSeq += 1;
  remoteSlashCommandCache.get(client.hello ?? client)?.delete(sessionCacheKey(scope));
}

export function applyRemoteSlashCommandsResult(
  result: CommandsListResult,
): readonly SlashCommandDef[] {
  const commands = buildSlashCommandsFromEntries(result.commands);
  refreshSeq += 1;
  replaceSlashCommands(commands);
  return commands;
}

export async function refreshSlashCommands(params: {
  client: GatewayBrowserClient | null;
  agentId?: string | null;
  sessionKey?: string;
  projectId?: string;
  sessionSkillScope?: string;
  shouldApply?: () => boolean;
  onResolved?: (commands: readonly SlashCommandDef[]) => void;
  onFallback?: (commands: readonly SlashCommandDef[]) => void;
}): Promise<void> {
  const seq = ++refreshSeq;
  const connection = params.client?.hello;
  const agentId = params.agentId?.trim() || undefined;
  const projectId = params.sessionKey ? undefined : params.projectId?.trim() || undefined;
  const commands = params.client
    ? await loadRemoteSlashCommands(params.client, {
        agentId,
        sessionKey: params.sessionKey,
        projectId,
        sessionSkillScope: params.sessionSkillScope || undefined,
      })
    : undefined;
  if (params.client?.hello !== connection || params.shouldApply?.() === false) {
    return;
  }
  const presentation = commands ?? buildFallbackSlashCommands();
  if (seq === refreshSeq) {
    replaceSlashCommands(presentation);
  }
  if (commands) {
    params.onResolved?.(commands);
  } else {
    params.onFallback?.(presentation);
  }
}
