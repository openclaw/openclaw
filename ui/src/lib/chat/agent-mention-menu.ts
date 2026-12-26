import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { GatewayAgentRow } from "../../api/types.ts";
import { normalizeAgentLabel, resolveAgentTextAvatar } from "../agents/display.ts";
import { resolveAgentAvatarUrl } from "../avatar.ts";
import { normalizeAgentId } from "../sessions/session-key.ts";
import { isMentionableAgent } from "./agent-references.ts";

/** Everything one menu row paints; resolved once so rows stay plain, cheap data. */
export type MentionAgentRow = {
  id: string;
  name: string;
  image: string | null;
  textAvatar: string | null;
};

export const DEFAULT_AGENT_MENTION_LIMIT = 6;

export type AgentMentionRankOptions = {
  /** The session's own agent is never offered. */
  selfAgentId?: string | null;
  /** Ids the plugin prompt owns at the start of the draft; hidden only there. */
  hiddenIds?: ReadonlySet<string>;
  limit?: number;
};

/** Id prefix, then name prefix, then substring; ties sort by name and id. */
export function rankAgentMentions(
  agents: readonly GatewayAgentRow[],
  query: string,
  options: AgentMentionRankOptions = {},
): MentionAgentRow[] {
  const limit = options.limit ?? DEFAULT_AGENT_MENTION_LIMIT;
  const needle = normalizeLowercaseStringOrEmpty(query.trim());
  const self = options.selfAgentId ? normalizeAgentId(options.selfAgentId) : undefined;
  const matches: Array<{ agent: GatewayAgentRow; rank: number; name: string }> = [];
  for (const agent of agents) {
    if (
      !isMentionableAgent(agent) ||
      options.hiddenIds?.has(agent.id) ||
      (self !== undefined && normalizeAgentId(agent.id) === self)
    ) {
      continue;
    }
    const name = normalizeAgentLabel(agent);
    const idKey = normalizeLowercaseStringOrEmpty(agent.id);
    const nameKey = normalizeLowercaseStringOrEmpty(name);
    const rank = !needle || idKey.startsWith(needle) ? 0 : nameKey.startsWith(needle) ? 1 : -1;
    if (rank >= 0) {
      matches.push({ agent, rank, name });
    } else if (idKey.includes(needle) || nameKey.includes(needle)) {
      matches.push({ agent, rank: 2, name });
    }
  }
  matches.sort(
    (a, b) =>
      a.rank - b.rank || a.name.localeCompare(b.name) || a.agent.id.localeCompare(b.agent.id),
  );
  return matches.slice(0, Math.max(0, limit)).map(({ agent, name }) => ({
    id: agent.id,
    name,
    image: resolveAgentAvatarUrl(agent, null),
    textAvatar: resolveAgentTextAvatar(agent, null),
  }));
}
