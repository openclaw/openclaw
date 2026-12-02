import { isSubagentSessionKey } from "../../routing/session-key.js";
import { hashCliSessionText } from "../cli-session.js";
import {
  resolveSubagentStandingInstructions,
  splitSessionExtraSystemPrompt,
} from "../subagents/spawn/subagent-standing-instructions.js";
import type { RunCliAgentParams } from "./types.js";

/**
 * A CLI turn's extra system prompt and the session-stable facts its native session is bound to.
 * A subagent's prompt carries its standing policy whichever turn woke it (spawn task, parent
 * message, background completion); the waking turn's context goes with that turn, as in
 * embedded runs.
 */
export async function resolveCliSessionPromptFacts(
  params: RunCliAgentParams,
  options: { agentId: string; skipSubagentPolicy: boolean },
) {
  const subagentInstructions = options.skipSubagentPolicy
    ? undefined
    : await resolveSubagentStandingInstructions({
        sessionKey: params.sessionKey,
        agentId: options.agentId,
        config: params.config,
        spawnDepth: params.sessionEntry?.spawnDepth,
        spawnMode: params.sessionEntry?.subagentSpawnMode,
        cleanupBundleMcpOnRunEnd: params.cleanupBundleMcpOnRunEnd,
      });
  const subagentPrompt = subagentInstructions
    ? splitSessionExtraSystemPrompt({ ...params, standingInstructions: subagentInstructions })
    : undefined;
  const runParams: RunCliAgentParams = subagentPrompt?.turnInstructions.length
    ? {
        ...params,
        runtimeContextFragments: [
          ...subagentPrompt.turnInstructions,
          ...(params.runtimeContextFragments ?? []),
        ],
      }
    : params;
  const extraSystemPrompt = (subagentPrompt?.persistent ?? params.extraSystemPrompt)?.trim() ?? "";
  const bindingFacts = params.cliSessionBindingFacts;
  // A subagent's prompt is its standing policy, which turn producers' static facts don't carry.
  const bindingExtraSystemPromptStatic = subagentPrompt
    ? undefined
    : (bindingFacts?.extraSystemPromptStatic ?? params.extraSystemPromptStatic);
  const baseExtraSystemPromptHash =
    bindingExtraSystemPromptStatic !== undefined
      ? hashCliSessionText(bindingExtraSystemPromptStatic.trim() || undefined)
      : hashCliSessionText(extraSystemPrompt);
  const requireExplicitMessageTarget =
    params.requireExplicitMessageTarget ?? isSubagentSessionKey(params.sessionKey);
  const hasCliSessionBindingFacts = bindingFacts !== undefined;
  // Per-turn background restrictions must not replace the session-stable binding policy.
  const bindingRequireExplicitMessageTarget =
    bindingFacts?.requireExplicitMessageTarget ??
    (hasCliSessionBindingFacts
      ? isSubagentSessionKey(params.sessionKey)
      : requireExplicitMessageTarget);
  const bindingSourceReplyDeliveryMode = hasCliSessionBindingFacts
    ? bindingFacts.sourceReplyDeliveryMode
    : params.sourceReplyDeliveryMode;
  const hasBindingMessageToolPolicy =
    bindingSourceReplyDeliveryMode !== undefined ||
    bindingRequireExplicitMessageTarget ||
    (bindingFacts ?? params).requireExplicitMessageTarget !== undefined;
  const messageToolPolicyHash = hasBindingMessageToolPolicy
    ? hashCliSessionText(
        JSON.stringify({
          sourceReplyDeliveryMode: bindingSourceReplyDeliveryMode,
          requireExplicitMessageTarget: bindingRequireExplicitMessageTarget,
        }),
      )
    : undefined;
  return {
    params: runParams,
    extraSystemPrompt,
    baseExtraSystemPromptHash,
    requireExplicitMessageTarget,
    bindingRequireExplicitMessageTarget,
    bindingSourceReplyDeliveryMode,
    messageToolPolicyHash,
  };
}
