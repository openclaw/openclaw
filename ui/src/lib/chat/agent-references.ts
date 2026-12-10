import {
  AGENT_MENTION_ID_PATTERN,
  MAX_AGENT_MENTIONS,
} from "../../../../packages/gateway-protocol/src/agent-mention-limits.js";
import { findMarkdownCodeRegions } from "../../../../packages/markdown-core/src/markdown-code-regions.js";
import { normalizeAgentId } from "../sessions/session-key.ts";
import type { HumanMention } from "./chat-types.ts";

export { MAX_AGENT_MENTIONS as AGENT_MENTION_LIMIT } from "../../../../packages/gateway-protocol/src/agent-mention-limits.js";

/** Agent selection spans bound to the submitted text; shaped like the `chat.send` wire field. */
export type AgentReference = { agentId: string; start: number; end: number };

/** The roster fields mention discovery needs; `agents.list` rows satisfy it. */
export type AgentMentionRosterEntry = {
  id: string;
  kind?: "agent" | "system";
  status?: "degraded";
};

export type AgentReferenceOptions = {
  /** Explicit person selections own their text; an agent never reads inside them. */
  humanMentions?: readonly HumanMention[];
  /** Plugin ids that own a leading `@id` (the plugin prompt slot reads only position 0). */
  pluginIds?: ReadonlySet<string> | readonly string[];
  /** The session's own agent: mentioning it is a no-op. */
  selfAgentId?: string | null;
};

const agentIdPattern = new RegExp(AGENT_MENTION_ID_PATTERN, "u");
// `@` opens a mention only at the start or after whitespace and prose punctuation. A period
// closes it only at the end of a sentence, so `@designer.com` stays a domain.
const MENTION = /(?<![\w@./])@([a-z0-9][a-z0-9_-]{0,63})(?=$|[\s,;:!?)\]]|\.(?=$|\s))/gu;

/** Agents the composer may offer and the gateway will accept: ordinary, healthy roster rows. */
export function isMentionableAgent(agent: AgentMentionRosterEntry): boolean {
  return agent.kind !== "system" && agent.status !== "degraded" && agentIdPattern.test(agent.id);
}

/**
 * Presentation and wire derivation from canonical text. Like `$skill` references, agent
 * chips are never stored: drafts, outbox and undo carry plain text, and chips re-derive from
 * it plus the current roster. Code, quotes, escapes, emails, paths, URLs, unknown ids,
 * the session's own agent and person selections never become references.
 */
export function readAgentReferences(
  text: string,
  roster: readonly AgentMentionRosterEntry[] | undefined,
  options: AgentReferenceOptions = {},
): AgentReference[] {
  if (!text.includes("@") || !roster?.length || text.trimStart().startsWith("/")) {
    return [];
  }
  const known = new Set<string>();
  for (const agent of roster) {
    if (isMentionableAgent(agent)) {
      known.add(agent.id);
    }
  }
  if (!known.size) {
    return [];
  }
  const self = options.selfAgentId ? normalizeAgentId(options.selfAgentId) : undefined;
  const pluginIds = options.pluginIds ? new Set(options.pluginIds) : undefined;
  const humans = options.humanMentions ?? [];
  const candidates: AgentReference[] = [];
  for (const match of text.matchAll(MENTION)) {
    const agentId = match[1]!;
    const start = match.index;
    const end = start + agentId.length + 1;
    if (
      !known.has(agentId) ||
      (self !== undefined && normalizeAgentId(agentId) === self) ||
      // The plugin prompt owns `@id` only at the very start of the draft.
      (start === 0 && pluginIds?.has(agentId)) ||
      humans.some((mention) => start < mention.end && end > mention.start)
    ) {
      continue;
    }
    let escapes = 0;
    for (let at = start - 1; at >= 0 && text[at] === "\\"; at--) {
      escapes++;
    }
    if (escapes % 2) {
      continue;
    }
    const lineStart = text.lastIndexOf("\n", start - 1) + 1;
    if (/^\s*>/u.test(text.slice(lineStart, start))) {
      continue;
    }
    candidates.push({ agentId, start, end });
  }
  if (!candidates.length) {
    return candidates;
  }
  const code = findMarkdownCodeRegions(text);
  return candidates
    .filter(({ start }) => !code.some((region) => region.start <= start && start < region.end))
    .slice(0, MAX_AGENT_MENTIONS);
}

/** Stored or replayed spans are untrusted: keep only ordered, non-overlapping `@id` tokens that
 * still read exactly as submitted, and never more than the wire limit. */
export function readAgentMentionSpans(
  text: string,
  value: unknown,
): readonly AgentReference[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_AGENT_MENTIONS) {
    return undefined;
  }
  const spans: AgentReference[] = [];
  let previousEnd = 0;
  for (const entry of value as unknown[]) {
    if (typeof entry !== "object" || entry === null) {
      return undefined;
    }
    const { agentId, start, end } = entry as Partial<AgentReference>;
    if (
      typeof agentId !== "string" ||
      !agentIdPattern.test(agentId) ||
      typeof start !== "number" ||
      typeof end !== "number" ||
      !Number.isSafeInteger(start) ||
      start < previousEnd ||
      end !== start + agentId.length + 1 ||
      text.slice(start, end) !== `@${agentId}`
    ) {
      return undefined;
    }
    spans.push({ agentId, start, end });
    previousEnd = end;
  }
  return spans;
}
