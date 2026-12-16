import type {
  AgentIdentityResult,
  AgentsListResult,
  GatewaySessionRow,
  SessionsListResult,
} from "../../api/types.ts";
import { resolveAgentAvatarUrl } from "../avatar.ts";
import { isSessionWorking } from "../session-run-state.ts";
import { rosterReply } from "../sessions/navigation.ts";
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
  const summaries = new Map(activity?.map((item) => [item.agentId, item]));
  const loaded = new Set(excludedActivityKeys);
  type Facts = {
    mainKey: string;
    main?: GatewaySessionRow;
    recent?: GatewaySessionRow;
    reply?: GatewaySessionRow["lastAssistantMessage"];
    working?: boolean;
  };
  const facts = new Map<string, Facts>();
  for (const { id } of agents) {
    const mainKey = resolveUiConversationIdentity(
      { agentsList: roster },
      roster.mainKey,
      id,
    ).sessionKey;
    facts.set(id, { mainKey });
  }
  for (const row of rows) {
    if (activity) {
      loaded.add(row.key);
    }
    if (row.archived) {
      continue;
    }
    const item = facts.get(resolveUiSessionRowAgentId(row, roster.defaultId));
    if (!item) {
      continue;
    }
    item.working ||= isSessionWorking(row);
    if (row.key === item.mainKey || (!item.main && row.isMain)) {
      item.main = row;
    }
    if (!item.recent || (row.updatedAt ?? 0) > (item.recent.updatedAt ?? 0)) {
      item.recent = row;
    }
    const message = rosterReply(row);
    if (message && (!item.reply || message.timestamp > item.reply.timestamp)) {
      item.reply = message;
    }
  }
  const offPage = <T extends { key: string }>(item?: T) =>
    item && !loaded.has(item.key) ? item : undefined;
  return agents.map((agent) => {
    const summary = summaries.get(agent.id);
    const offPageRecent = offPage(summary?.recent);
    const reply = offPage(summary?.reply);
    const home = offPage(summary?.main);
    const identity = identityFor(agent.id);
    const name = normalizeAgentLabel(agent, identity);
    const { mainKey, main, recent, reply: lastAssistantMessage, working } = facts.get(agent.id)!;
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
      activeNow: working || Boolean(summary?.activeKeys?.some((key) => !loaded.has(key))),
      lastActiveAt: newest?.updatedAt ?? 0,
      preview: (main ?? home ?? newest)?.lastMessagePreview,
      assistantPreview:
        reply && (!lastAssistantMessage || reply.timestamp > lastAssistantMessage.timestamp)
          ? reply.text
          : lastAssistantMessage?.text,
    };
  });
}
