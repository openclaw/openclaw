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
import type { RemoteSlashCommandCacheEntry } from "./slash-command-catalog.remote.ts";

let refreshSeq = 0;

// Logical session (agent + session key) -> catalog variant (project or execution root).
const remoteSlashCommandCache = new WeakMap<
  GatewayBrowserClient,
  Map<string, Map<string, RemoteSlashCommandCacheEntry>>
>();

type RemoteSlashCommandScope = {
  agentId?: string;
  sessionKey?: string;
  /** Registered project selected by a New session draft; never combined with sessionKey. */
  projectId?: string;
  /**
   * The existing session's execution-root facts. Agent-scoped chat metadata cannot carry
   * that session's project skills, so a scoped session reads its own commands.list.
   */
  sessionSkillScope?: string;
};

function sessionCacheKey(scope: { agentId?: string; sessionKey?: string }): string {
  return JSON.stringify([scope.agentId ?? null, scope.sessionKey ?? null]);
}

async function loadRemoteSlashCommands(
  client: GatewayBrowserClient,
  scope: RemoteSlashCommandScope,
): Promise<SlashCommandDef[]> {
  // Draft projects and existing-session skill scopes are mutually exclusive.
  const variant = scope.projectId ?? scope.sessionSkillScope ?? "";
  const metadata = variant ? undefined : peekChatMetadata(client, scope);
  // Store-held metadata carries app-level invalidation on config changes and logical reconnects,
  // so no TTL applies here. The cache below owns only commands.list-derived entries.
  if (metadata) {
    return buildSlashCommandsFromEntries(metadata.commands);
  }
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
  const session = sessionCacheKey(scope);
  let variants = cache.get(session);
  if (!variants) {
    variants = new Map();
    cache.set(session, variants);
  }
  // Capture the bucket before loading: invalidation must detach even the first pending read.
  try {
    const { loadScopedSlashCommands } = await import("./slash-command-catalog.remote.ts");
    return loadScopedSlashCommands(client, scope, variants, variant);
  } catch {
    return buildFallbackSlashCommands();
  }
}

/**
 * Retires every cached variant of one session. A late commands.list result settles into the
 * detached entry, so it can neither apply nor repopulate the cache.
 */
export function invalidateSessionSlashCommands(
  client: GatewayBrowserClient,
  scope: { agentId?: string; sessionKey: string },
): void {
  refreshSeq += 1;
  remoteSlashCommandCache.get(client)?.delete(sessionCacheKey(scope));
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
}): Promise<void> {
  const seq = ++refreshSeq;
  const agentId = params.agentId?.trim() || undefined;
  const projectId = params.sessionKey ? undefined : params.projectId?.trim() || undefined;
  const commands = params.client
    ? await loadRemoteSlashCommands(params.client, {
        agentId,
        sessionKey: params.sessionKey,
        projectId,
        sessionSkillScope: params.sessionKey ? params.sessionSkillScope || undefined : undefined,
      })
    : undefined;
  if (params.shouldApply?.() === false) {
    return;
  }
  if (seq === refreshSeq) {
    replaceSlashCommands(commands ?? buildFallbackSlashCommands());
  }
  // A split pane still receives its own catalog if another pane updated the composer list.
  if (commands) {
    params.onResolved?.(commands);
  }
}
