import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { isValidAgentId, normalizeAgentId } from "../../../routing/session-key.js";
import { summarizeStringEntries } from "../../../shared/string-sample.js";
import { resolveAgentConfig } from "../../agent-scope-config.js";
import { describeAgentIdForName } from "../../identity.js";
import { resolveSenderRestrictedSpawnError } from "../../spawn-requester-policy.js";

const MAX_LISTED_TARGET_IDS = 20;

type SubagentTargetPolicyResult = { ok: true } | { ok: false; error: string };

function normalizeAllowAgents(allowAgents: readonly string[] | undefined): Set<string> | undefined {
  if (!Array.isArray(allowAgents)) {
    return undefined;
  }
  return new Set(
    allowAgents
      .map((value) => value.trim())
      .filter(Boolean)
      .map((value) => (value === "*" ? value : normalizeAgentId(value))),
  );
}

export function resolveSubagentAllowedTargetIds(params: {
  requesterAgentId: string;
  allowAgents?: readonly string[];
  configuredAgentIds?: readonly string[];
}): { allowAny: boolean; allowedIds: string[]; explicitAllowlistConfigured: boolean } {
  const requesterAgentId = normalizeAgentId(params.requesterAgentId);
  const policy = normalizeAllowAgents(params.allowAgents);
  if (!policy) {
    return {
      allowAny: false,
      allowedIds: [requesterAgentId],
      explicitAllowlistConfigured: false,
    };
  }
  const configuredIds = new Set((params.configuredAgentIds ?? []).map(normalizeAgentId));
  if (policy.has("*")) {
    configuredIds.add(requesterAgentId);
    return {
      allowAny: true,
      allowedIds: [...configuredIds].toSorted(),
      explicitAllowlistConfigured: true,
    };
  }
  return {
    allowAny: false,
    allowedIds: [...policy]
      .filter((id) => configuredIds.has(id))
      .toSorted((a, b) => a.localeCompare(b)),
    explicitAllowlistConfigured: true,
  };
}

export function resolveSubagentSpawnTargetConfig(
  cfg: OpenClawConfig,
  requesterAgentId: string,
): { allowAgents: string[] | undefined; requireAgentId: boolean } {
  const subagents = resolveAgentConfig(cfg, requesterAgentId)?.subagents;
  const defaults = cfg.agents?.defaults?.subagents;
  return {
    allowAgents: subagents?.allowAgents ?? defaults?.allowAgents,
    requireAgentId: subagents?.requireAgentId ?? defaults?.requireAgentId ?? false,
  };
}

export function describeTargetIdList(label: string, ids: readonly string[]): string {
  const list = summarizeStringEntries({ entries: ids, limit: MAX_LISTED_TARGET_IDS });
  const overflow =
    ids.length > MAX_LISTED_TARGET_IDS
      ? ` Only the first ${MAX_LISTED_TARGET_IDS} ids are listed.`
      : "";
  return `${label}: ${list}.${overflow}`;
}

export function describeSubagentSpawnTargetParameter(params: {
  requesterAgentId: string;
  allowAgents?: readonly string[];
  configuredAgentIds?: readonly string[];
  requireAgentId?: boolean;
  collectDefaultAgentId?: string;
  inheritedToolPolicySource?: "sender";
}): string | undefined {
  const requesterAgentId = normalizeAgentId(params.requesterAgentId);
  const senderRestricted = params.inheritedToolPolicySource === "sender";
  const policyAllowed = resolveSubagentAllowedTargetIds(params);
  const allowed = senderRestricted
    ? {
        ...policyAllowed,
        allowAny: false,
        allowedIds: policyAllowed.allowedIds.filter(
          (id) =>
            !resolveSenderRestrictedSpawnError({
              inheritedToolPolicySource: params.inheritedToolPolicySource,
              requesterAgentId,
              targetAgentId: id,
            }),
        ),
      }
    : policyAllowed;
  const omitClause = params.requireAgentId
    ? `agentId is required; the requester agent is "${requesterAgentId}".`
    : `Omit to keep the requester agent ("${requesterAgentId}").`;
  const collectId = params.collectDefaultAgentId;
  const collectClause = !collectId
    ? ""
    : isValidAgentId(collectId) && allowed.allowedIds.includes(normalizeAgentId(collectId))
      ? ` With collect=true, omit to target tools.swarm.defaultAgentId ("${collectId}").`
      : ` With collect=true, agentId is required; tools.swarm.defaultAgentId ("${collectId}") is not an allowed target.`;
  if (senderRestricted) {
    return `Sender policy allows only hidden helpers of the requester agent; no other agentId is allowed. ${omitClause}${collectClause}`;
  }
  if (allowed.allowAny) {
    return `Configured agent to target; any configured agent is allowed. ${omitClause}${collectClause}`;
  }
  if (allowed.allowedIds.length === 0 && allowed.explicitAllowlistConfigured) {
    return `No agentId is allowed as an explicit target; the configured allowlist is empty. ${omitClause}${collectClause}`;
  }
  if (allowed.allowedIds.filter((id) => id !== requesterAgentId).length === 0) {
    const hasOtherConfiguredAgent = (params.configuredAgentIds ?? []).some(
      (id) => normalizeAgentId(id) !== requesterAgentId,
    );
    if (!hasOtherConfiguredAgent && !params.requireAgentId && !collectClause) {
      return undefined;
    }
    return `Only the requester agent is allowed as a target. ${omitClause}${collectClause}`;
  }
  return `${describeTargetIdList("Configured agent to target", allowed.allowedIds)} ${omitClause}${collectClause}`;
}

export function resolveRequesterSpawnTargetPolicy(params: {
  cfg: OpenClawConfig;
  requesterAgentId: string;
  targetAgentId: string;
  requestedAgentId?: string;
  configuredAgentIds: string[];
}): { ok: true } | { ok: false; error: string } {
  const { allowAgents, requireAgentId } = resolveSubagentSpawnTargetConfig(
    params.cfg,
    params.requesterAgentId,
  );
  if (requireAgentId && !params.requestedAgentId?.trim()) {
    return {
      ok: false,
      error:
        "sessions_spawn requires explicit agentId when requireAgentId is configured. Provide an allowed configured agentId.",
    };
  }
  const policy = resolveSubagentTargetPolicy({ ...params, allowAgents });
  if (policy.ok) {
    return policy;
  }
  const { allowedIds } = resolveSubagentAllowedTargetIds({ ...params, allowAgents });
  const hint = params.requestedAgentId
    ? describeAgentIdForName(params.cfg, params.requestedAgentId, (id) => allowedIds.includes(id))
    : undefined;
  return { ok: false, error: hint ? `${policy.error}. ${hint}` : policy.error };
}

export function resolveSubagentTargetPolicy(params: {
  requesterAgentId: string;
  targetAgentId: string;
  requestedAgentId?: string;
  allowAgents?: readonly string[];
  configuredAgentIds?: readonly string[];
}): SubagentTargetPolicyResult {
  const requesterAgentId = normalizeAgentId(params.requesterAgentId);
  const targetAgentId = normalizeAgentId(params.targetAgentId);
  if (!params.requestedAgentId?.trim() && targetAgentId === requesterAgentId) {
    return { ok: true };
  }

  const allowed = resolveSubagentAllowedTargetIds({
    requesterAgentId,
    allowAgents: params.allowAgents,
    configuredAgentIds: params.configuredAgentIds,
  });
  if (allowed.allowedIds.includes(targetAgentId)) {
    return { ok: true };
  }
  const allowedText = allowed.allowedIds.length > 0 ? allowed.allowedIds.join(", ") : "none";
  const policy = normalizeAllowAgents(params.allowAgents);
  return {
    ok: false,
    error:
      allowed.allowAny || policy?.has(targetAgentId)
        ? `agentId "${targetAgentId}" is not in the configured agent registry (allowed: ${allowedText})`
        : `agentId is not allowed for sessions_spawn (allowed: ${allowedText})`,
  };
}
