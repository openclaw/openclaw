import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createAgentToAgentPolicy } from "../plugin-sdk/session-visibility.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { resolveAgentEntry } from "./agent-scope-config.js";
import { resolveConversationCapabilityProfile } from "./conversation-capability-profile.js";
import { isConversationToolAllowed } from "./conversation-tool-policy-pipeline.js";
import type { RuntimeContextFragment } from "./internal-runtime-context.js";
import { isRuntimeToolAllowed } from "./tool-policy-match.js";

export type AgentMentionTarget = { agentId: string; name?: string };

const MAX_AGENT_MENTION_NAME_LENGTH = 64;

/** Whether `tools.agentToAgent` lets the requester agent send to the addressed agent. */
export function isAgentMentionReachable(
  cfg: OpenClawConfig,
  requesterAgentId: string,
  targetAgentId: string,
  policy = createAgentToAgentPolicy(cfg),
): boolean {
  const requester = normalizeAgentId(requesterAgentId);
  const target = normalizeAgentId(targetAgentId);
  return (
    policy.enabled &&
    policy.isAllowed(requester, target) &&
    policy.resolveSendAccess?.(requester, target) !== false
  );
}

/** Configured display name, reduced to one plain line that cannot break the instruction. */
function readAgentMentionName(cfg: OpenClawConfig, agentId: string): string | undefined {
  const entry = resolveAgentEntry(cfg, agentId);
  const name =
    normalizeOptionalString(entry?.name) ?? normalizeOptionalString(entry?.identity?.name);
  const plain = (
    name === undefined
      ? undefined
      : Array.from(name, (char) => {
          const code = char.charCodeAt(0);
          return code < 0x20 || code === 0x7f || char === "`" ? " " : char;
        }).join("")
  )
    ?.replace(/\s+/gu, " ")
    .trim()
    .slice(0, MAX_AGENT_MENTION_NAME_LENGTH);
  return plain && plain !== agentId ? plain : undefined;
}

/** One target per addressed agent, in message order, labeled from current config. */
export function resolveAgentMentionTargets(
  cfg: OpenClawConfig,
  mentions: readonly { agentId: string }[] | undefined,
): AgentMentionTarget[] {
  const seen = new Set<string>();
  const targets: AgentMentionTarget[] = [];
  for (const mention of mentions ?? []) {
    const agentId = normalizeAgentId(mention.agentId);
    if (seen.has(agentId)) {
      continue;
    }
    seen.add(agentId);
    const name = readAgentMentionName(cfg, agentId);
    targets.push({ agentId, ...(name ? { name } : {}) });
  }
  return targets;
}

function describeTarget(target: AgentMentionTarget): string {
  return target.name ? `\`${target.agentId}\` (${target.name})` : `\`${target.agentId}\``;
}

/**
 * Whether this run's tool surface can include `sessions_send`. It mirrors the run's
 * explicit tool switches and the agent's configured tool policy. The final tool set is
 * still enforced when tools are assembled; an unknown answer reports the agent unreachable
 * rather than inviting a delegation the run cannot perform.
 */
export function isSessionsSendAvailableForRun(params: {
  cfg: OpenClawConfig;
  agentId: string;
  disableTools?: boolean;
  toolsAllow?: readonly string[];
  modelProvider?: string;
  modelId?: string;
}): boolean {
  if (params.disableTools === true || !isRuntimeToolAllowed("sessions_send", params.toolsAllow)) {
    return false;
  }
  try {
    return isConversationToolAllowed(
      resolveConversationCapabilityProfile({
        config: params.cfg,
        agentId: params.agentId,
        modelProvider: params.modelProvider,
        modelId: params.modelId,
      }),
      "sessions_send",
    );
  } catch {
    return false;
  }
}

function listTargets(targets: readonly AgentMentionTarget[]): string {
  return targets.map(describeTarget).join(", ");
}

/**
 * Builds the trusted, model-only routing instruction for agents the user addressed.
 * Delegation goes through the visible, policy-gated `sessions_send` tool; this never
 * grants reach that `tools.agentToAgent` or the run's tool policy does not allow.
 */
export function buildAgentMentionInstruction(params: {
  cfg: OpenClawConfig;
  requesterAgentId: string;
  targets: readonly AgentMentionTarget[];
  /** Whether `sessions_send` is in this run's effective tool set. */
  sessionsSendAvailable: boolean;
}): RuntimeContextFragment | undefined {
  const requester = normalizeAgentId(params.requesterAgentId);
  const targets = params.targets.filter((target) => target.agentId !== requester);
  if (targets.length === 0) {
    return undefined;
  }
  const policy = createAgentToAgentPolicy(params.cfg);
  const reachable: AgentMentionTarget[] = [];
  const unreachable: AgentMentionTarget[] = [];
  for (const target of targets) {
    const allowed =
      params.sessionsSendAvailable &&
      isAgentMentionReachable(params.cfg, requester, target.agentId, policy);
    (allowed ? reachable : unreachable).push(target);
  }
  const lines: string[] = [];
  if (reachable.length > 0) {
    lines.push(
      `The user addressed ${reachable.length === 1 ? "agent" : "agents"} ${listTargets(reachable)} in this message.`,
      "Delegate the part of the request meant for each addressed agent with `sessions_send`, passing its `agentId`, then relay the reply to the user.",
    );
  }
  if (unreachable.length > 0) {
    lines.push(
      `The user addressed ${listTargets(unreachable)}, but ${unreachable.length === 1 ? "that agent is" : "those agents are"} not reachable from this session (agent-to-agent messaging is disabled or not allowed here).`,
      "Do not attempt delegation; tell the user the request could not be passed on and answer what you can yourself.",
    );
  }
  return { kind: "runtime-instruction", text: lines.join(" ") };
}
