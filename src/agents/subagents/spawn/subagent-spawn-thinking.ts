import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeThinkLevel } from "../../../auto-reply/thinking.shared.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import type { ResolvedAgentConfig } from "../../agent-scope-config.js";

type SubagentThinkingByModel = Record<string, string> | undefined;

/**
 * Candidate `subagents.thinkingByModel` keys for a resolved model ref, most specific
 * first: the exact `provider/model` ref, the bare model id, then the `"*"` wildcard.
 */
function thinkingByModelKeys(model?: string): string[] {
  const trimmed = normalizeOptionalString(model);
  if (!trimmed) {
    return ["*"];
  }
  const slash = trimmed.indexOf("/");
  const bare = slash > 0 && slash < trimmed.length - 1 ? trimmed.slice(slash + 1) : trimmed;
  return bare !== trimmed ? [trimmed, bare, "*"] : [trimmed, "*"];
}

/**
 * First model-scoped subagent default across the given scopes in order (requester,
 * target, defaults). Within one scope the exact ref, bare model id, then `"*"` win.
 */
function resolveThinkingByModel(params: {
  model?: string;
  scopes: SubagentThinkingByModel[];
}): string | undefined {
  const keys = thinkingByModelKeys(params.model);
  for (const scope of params.scopes) {
    if (!scope) {
      continue;
    }
    for (const key of keys) {
      const hit = normalizeOptionalString(scope[key]);
      if (hit) {
        return hit;
      }
    }
  }
  return undefined;
}

export function resolveSubagentThinkingOverride(params: {
  cfg: OpenClawConfig;
  requesterAgentConfig?: ResolvedAgentConfig;
  targetAgentConfig?: ResolvedAgentConfig;
  /** Resolved target model ref used to select a `subagents.thinkingByModel` entry. */
  model?: string;
  thinkingOverrideRaw?: string;
  callerThinkingRaw?: string;
  callerThinkingExplicit?: boolean;
}) {
  // Model-scoped subagent defaults beat the generic `subagents.thinking` default.
  const modelScopedThinkingDefaultRaw = resolveThinkingByModel({
    model: params.model,
    scopes: [
      params.requesterAgentConfig?.subagents?.thinkingByModel,
      params.targetAgentConfig?.subagents?.thinkingByModel,
      params.cfg.agents?.defaults?.subagents?.thinkingByModel,
    ],
  });

  const resolvedThinkingDefaultRaw =
    modelScopedThinkingDefaultRaw ??
    normalizeOptionalString(params.requesterAgentConfig?.subagents?.thinking) ??
    normalizeOptionalString(params.targetAgentConfig?.subagents?.thinking) ??
    normalizeOptionalString(params.cfg.agents?.defaults?.subagents?.thinking);

  const overrideCandidateRaw = params.thinkingOverrideRaw || resolvedThinkingDefaultRaw;
  // An automatic parent tier must not become a saved explicit child preference.
  const candidate =
    overrideCandidateRaw ||
    (params.callerThinkingExplicit === false ? undefined : params.callerThinkingRaw);
  const normalizedThinking = candidate ? normalizeThinkLevel(candidate) : undefined;
  if (overrideCandidateRaw && !normalizedThinking) {
    return {
      status: "error" as const,
      thinkingCandidateRaw: overrideCandidateRaw,
    };
  }

  return {
    status: "ok" as const,
    thinkingOverride: overrideCandidateRaw ? normalizedThinking : undefined,
    initialSessionPatch: normalizedThinking ? { thinkingLevel: normalizedThinking } : {},
  };
}
