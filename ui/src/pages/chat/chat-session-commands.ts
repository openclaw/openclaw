import type { ChatMetadataResult } from "../../lib/chat/chat-metadata-cache.ts";
import {
  applyRemoteSlashCommandsResult,
  invalidateSessionSlashCommands,
  refreshSlashCommands,
} from "../../lib/chat/slash-command-catalog.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { resolveChatAgentId, selectedChatSessionRow } from "./chat-state-route.ts";

const pendingRefreshes = new WeakMap<ChatPageHost, object>();

/** Agent metadata cannot represent a session's project skills or per-chat selections. */
function resolveSessionSkillScope(host: ChatPageHost): string | undefined {
  const row = selectedChatSessionRow(host);
  const skills = row?.toolOverrides?.skills;
  return row && (row.worktree || row.spawnedCwd || skills)
    ? JSON.stringify([row.worktree?.id ?? null, row.spawnedCwd ?? null, skills])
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

export function readChatSessionCommands(host: ChatPageHost) {
  const catalog = host.chatSessionCommandCatalog;
  return catalog && catalog.scope === commandScope(host) ? catalog.commands : undefined;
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
  // A republished agent catalog (config or skill change) also retires the session's copy.
  invalidateSessionSlashCommands(host.client, {
    agentId: resolveChatAgentId(host) ?? undefined,
    sessionKey: host.sessionKey,
  });
  void refreshChatCommands(host);
}
