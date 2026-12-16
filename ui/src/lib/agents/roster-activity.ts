import {
  isSubagentSessionRow,
  isSystemCreatedSessionRow,
} from "../../../../src/shared/session-list-visibility.ts";
import type {
  AgentIdentityResult,
  AgentsListResult,
  GatewaySessionRow,
  SessionsListResult,
} from "../../api/types.ts";
import { resolveAgentAvatarUrl } from "../avatar.ts";
import { isSessionWorking } from "../session-run-state.ts";
import {
  resolveUiConversationIdentity,
  resolveUiSessionRowAgentId,
} from "../sessions/session-key.ts";
import { normalizeAgentLabel, resolveAgentTextAvatar, selectableAgentsList } from "./display.ts";

export function agentRosterCards(
  roster: AgentsListResult | undefined,
  rows: readonly GatewaySessionRow[],
  identityFor: (id: string) => AgentIdentityResult | null = () => null,
  activity?: SessionsListResult["agentActivity"],
  excludedActivityKeys?: Iterable<string>,
) {
  if (!roster) {
    return [];
  }
  const agents = selectableAgentsList(roster).agents;
  if (agents.length === 0) {
    return [];
  }
  const sessionsByAgent = new Map<string, GatewaySessionRow[]>();
  const summaries = new Map(activity?.map((item) => [item.agentId, item]));
  const loaded = new Set(excludedActivityKeys);
  rows.forEach((row) => {
    if (activity) {
      loaded.add(row.key);
    }
    if (row.archived) {
      return;
    }
    const agentId = resolveUiSessionRowAgentId(row, roster.defaultId);
    const sessions = sessionsByAgent.get(agentId) ?? [];
    sessions.push(row);
    sessionsByAgent.set(agentId, sessions);
  });
  const offPage = <T extends { key: string }>(item?: T) =>
    item && !loaded.has(item.key) ? item : undefined;
  return agents.map((agent) => {
    const summary = summaries.get(agent.id);
    const offPageRecent = offPage(summary?.recent);
    const reply = offPage(summary?.reply);
    const home = offPage(summary?.main);
    const identity = identityFor(agent.id);
    const name = normalizeAgentLabel(agent, identity);
    const mainKey = resolveUiConversationIdentity(
      { agentsList: roster },
      roster.mainKey,
      agent.id,
    ).sessionKey;
    const sessions = sessionsByAgent.get(agent.id) ?? [];
    const recent = sessions.reduce<GatewaySessionRow | undefined>(
      (latest, row) => (!latest || (row.updatedAt ?? 0) > (latest.updatedAt ?? 0) ? row : latest),
      undefined,
    );
    const lastAssistantMessage = sessions.reduce<GatewaySessionRow["lastAssistantMessage"]>(
      (latest, row) =>
        row.lastAssistantMessage &&
        !isSubagentSessionRow(row.key, row) &&
        !isSystemCreatedSessionRow(row) &&
        (!latest || row.lastAssistantMessage.timestamp > latest.timestamp)
          ? row.lastAssistantMessage
          : latest,
      undefined,
    );
    const main = sessions.find((row) => row.key === mainKey) ?? sessions.find((row) => row.isMain);
    const newest =
      offPageRecent && offPageRecent.updatedAt > (recent?.updatedAt ?? -1) ? offPageRecent : recent;
    return {
      id: agent.id,
      name,
      role: agent.identity?.theme,
      model: agent.model?.primary,
      avatar: resolveAgentAvatarUrl(agent, identity),
      textAvatar: resolveAgentTextAvatar(agent, identity),
      mainKey,
      activeNow:
        sessions.some(isSessionWorking) ||
        Boolean(summary?.activeKeys?.some((key) => !loaded.has(key))),
      lastActiveAt: newest?.updatedAt ?? 0,
      preview: (main ?? home ?? newest)?.lastMessagePreview,
      assistantPreview:
        reply && (!lastAssistantMessage || reply.timestamp > lastAssistantMessage.timestamp)
          ? reply.text
          : lastAssistantMessage?.text,
    };
  });
}
