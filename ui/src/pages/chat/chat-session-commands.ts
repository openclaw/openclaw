import {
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

export function readChatSessionCommands(host: ChatPageHost) {
  const catalog = host.chatSessionCommandCatalog;
  return catalog && catalog.scope === commandScope(host) ? catalog.commands : undefined;
}

export async function refreshChatCommands(host: ChatPageHost, options: { publish?: boolean } = {}) {
  if (
    host.chatMetadataIsPresented?.() === false ||
    selectedChatSessionRow(host)?.sendDisabledReason
  ) {
    return;
  }
  const scope = commandScope(host);
  const client = host.client;
  const refresh = {};
  pendingRefreshes.set(host, refresh);
  return refreshSlashCommands({
    client,
    publish: options.publish,
    agentId: resolveChatAgentId(host),
    sessionKey: host.sessionKey,
    sessionSkillScope: resolveSessionSkillScope(host),
    shouldApply: () =>
      host.chatMetadataIsPresented?.() !== false &&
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

export function invalidateChatCommands(host: ChatPageHost) {
  if (!host.client) {
    return;
  }
  invalidateSessionSlashCommands(host.client, {
    agentId: resolveChatAgentId(host) ?? undefined,
    sessionKey: host.sessionKey,
  });
  void refreshChatCommands(host, { publish: false });
}
