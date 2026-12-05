import type { ChatMetadataResult } from "../../lib/chat/chat-metadata-cache.ts";
import {
  applyRemoteSlashCommandsResult,
  invalidateSessionSlashCommands,
  refreshSlashCommands,
} from "../../lib/chat/slash-command-catalog.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { resolveChatAgentId, selectedChatSessionRow } from "./chat-state-route.ts";

/** Agent metadata cannot represent a session's project skills or per-chat selections. */
function resolveSessionSkillScope(host: ChatPageHost): string | undefined {
  const row = selectedChatSessionRow(host);
  return row && (row.worktree || row.spawnedCwd || row.toolOverrides)
    ? JSON.stringify([row.worktree?.id, row.spawnedCwd, row.toolOverrides])
    : undefined;
}

export async function refreshChatCommands(host: ChatPageHost) {
  if (selectedChatSessionRow(host)?.sendDisabledReason) {
    return;
  }
  return refreshSlashCommands({
    client: host.client,
    agentId: resolveChatAgentId(host),
    sessionKey: host.sessionKey,
    sessionSkillScope: resolveSessionSkillScope(host),
  });
}

export function applyChatMetadataCommands(host: ChatPageHost, result: ChatMetadataResult) {
  if (!resolveSessionSkillScope(host) || !host.client) {
    applyRemoteSlashCommandsResult(result);
    return;
  }
  // A republished agent catalog (config or skill change) also retires the session's copy.
  invalidateSessionSlashCommands(host.client, {
    agentId: resolveChatAgentId(host) ?? undefined,
    sessionKey: host.sessionKey,
  });
  void refreshChatCommands(host);
}
