import type { CommandsListResult } from "../../../../packages/gateway-protocol/src/index.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { canPresentGatewayMethod } from "../gateway-methods.ts";
import {
  resolveUiConversationIdentity,
  type UiSessionDefaultsHost,
} from "../sessions/session-key.ts";
import {
  buildFallbackSlashCommands,
  buildSlashCommandsFromEntries,
  replaceSlashCommands,
  type SlashCommandDef,
} from "./commands.ts";

type SlashCommandOwner = {
  client: GatewayBrowserClient | null;
  scope: string;
  variant: string;
};
let activeOwner: SlashCommandOwner | undefined;
const REMOTE_SLASH_COMMAND_CACHE_TTL_MS = 60_000;

type RemoteSlashCommandCacheEntry = {
  commands?: SlashCommandDef[];
  expiresAt: number;
  inFlight?: Promise<SlashCommandDef[] | undefined>;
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

function variantCacheKey(scope: RemoteSlashCommandScope): string {
  return JSON.stringify([scope.projectId ?? null, scope.sessionSkillScope ?? null]);
}

function sameCommandOwner(left: SlashCommandOwner | undefined, right: SlashCommandOwner): boolean {
  return Boolean(
    left &&
    left.client === right.client &&
    left.scope === right.scope &&
    left.variant === right.variant,
  );
}

function sessionCacheKey(
  scope: { agentId?: string; sessionKey?: string },
  defaults: UiSessionDefaultsHost,
): string {
  const resolved = scope.sessionKey
    ? resolveUiConversationIdentity(defaults, scope.sessionKey, scope.agentId)
    : scope;
  return JSON.stringify([scope.agentId ?? resolved.agentId ?? null, resolved.sessionKey ?? null]);
}

function loadRemoteSlashCommands(
  client: GatewayBrowserClient,
  scope: RemoteSlashCommandScope,
): SlashCommandDef[] | Promise<SlashCommandDef[] | undefined> {
  const { agentId, sessionKey, projectId } = scope;
  if (
    !canPresentGatewayMethod(client, "commands.list", "operator.read", {
      requireAdvertisement: false,
    })
  ) {
    return buildFallbackSlashCommands();
  }
  let cache = remoteSlashCommandCache.get(client);
  if (!cache) {
    cache = new Map();
    remoteSlashCommandCache.set(client, cache);
  }
  const scopeKey = sessionCacheKey(scope, { hello: client.hello });
  let variants = cache.get(scopeKey);
  if (!variants) {
    variants = new Map();
    cache.set(scopeKey, variants);
  }
  const key = variantCacheKey(scope);
  const cached = variants.get(key);
  const now = Date.now();
  if (cached?.commands && cached.expiresAt > now) {
    return cached.commands;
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
      return commands ?? cached?.commands;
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

function resetSlashCommands(): void {
  activeOwner = undefined;
  replaceSlashCommands(buildFallbackSlashCommands());
}

export function clearSlashCommandCache(
  client: GatewayBrowserClient,
  scope?: Pick<RemoteSlashCommandScope, "agentId" | "sessionKey">,
  defaults: UiSessionDefaultsHost = { hello: client.hello },
): void {
  const [agentId, sessionKey]: readonly unknown[] = JSON.parse(
    sessionCacheKey(scope ?? {}, defaults),
  );
  const matchesScope = (key: string) => {
    const [cachedAgentId, cachedSessionKey]: readonly unknown[] = JSON.parse(key);
    return (
      (agentId === null || cachedAgentId === agentId) &&
      (sessionKey === null || cachedSessionKey === sessionKey)
    );
  };
  if (agentId === null && sessionKey === null) {
    remoteSlashCommandCache.delete(client);
  } else {
    const cache = remoteSlashCommandCache.get(client);
    for (const key of cache?.keys() ?? []) {
      if (matchesScope(key)) {
        cache?.delete(key);
      }
    }
  }
  if (activeOwner?.client === client && matchesScope(activeOwner.scope)) {
    resetSlashCommands();
  }
}

export function invalidateSessionSlashCommands(
  client: GatewayBrowserClient,
  scope: { agentId?: string; sessionKey: string },
  defaults: UiSessionDefaultsHost = { hello: client.hello },
): void {
  const key = sessionCacheKey(scope, defaults);
  remoteSlashCommandCache.get(client)?.delete(key);
  if (activeOwner?.client === client && activeOwner.scope === key) {
    replaceSlashCommands(buildFallbackSlashCommands());
  }
}

export function matchSlashCommandCatalogOwner(
  client: GatewayBrowserClient,
  scope: RemoteSlashCommandScope,
): "current" | "other" | "none" {
  if (!activeOwner) {
    return "none";
  }
  return sameCommandOwner(activeOwner, {
    client,
    scope: sessionCacheKey(scope, { hello: client.hello }),
    variant: variantCacheKey(scope),
  })
    ? "current"
    : "other";
}

export async function refreshSlashCommands(params: {
  client: GatewayBrowserClient | null;
  agentId?: string | null;
  sessionKey?: string;
  projectId?: string;
  sessionSkillScope?: string;
  publish?: boolean;
  shouldApply?: () => boolean;
  onResolved?: (commands: readonly SlashCommandDef[], loaded: boolean) => void;
}): Promise<void> {
  const agentId = params.agentId?.trim() || undefined;
  const projectId = params.sessionKey ? undefined : params.projectId?.trim() || undefined;
  const scope = {
    agentId,
    sessionKey: params.sessionKey,
    projectId,
    sessionSkillScope: params.sessionKey ? params.sessionSkillScope || undefined : undefined,
  };
  const owner: SlashCommandOwner = {
    client: params.client,
    scope: sessionCacheKey(scope, { hello: params.client?.hello }),
    variant: variantCacheKey(scope),
  };
  const publish = params.publish !== false;
  const pending = params.client ? loadRemoteSlashCommands(params.client, scope) : undefined;
  if (publish && !Array.isArray(pending)) {
    const changed = !sameCommandOwner(activeOwner, owner);
    activeOwner = owner;
    if (changed) {
      replaceSlashCommands(buildFallbackSlashCommands());
    }
  }
  const cache = params.client
    ? remoteSlashCommandCache.get(params.client)?.get(owner.scope)
    : undefined;
  const commands = Array.isArray(pending) ? pending : await pending;
  if (
    (params.client && remoteSlashCommandCache.get(params.client)?.get(owner.scope) !== cache) ||
    params.shouldApply?.() === false
  ) {
    return;
  }
  const resolvedCommands = commands ?? buildFallbackSlashCommands();
  if (publish && Array.isArray(pending)) {
    activeOwner = owner;
  }
  if (publish ? activeOwner === owner : sameCommandOwner(activeOwner, owner)) {
    replaceSlashCommands(resolvedCommands);
  }
  if (params.client) {
    params.onResolved?.(resolvedCommands, commands !== undefined);
  }
}
