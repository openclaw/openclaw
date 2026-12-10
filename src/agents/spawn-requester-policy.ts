/**
 * Spawn-requester policy: the one gate a session passes before it starts a child run.
 *
 * Two rules answer the same question — may this session start this child — so a caller reads one
 * verdict instead of remembering two, and neither rule can be skipped by adding a later call site.
 */
import path from "node:path";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeAgentIdStrict } from "../routing/session-key.js";
import { resolveDefaultModelForAgent } from "./model-selection-config.js";
import { resolveSubagentSpawnModelSelection } from "./model-selection.js";
import {
  resolvePathScopePolicy,
  uncoveredScopeEntries,
  type ResolvedPathScopePolicy,
} from "./path-scope-policy.js";
import { resolveSenderRestrictedSpawnError } from "./spawn-sender-policy.js";
import { resolveTargetAcpAgentId } from "./subagents/spawn/acp-spawn-target.js";

/** Rule keys for ACP harnesses; reserved so a native child cannot name one as its provider. */
const ACP_SCOPE_KEY_PREFIX = "acp-";

const ACP_NOT_ENFORCED_REFUSAL =
  "This session hides operator-listed paths, and an ACP child run does not enforce those rules. " +
  "Start the child as a native subagent, or drop the spawn.";

/**
 * Refuse a spawn that would not carry the requester's path rules.
 *
 * A parent that hides operator-listed paths could otherwise delegate the read to a child. The check
 * resolves both models through the same owner the spawn plan uses, so a configured `subagents.model`
 * and a harmless alias are handled the same way the child will be.
 *
 * A child passes only when its own rules cover every path the requester hides. Unrelated entries on
 * the child's provider are not coverage: they would look like protection while the parent's path
 * stays readable for the child. ACP children cannot be verified to enforce the rules, so a
 * restricted requester spawns one only when the operator lists its harness id in
 * `acp.pathScopeEnforcingAgents` and the rules declared for it cover the requester's set.
 */
export function resolvePathScopeSpawnRefusal(params: {
  /** Live spawn options name this field `config`, not `cfg`. */
  config?: OpenClawConfig;
  requesterAgentIdOverride?: string;
  /** The child's target agent; another agent resolves its own model, not the requester's. */
  targetAgentId?: string;
  /** Raw `sessions_spawn` agentId for an ACP child, before any lenient normalization. */
  acpRequestedAgentId?: string;
  requesterModel?: { provider?: string; model?: string };
  /** Explicit `sessions_spawn` model override, as supplied by the model. */
  modelOverride?: string;
  /** Spawn runtime; anything other than `acp` is treated as the native subagent path. */
  agentRuntime?: "native" | "acp" | "subagent";
}): string | undefined {
  // A caller that pins its config passes it; the Gateway runtime path deliberately omits it so
  // policy follows live config updates, and reads the live config elsewhere for exactly that
  // reason. Reading the same live config here is what makes this one gate one rule: the child's
  // model and rules are resolved from the live config too, so the verdict cannot disagree with the
  // run it admits. A null snapshot keeps the old "no config, nothing to honour" contract.
  const cfg = params.config ?? getRuntimeConfigSnapshot();
  const agentId = params.requesterAgentIdOverride?.trim();
  if (!cfg || !agentId) {
    // Without config or agent there cannot be a rule to honour, so nothing is carried away.
    return undefined;
  }

  // The requester's effective model: the reported one when the call path knows it, otherwise the
  // model this agent would run anyway. Both route through the owning selector, so a call path that
  // does not report a model (worker executor, HTTP invoke) is not treated as unrestricted.
  const reportedRequester = params.requesterModel;
  const resolvedRequester = reportedRequester?.provider
    ? { provider: reportedRequester.provider, model: reportedRequester.model ?? "" }
    : resolveEffectiveModel(cfg, agentId);
  const parentPolicy = resolvePathScopePolicy({
    cfg,
    agentId,
    modelProvider: resolvedRequester.provider,
    modelId: resolvedRequester.model,
  });
  // No rules anywhere for this agent, or none that match the requester's model: nothing to carry.
  if (!parentPolicy || parentPolicy.entries.length === 0) {
    return undefined;
  }

  if (params.agentRuntime === "acp") {
    return resolveAcpPathScopeRefusal(
      cfg,
      parentPolicy,
      params.acpRequestedAgentId ?? params.targetAgentId,
    );
  }

  const childAgentId = params.targetAgentId?.trim() || agentId;
  const childSelection = resolveSubagentSpawnModelSelection({
    cfg,
    agentId: childAgentId,
    modelOverride: params.modelOverride,
    // The child inherits the requester's model only when it is the same agent and the model is known.
    inheritedModel:
      childAgentId === agentId
        ? { provider: resolvedRequester.provider, model: resolvedRequester.model }
        : undefined,
  });
  // The selector returns a resolved ref for a known model and a `provider/model` string otherwise.
  // A bare id that resolves to neither would make the split invent a provider, so that case is
  // refused below rather than compared against a provider the child will never run.
  const childRef = childSelection.resolvedModel ?? splitModelRef(childSelection.model);
  const childProviderResolved =
    childSelection.resolvedModel !== undefined || childSelection.model.includes("/");
  if (!childProviderResolved) {
    return (
      `This session hides operator-listed paths, and the child model "${childSelection.model}" ` +
      `names no provider, so its rules cannot be selected. Pass a provider-qualified model, or ` +
      `drop the spawn.`
    );
  }
  // `acp-<id>` keys describe what an attested ACP harness enforces; a native child on a provider of
  // that name would borrow rules nothing in OpenClaw applies to it.
  if (childRef.provider.trim().toLowerCase().startsWith(ACP_SCOPE_KEY_PREFIX)) {
    return (
      `This session hides operator-listed paths, and the child provider "${childRef.provider}" is ` +
      `reserved for ACP harness rules. Pass a real provider, or drop the spawn.`
    );
  }
  const childPolicy = resolvePathScopePolicy({
    cfg,
    agentId: childAgentId,
    modelProvider: childRef.provider,
    modelId: childRef.model,
  });

  // The child's rules must leave nothing of the requester's hidden set uncovered.
  const uncovered = uncoveredScopeEntries(parentPolicy, childPolicy);
  if (uncovered.length > 0) {
    // The count is safe to name; the paths are not. The refusal reaches the model, and naming a
    // concealed path would tell it exactly what the rules hide — the one thing they must not.
    return (
      `This session hides ${uncovered.length} operator-listed path rule(s) that a child on ` +
      `${childRef.provider} would not carry. Give that provider matching tools.pathScopes entries, ` +
      `or drop the spawn.`
    );
  }
  return undefined;
}

/**
 * Gate an ACP child of a restricted requester.
 *
 * OpenClaw cannot enforce path rules inside an ACP harness. The operator may attest that a harness
 * enforces them itself (for example a sandboxed launcher) by listing its id in
 * `acp.pathScopeEnforcingAgents`. The attestation alone is not enough: the rules the harness is
 * declared to enforce, `tools.pathScopes.byModel["acp-<id>"]`, must cover every path the
 * requester hides, with the same coverage check native children pass.
 *
 * The target is resolved by the ACP spawn's own resolver, so a config agent with
 * `runtime.type: "acp"` maps to the harness that actually starts. Both the requested id and that
 * harness id must be listed and covered: attesting an alias must not admit a different harness.
 * Ids normalize strictly; an unrepresentable id or list entry never collapses to another agent.
 */
function resolveAcpPathScopeRefusal(
  cfg: OpenClawConfig,
  parentPolicy: ResolvedPathScopePolicy,
  requestedAgentId: string | undefined,
): string | undefined {
  const requested = requestedAgentId?.trim() ? requestedAgentId : cfg.acp?.defaultAgent;
  const requestedId = strictAgentId(requested);
  if (!requestedId) {
    return ACP_NOT_ENFORCED_REFUSAL;
  }
  const target = resolveTargetAcpAgentId({ requestedAgentId: requestedId, cfg });
  if (!target.ok) {
    return ACP_NOT_ENFORCED_REFUSAL;
  }
  const harnessId = strictAgentId(target.agentId);
  if (!harnessId) {
    return ACP_NOT_ENFORCED_REFUSAL;
  }
  const attestedIds = new Set(
    (cfg.acp?.pathScopeEnforcingAgents ?? [])
      .map((entry) => strictAgentId(entry))
      .filter((entry): entry is string => entry !== undefined),
  );
  const checkedIds = Array.from(new Set([requestedId, harnessId]));
  if (!checkedIds.every((id) => attestedIds.has(id))) {
    return ACP_NOT_ENFORCED_REFUSAL;
  }
  let uncoveredCount = 0;
  for (const id of checkedIds) {
    const scopeKey = `${ACP_SCOPE_KEY_PREFIX}${id}`;
    // The external harness has no defined working directory for a relative rule, so one fails
    // closed instead of being resolved against the Gateway's cwd.
    if (hasRelativeScopeEntry(cfg, scopeKey)) {
      return (
        "This session hides operator-listed paths, and the ACP agent's declared rules use a " +
        'relative path. Use absolute paths in tools.pathScopes.byModel["acp-<agent>"], or drop ' +
        "the spawn."
      );
    }
    // Global rules only: per-agent blocks belong to OpenClaw agents, not to the external harness.
    const harnessPolicy = resolvePathScopePolicy({ cfg, modelProvider: scopeKey });
    uncoveredCount = Math.max(
      uncoveredCount,
      uncoveredScopeEntries(parentPolicy, harnessPolicy).length,
    );
  }
  if (uncoveredCount > 0) {
    // Count only: naming a concealed path in a model-facing refusal would defeat the rule.
    return (
      `This session hides ${uncoveredCount} operator-listed path rule(s) that the ACP agent ` +
      `does not declare. Give tools.pathScopes.byModel["acp-<agent>"] matching entries, or drop ` +
      `the spawn.`
    );
  }
  return undefined;
}

/** Strict agent-id normalization: an unrepresentable id is dropped, never mapped to `main`. */
function strictAgentId(value: string | undefined): string | undefined {
  if (!value?.trim()) {
    return undefined;
  }
  const normalized = normalizeAgentIdStrict(value);
  return normalized.ok ? normalized.value : undefined;
}

function hasRelativeScopeEntry(cfg: OpenClawConfig, scopeKey: string): boolean {
  const byModel = cfg.tools?.pathScopes?.byModel ?? {};
  return Object.entries(byModel).some(([key, scope]) => {
    const normalizedKey = key.trim().toLowerCase();
    if (normalizedKey !== scopeKey && !normalizedKey.startsWith(`${scopeKey}/`)) {
      return false;
    }
    return (scope?.entries ?? []).some((entry) => {
      const entryPath = entry.path.trim();
      return !path.isAbsolute(entryPath) && entryPath !== "~" && !entryPath.startsWith("~/");
    });
  });
}

/** The model this agent would run when no caller reports one. */
function resolveEffectiveModel(
  cfg: OpenClawConfig,
  agentId: string,
): { provider: string; model: string } {
  // The agent's own default model, not the subagent selection: the latter prefers a configured
  // `subagents.model`, which would make a restricted requester look unrestricted and let the spawn
  // through. The spawn's own model is resolved separately, for the child side of the comparison.
  // A model that is not configured resolves to no provider/model: the caller then finds no
  // requester-scoped path rules and the spawn carries nothing away.
  return resolveDefaultModelForAgent({ cfg, agentId }) ?? { provider: "", model: "" };
}

/** Split a `provider/model` ref, tolerating a bare id. */
function splitModelRef(ref: string): { provider: string; model: string } {
  const separator = ref.indexOf("/");
  return separator === -1
    ? { provider: ref, model: "" }
    : { provider: ref.slice(0, separator), model: ref.slice(separator + 1) };
}

/** The one gate a requester passes before a spawn starts. */
export function resolveSpawnRequesterRefusal(params: {
  inheritedToolPolicySource?: "sender";
  requesterAgentId?: string;
  targetAgentId?: string;
  visible?: boolean;
  config?: OpenClawConfig;
  requesterAgentIdOverride?: string;
  acpRequestedAgentId?: string;
  requesterModel?: { provider?: string; model?: string };
  modelOverride?: string;
  agentRuntime?: "native" | "acp" | "subagent";
}): string | undefined {
  return resolveSenderRestrictedSpawnError(params) ?? resolvePathScopeSpawnRefusal(params);
}
