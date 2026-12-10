import type { Result } from "@openclaw/normalization-core/result";
import {
  ErrorCodes,
  errorShape,
  type AgentMention,
  type AgentMentionsDelivery,
  type ErrorShape,
  type HumanMention,
} from "../../../packages/gateway-protocol/src/index.js";
import { isAgentMentionReachable } from "../../agents/agent-mention-instructions.js";
import { listAgentIds } from "../../agents/agent-scope-config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createAgentToAgentPolicy } from "../../plugin-sdk/session-visibility.js";
import { isIncognitoSessionKey, normalizeAgentId } from "../../routing/session-key.js";
import { isReservedSystemAgentId } from "../../system-agent/agent-id.js";
import { operatorRefusalText } from "../operator-refusal.js";
import { resolveOperatorRoleAgents } from "../operator-role-policy.js";
import { normalizeChatMentionSpans } from "./chat-human-mentions.js";
import type { GatewayClient } from "./types.js";

const INVALID_AGENT_MENTIONS =
  "Selected agent mentions no longer match the message. Select the agents again.";

/**
 * Normalize explicit agent selections against the sanitized message. Spans are
 * sorted and deduplicated, must still read `@<agentId>`, and may not overlap a
 * selected person: human and agent mentions stay separate channels.
 */
export function normalizeChatAgentMentions(params: {
  text: string;
  agentMentions: readonly AgentMention[] | undefined;
  sanitizedText: string;
  /** Already-normalized person selections for the same message. */
  humanMentions?: readonly HumanMention[];
}): Result<AgentMention[] | undefined, string> {
  if (!params.agentMentions?.length) {
    return { ok: true, value: undefined };
  }
  const ordered = params.agentMentions
    .toSorted((left, right) => left.start - right.start || left.end - right.end)
    .filter(
      (mention, index, sorted) =>
        index === 0 ||
        mention.start !== sorted[index - 1]!.start ||
        mention.end !== sorted[index - 1]!.end ||
        mention.agentId !== sorted[index - 1]!.agentId,
    );
  if (
    ordered.some(
      (mention) => params.text.slice(mention.start, mention.end) !== `@${mention.agentId}`,
    )
  ) {
    return { ok: false, error: INVALID_AGENT_MENTIONS };
  }
  const spans = normalizeChatMentionSpans(params.text, ordered, params.sanitizedText);
  if (!spans) {
    return { ok: false, error: INVALID_AGENT_MENTIONS };
  }
  const humans = params.humanMentions ?? [];
  if (
    spans.some((span) => humans.some((human) => span.start < human.end && human.start < span.end))
  ) {
    return { ok: false, error: "An agent mention cannot overlap a selected person." };
  }
  return {
    ok: true,
    value: ordered.map((mention, index) => ({
      agentId: mention.agentId,
      start: spans[index]!.start,
      end: spans[index]!.end,
    })),
  };
}

/**
 * Admit addressed agents with the same roster and role policy `agents.list` applies.
 * The mentioned agent is reached later through the policy-gated agent-to-agent tool,
 * so this check never grants access the caller's role does not already have.
 */
export function authorizeChatAgentMentions(params: {
  cfg: OpenClawConfig;
  client: GatewayClient | null;
  sessionKey: string;
  sessionAgentId: string;
  agentMentions: readonly AgentMention[];
}): ErrorShape | undefined {
  if (isIncognitoSessionKey(params.sessionKey)) {
    return errorShape(
      ErrorCodes.INVALID_REQUEST,
      "agent mentions are unavailable in incognito sessions",
    );
  }
  const sessionAgentId = normalizeAgentId(params.sessionAgentId);
  const configured = new Set(listAgentIds(params.cfg));
  const allowed = resolveOperatorRoleAgents(params.client, params.cfg);
  for (const { agentId } of params.agentMentions) {
    if (agentId === sessionAgentId) {
      return errorShape(
        ErrorCodes.INVALID_REQUEST,
        "An agent cannot be mentioned in its own session. Remove the mention and send again.",
      );
    }
    if (!configured.has(agentId) || isReservedSystemAgentId(agentId)) {
      return errorShape(
        ErrorCodes.INVALID_REQUEST,
        `Agent "${agentId}" is not available to mention. Refresh the agent list and select again.`,
      );
    }
    if (allowed && !allowed.includes(agentId)) {
      return errorShape(
        ErrorCodes.FORBIDDEN,
        operatorRefusalText("agent-not-in-role", `mention agent "${agentId}"`),
        { details: { reason: "agent-mention-unauthorized" } },
      );
    }
  }
  return undefined;
}

/** The `chat.send` acknowledgment hint for an accepted send with agent mentions. */
export function resolveAgentMentionsDelivery(
  cfg: OpenClawConfig,
  requesterAgentId: string,
  agentMentions: readonly AgentMention[] | undefined,
): AgentMentionsDelivery | undefined {
  if (!agentMentions?.length) {
    return undefined;
  }
  const policy = createAgentToAgentPolicy(cfg);
  return agentMentions.every(({ agentId }) =>
    isAgentMentionReachable(cfg, requesterAgentId, agentId, policy),
  )
    ? "delegated"
    : "unavailable";
}
