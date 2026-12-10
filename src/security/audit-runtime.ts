import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import { formatNodeSecurityWarning } from "../../node-version.mjs";
import { listAgentIds, resolveAgentConfig } from "../agents/agent-scope-config.js";
import { resolveConfiguredToolPolicies } from "../agents/agent-tools.policy.js";
import { resolveExecDefaults } from "../agents/exec-defaults.js";
import { resolveSandboxConfigForAgent } from "../agents/sandbox/config.js";
import { isToolAllowedByPolicies } from "../agents/tool-policy-match.js";
import type { OpenClawConfig } from "../config/config.js";
import type { ExecApprovalsFile, ExecSecurity, ExecTarget } from "../infra/exec-approvals.js";
import type { SecurityAuditFinding } from "./audit.types.js";

export type AuditExecScope = {
  id: string;
  security: ExecSecurity;
  host: ExecTarget;
  configured: boolean;
  reachable: boolean;
};

export function resolveAuditExecScopes(
  cfg: OpenClawConfig,
  execApprovals: ExecApprovalsFile,
): AuditExecScope[] {
  const defaultsExec = cfg.tools?.exec;
  return listAgentIds(cfg).map((agentId) => {
    const agentTools = resolveAgentConfig(cfg, agentId)?.tools;
    const sandboxMode = resolveSandboxConfigForAgent(cfg, agentId).mode;
    const { security, host } = resolveExecDefaults({
      cfg,
      agentId,
      sandboxAvailable: sandboxMode === "all",
      execApprovals,
    });
    const exec = agentTools?.exec;
    const configured =
      (exec?.security ?? defaultsExec?.security) === "full" ||
      (exec?.mode ?? defaultsExec?.mode) === "full" ||
      (exec?.ask ?? defaultsExec?.ask) === "off";
    const reachable =
      security !== "deny" &&
      isToolAllowedByPolicies(
        "exec",
        resolveConfiguredToolPolicies({ cfg, agentTools, sandboxMode, agentId }),
      );
    return { id: agentId, security, host, configured, reachable };
  });
}

export function collectNodeRuntimeSecurityFindings(): SecurityAuditFinding[] {
  const nodeSecurityWarning = process.versions.bun
    ? null
    : formatNodeSecurityWarning(process.versions.node);
  if (nodeSecurityWarning) {
    return [
      {
        checkId: "runtime.node_security_patch",
        severity: "warn",
        title: "Audit process Node.js is below the recommended security patch level",
        detail: `Audit process runtime: ${nodeSecurityWarning}`,
        remediation:
          "Upgrade the Node.js runtime used to run this audit to the recommended security patch level or a newer supported release. The Gateway may use a different runtime; upgrade that runtime separately and restart the Gateway if needed.",
      },
    ];
  }
  return [];
}

export function collectElevatedFindings(cfg: OpenClawConfig): SecurityAuditFinding[] {
  const findings: SecurityAuditFinding[] = [];
  const enabled = cfg.tools?.elevated?.enabled;
  const allowFrom = cfg.tools?.elevated?.allowFrom ?? {};

  if (enabled === false) {
    return findings;
  }
  for (const [provider, list] of Object.entries(allowFrom)) {
    const normalized = normalizeStringEntries(Array.isArray(list) ? list : []);
    if (normalized.includes("*")) {
      findings.push({
        checkId: `tools.elevated.allowFrom.${provider}.wildcard`,
        severity: "critical",
        title: "Elevated exec allowlist contains wildcard",
        detail: `tools.elevated.allowFrom.${provider} includes "*" which effectively approves everyone on that channel for elevated mode.`,
      });
    } else if (normalized.length > 25) {
      findings.push({
        checkId: `tools.elevated.allowFrom.${provider}.large`,
        severity: "warn",
        title: "Elevated exec allowlist is large",
        detail: `tools.elevated.allowFrom.${provider} has ${normalized.length} entries; consider tightening elevated access.`,
      });
    }
  }

  return findings;
}
