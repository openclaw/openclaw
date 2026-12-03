import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import {
  listAgentEntries,
  listAgentIds,
  resolveAgentConfig,
} from "../agents/agent-scope-config.js";
import {
  resolveConfiguredToolPolicies,
  resolveProviderToolPolicy,
} from "../agents/agent-tools.policy.js";
import { parseModelRef } from "../agents/model-selection-normalize.js";
import { resolveSandboxConfigForAgent } from "../agents/sandbox/config.js";
import type { SandboxToolPolicy } from "../agents/sandbox/types.js";
import { isToolAllowedByPolicies } from "../agents/tool-policy-match.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { AgentToolsConfig } from "../config/types.tools.js";
import { resolveInternalHookSelection } from "../hooks/configured.js";
import {
  createAgentToAgentPolicy,
  resolveSandboxSessionToolsVisibility,
  resolveSessionToolsVisibility,
} from "../plugin-sdk/session-visibility.js";
import { normalizePluginsConfigWithResolverCore } from "../plugins/config-normalization-shared.js";
import { passesManifestOwnerBasePolicy } from "../plugins/manifest-owner-policy.js";
import { hasConfiguredWebSearchCredential } from "../plugins/web-search-credential-presence.js";
import { inferParamBFromIdOrName } from "../shared/model-param-b.js";
import { listPotentialMultiUserSignals } from "./audit-extra.sync.js";
import { collectAuditModelRefs } from "./audit-model-refs.js";
import { listConfiguredOpenInboundPolicyPaths } from "./audit-open-inbound.js";
import type { SecurityAuditFinding } from "./audit.types.js";

const SMALL_MODEL_PARAM_B_MAX = 300;

function summarizeGroupPolicy(
  cfg: OpenClawConfig,
  openInboundPolicies: string[],
): {
  open: number;
  allowlist: number;
  openDm: number;
} {
  const channels = cfg.channels as Record<string, unknown> | undefined;
  if (!channels || typeof channels !== "object") {
    return { open: 0, allowlist: 0, openDm: 0 };
  }
  let allowlist = 0;
  for (const value of Object.values(channels)) {
    if (!value || typeof value !== "object") {
      continue;
    }
    const section = value as Record<string, unknown>;
    const policy = section.groupPolicy;
    if (policy === "allowlist") {
      allowlist += 1;
    }
  }
  return {
    open: openInboundPolicies.filter((path) => path.endsWith(".groupPolicy")).length,
    allowlist,
    openDm: openInboundPolicies.filter((path) => !path.endsWith(".groupPolicy")).length,
  };
}

function extractAgentIdFromSource(source: string): string | null {
  const match = source.match(/^agents\.entries\.([^.]*)\./);
  return match?.[1] ?? null;
}

function resolveToolPolicies(params: {
  cfg: OpenClawConfig;
  agentTools?: AgentToolsConfig;
  sandboxMode?: "off" | "non-main" | "all";
  agentId?: string | null;
  modelProvider?: string;
  modelId?: string;
}): SandboxToolPolicy[] {
  const globalProviderPolicy = resolveProviderToolPolicy({
    byProvider: params.cfg.tools?.byProvider,
    modelProvider: params.modelProvider,
    modelId: params.modelId,
  });
  const agentProviderPolicy = resolveProviderToolPolicy({
    byProvider: params.agentTools?.byProvider,
    modelProvider: params.modelProvider,
    modelId: params.modelId,
  });
  return resolveConfiguredToolPolicies({
    cfg: params.cfg,
    agentTools: params.agentTools,
    sandboxMode: params.sandboxMode,
    agentId: params.agentId,
    extraPolicies: [globalProviderPolicy, agentProviderPolicy],
  });
}

function isWebSearchEnabled(cfg: OpenClawConfig, env: NodeJS.ProcessEnv): boolean {
  const enabled = cfg.tools?.web?.search?.enabled;
  if (enabled === false) {
    return false;
  }
  if (enabled === true) {
    return true;
  }
  return hasConfiguredWebSearchCredential({ config: cfg, env });
}

function isBrowserEnabled(cfg: OpenClawConfig): boolean {
  if (cfg.browser?.enabled === false) {
    return false;
  }
  return passesManifestOwnerBasePolicy({
    plugin: { id: "browser" },
    normalizedConfig: normalizePluginsConfigWithResolverCore(
      cfg.plugins,
      (pluginId) => normalizeOptionalLowercaseString(pluginId) ?? "",
    ),
    // Browser config selects behavior; it must not weaken global plugin policy.
  });
}

export async function collectAttackSurfaceSummaryFindings(
  cfg: OpenClawConfig,
  openInboundPolicies = listConfiguredOpenInboundPolicyPaths(cfg),
): Promise<SecurityAuditFinding[]> {
  const group = summarizeGroupPolicy(cfg, openInboundPolicies);
  const elevated = cfg.tools?.elevated?.enabled !== false;
  const webhooksEnabled = cfg.hooks?.enabled === true;
  const internalHooksEnabled = (await resolveInternalHookSelection(cfg)).configured;
  const browserEnabled = isBrowserEnabled(cfg);

  const detail =
    `groups: open=${group.open}, allowlist=${group.allowlist}` +
    `\n` +
    `direct messages: open=${group.openDm}` +
    `\n` +
    `tools.elevated: ${elevated ? "enabled" : "disabled"}` +
    `\n` +
    `hooks.webhooks: ${webhooksEnabled ? "enabled" : "disabled"}` +
    `\n` +
    `hooks.internal: ${internalHooksEnabled ? "enabled" : "disabled"}` +
    `\n` +
    `browser control: ${browserEnabled ? "enabled" : "disabled"}` +
    `\n` +
    "trust model: personal assistant (one trusted operator boundary), not hostile multi-tenant on one shared gateway. For mutually untrusted users or organizations, run separate Gateways with separate credentials, ideally under separate OS users or hosts: https://docs.openclaw.ai/gateway/security/trust-model";

  const findings: SecurityAuditFinding[] = [
    {
      checkId: "summary.attack_surface",
      severity: "info",
      title: "Exposure summary",
      detail,
    },
  ];
  for (const entry of listAgentEntries(cfg)) {
    if (typeof entry.id !== "string" || entry.tools?.github?.allowInSandbox !== true) {
      continue;
    }
    const configPath = `agents.entries.${entry.id}.tools.github.allowInSandbox`;
    findings.push({
      checkId: "sandbox.github_identity_exposed",
      severity: "warn",
      title: "Managed GitHub identity reaches sandboxed execution",
      detail:
        `${configPath}=true allows agent "${entry.id}" to use its managed GitHub credentials ` +
        "and Git author in its own sandboxed execution. Commands in that sandbox can read and use the credentials.",
      remediation: `Set ${configPath}=false unless this agent's sandboxed code is trusted with its GitHub access.`,
    });
  }
  return findings;
}

/** Surface default cross-agent session access, escalating when trust boundaries may differ. */
export function collectCrossAgentSessionAccessFindings(
  cfg: OpenClawConfig,
  openInboundPolicies = listConfiguredOpenInboundPolicyPaths(cfg),
): SecurityAuditFinding[] {
  const agentIds = listAgentIds(cfg);
  if (agentIds.length < 2) {
    return [];
  }
  // Even blank allow entries are a configured restriction: the runtime denies them.
  if (!createAgentToAgentPolicy(cfg).enabled || cfg.tools?.agentToAgent?.allow?.length) {
    return [];
  }

  const sandboxClamp = resolveSandboxSessionToolsVisibility(cfg);
  const reachers: string[] = [];
  const nonReachers: string[] = [];
  const signals: string[] = [];
  for (const agentId of agentIds) {
    const sandboxMode = resolveSandboxConfigForAgent(cfg, agentId).mode;
    if (sandboxMode !== "off") {
      signals.push(`${agentId}: sandbox.mode="${sandboxMode}"`);
    }
    const tools = resolveAgentConfig(cfg, agentId)?.tools;
    const policies = resolveToolPolicies({ cfg, agentTools: tools, sandboxMode, agentId });
    const allowedTools = [
      "sessions_list",
      "sessions_history",
      "sessions_search",
      "sessions_send",
      "session_status",
    ].filter((name) => isToolAllowedByPolicies(name, policies));
    const visibility = resolveSessionToolsVisibility(cfg, agentId);
    const unclamped = sandboxMode !== "all" || sandboxClamp === "all";
    if (visibility === "all" && unclamped && allowedTools.length > 0) {
      const context =
        sandboxMode === "off"
          ? "unsandboxed sessions"
          : sandboxMode === "non-main"
            ? "unsandboxed main session"
            : "sandboxed sessions (clamp disabled)";
      reachers.push(`- ${agentId}: ${context}; allowed session tools: ${allowedTools.join(", ")}.`);
    } else {
      const reason = !unclamped
        ? "sandboxed sessions clamped to their spawn tree"
        : visibility !== "all"
          ? `session visibility is "${visibility}"`
          : "session tools removed by agent tool policy";
      nonReachers.push(
        `- ${agentId}: ${reason}; its chat history remains readable by the agents above.`,
      );
    }
    const restrictions = (["profile", "allow", "deny"] as const).filter(
      (key) => tools?.[key] !== undefined,
    );
    if (restrictions.length > 0) {
      signals.push(
        `${agentId}: agent-level tool restrictions (${restrictions.map((key) => `tools.${key}`).join(", ")})`,
      );
    }
  }
  if (reachers.length === 0) {
    return [];
  }
  signals.push(...listPotentialMultiUserSignals(cfg, openInboundPolicies));
  const defaultIsAll = resolveSessionToolsVisibility(cfg) === "all";
  const trustDetail =
    signals.length > 0
      ? "\nTrust-boundary signals:\n" +
        signals.map((signal) => `- ${signal}`).join("\n") +
        "\nSandboxing, agent-level tool restrictions, or shared-user ingress suggest different trust levels, but session access remains Gateway-wide."
      : "";

  return [
    {
      checkId: "security.trust_model.cross_agent_session_access_default",
      severity: signals.length > 0 ? "warn" : "info",
      title: defaultIsAll
        ? "Agents share Gateway-wide session access (default)"
        : "Agent overrides grant Gateway-wide session access",
      detail:
        `Agents: ${agentIds.join(", ")}\n` +
        (defaultIsAll
          ? 'tools.sessions.visibility resolves to "all"'
          : 'Per-agent tools.sessions.visibility overrides resolve to "all"') +
        " and tools.agentToAgent is enabled with no allow list.\n" +
        "Agents that can reach other agents' sessions, including other users' transcripts:\n" +
        [...reachers, ...nonReachers, "Incognito sessions remain hidden."].join("\n") +
        trustDetail,
      remediation:
        'Set tools.sessions.visibility and any agent overrides to "agent", "tree", or "self"; use agents.entries.<id>.tools.agentToAgent.send for explicit send-only destinations when needed. Restrict tools.agentToAgent.allow to the intended requester and target ids, or set tools.agentToAgent.enabled: false. See https://docs.openclaw.ai/gateway/config-tools#tools-agenttoagent and https://docs.openclaw.ai/gateway/security#scope-one-trust-boundary-per-gateway.',
    },
  ];
}

/** Flag small-parameter models when they retain web/browser tool exposure. */
export function collectSmallModelRiskFindings(params: {
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
}): SecurityAuditFinding[] {
  const findings: SecurityAuditFinding[] = [];
  const models = collectAuditModelRefs(params.cfg);
  if (models.length === 0) {
    return findings;
  }

  const smallModels: Array<{ id: string; source: string; paramB: number }> = [];
  for (const entry of models) {
    const paramB = inferParamBFromIdOrName(entry.id);
    if (paramB && paramB <= SMALL_MODEL_PARAM_B_MAX) {
      smallModels.push({ id: entry.id, source: entry.source, paramB });
    }
  }

  if (smallModels.length === 0) {
    return findings;
  }

  let hasUnsafe = false;
  const modelLines: string[] = [];
  const exposureSet = new Set<string>();
  for (const entry of smallModels) {
    const agentId = extractAgentIdFromSource(entry.source);
    // Evaluate each model in its agent context because sandbox/tool policy can
    // differ per agent and provider override.
    const modelRef = parseModelRef(entry.id, "openai", {
      allowPluginNormalization: false,
    });
    const sandboxMode = resolveSandboxConfigForAgent(params.cfg, agentId ?? undefined).mode;
    const agentTools = agentId ? resolveAgentConfig(params.cfg, agentId)?.tools : undefined;
    const policies = resolveToolPolicies({
      cfg: params.cfg,
      agentTools,
      sandboxMode,
      agentId,
      modelProvider: modelRef?.provider,
      modelId: modelRef?.model,
    });
    const exposed: string[] = [];
    if (
      isWebSearchEnabled(params.cfg, params.env) &&
      isToolAllowedByPolicies("web_search", policies)
    ) {
      exposed.push("web_search");
    }
    if (
      params.cfg.tools?.web?.fetch?.enabled !== false &&
      isToolAllowedByPolicies("web_fetch", policies)
    ) {
      exposed.push("web_fetch");
    }
    if (isBrowserEnabled(params.cfg) && isToolAllowedByPolicies("browser", policies)) {
      exposed.push("browser");
    }
    for (const tool of exposed) {
      exposureSet.add(tool);
    }
    const sandboxLabel = sandboxMode === "all" ? "sandbox=all" : `sandbox=${sandboxMode}`;
    const exposureLabel = exposed.length > 0 ? ` web=[${exposed.join(", ")}]` : " web=[off]";
    const safe = exposed.length === 0;
    if (!safe) {
      hasUnsafe = true;
    }
    const statusLabel = safe ? "ok" : "unsafe";
    modelLines.push(
      `- ${entry.id} (${entry.paramB}B) @ ${entry.source} (${statusLabel}; ${sandboxLabel};${exposureLabel})`,
    );
  }

  const exposureList = Array.from(exposureSet);
  const exposureDetail =
    exposureList.length > 0
      ? `Uncontrolled input tools allowed: ${exposureList.join(", ")}.`
      : "No web/browser tools detected for these models.";

  findings.push({
    checkId: "models.small_params",
    severity: hasUnsafe ? "critical" : "info",
    title: "Small models require sandboxing and web tools disabled",
    detail:
      `Small models (<=${SMALL_MODEL_PARAM_B_MAX}B params) detected:\n` +
      modelLines.join("\n") +
      `\n` +
      exposureDetail +
      `\n` +
      "Small models are not recommended for untrusted inputs.",
    remediation:
      'If you must use small models, disable web_search/web_fetch/browser globally or for each small model with tools.byProvider["provider/model"].deny=["group:web","browser"]; use agents.defaults.sandbox.mode="all" for defense in depth.',
  });

  return findings;
}
