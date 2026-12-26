import type { ChatMetadataResult } from "../../lib/chat/chat-metadata-cache.ts";
import {
  applyRemoteSlashCommandsResult,
  invalidateSessionSlashCommands,
  refreshSlashCommands,
} from "../../lib/chat/slash-command-catalog.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { resolveChatAgentId, selectedChatSessionRow } from "./chat-state-route.ts";

const pendingRefreshes = new WeakMap<ChatPageHost, object>();

function resolveSessionSkillScope(host: ChatPageHost): string | undefined {
  const row = selectedChatSessionRow(host);
  return row && (row.worktree || row.spawnedCwd || row.toolOverrides)
    ? JSON.stringify([row.worktree?.id, row.spawnedCwd, row.toolOverrides])
    : undefined;
}

function commandScope(host: ChatPageHost): string {
  return JSON.stringify([
    host.connectionEpoch,
    host.sessionKey,
    resolveChatAgentId(host),
    resolveSessionSkillScope(host),
  ]);
}

export function readChatSessionCatalog(host: ChatPageHost) {
  const catalog = host.chatSessionCommandCatalog;
  return catalog && catalog.scope === commandScope(host) ? catalog : undefined;
}

export function readChatSessionCommands(host: ChatPageHost) {
  const catalog = readChatSessionCatalog(host);
  return catalog?.commands ?? catalog?.fallback;
}

export async function refreshChatCommands(host: ChatPageHost) {
  if (selectedChatSessionRow(host)?.sendDisabledReason) {
    return;
  }
  const scope = commandScope(host);
  const client = host.client;
  const refresh = {};
  pendingRefreshes.set(host, refresh);
  return refreshSlashCommands({
    client,
    agentId: resolveChatAgentId(host),
    sessionKey: host.sessionKey,
    sessionSkillScope: resolveSessionSkillScope(host),
    shouldApply: () =>
      pendingRefreshes.get(host) === refresh &&
      host.client === client &&
      commandScope(host) === scope,
    onFallback: (fallback) => {
      if (host.chatSessionCommandCatalog?.scope !== scope) {
        host.chatSessionCommandCatalog = { scope, fallback };
      }
    },
    onResolved: (commands) => {
      if (commands !== readChatSessionCommands(host)) {
        host.chatSessionCommandCatalog = { scope, commands };
      }
    },
  });
}

export function applyChatMetadataCommands(host: ChatPageHost, result: ChatMetadataResult) {
  if (!resolveSessionSkillScope(host) || !host.client) {
    pendingRefreshes.delete(host);
    host.chatSessionCommandCatalog = {
      scope: commandScope(host),
      commands: applyRemoteSlashCommandsResult(result),
    };
    return;
  }
  invalidateSessionSlashCommands(host.client, {
    agentId: resolveChatAgentId(host) ?? undefined,
    sessionKey: host.sessionKey,
  });
  void refreshChatCommands(host);
}
