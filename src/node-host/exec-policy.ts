import { resolveAgentConfig } from "../agents/agent-scope-config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { DEFAULT_ASK, DEFAULT_SECURITY } from "../infra/exec-approvals-config.js";
import {
  requiresExecApproval,
  resolveExecModePolicy,
  type ExecAsk,
  type ExecSecurity,
} from "../infra/exec-approvals.js";
import { applyExecPolicyLayer } from "../infra/exec-policy.js";

export function resolveNodeExecConfigPolicy(params: {
  cfg: OpenClawConfig;
  agentId: string | undefined;
}) {
  const agentExec = params.agentId
    ? resolveAgentConfig(params.cfg, params.agentId)?.tools?.exec
    : undefined;
  const globalExec = params.cfg.tools?.exec;
  const layered = applyExecPolicyLayer(
    applyExecPolicyLayer({ security: DEFAULT_SECURITY, ask: DEFAULT_ASK }, globalExec),
    agentExec,
  );
  return { agentExec, globalExec, ...resolveExecModePolicy(layered) };
}

type ExecApprovalDecision = "allow-once" | "allow-always" | null;

export function resolveExecApprovalDecision(value: unknown): ExecApprovalDecision {
  if (value === "allow-once" || value === "allow-always") {
    return value;
  }
  return null;
}

export function evaluateSystemRunPolicy(params: {
  security: ExecSecurity;
  ask: ExecAsk;
  analysisOk: boolean;
  allowlistSatisfied: boolean;
  durableApprovalSatisfied?: boolean;
  approvalDecision: ExecApprovalDecision;
  approved?: boolean;
  isWindows: boolean;
  cmdInvocation: boolean;
  shellWrapperInvocation: boolean;
}) {
  const shellWrapperBlocked =
    params.security === "allowlist" &&
    params.shellWrapperInvocation &&
    params.isWindows &&
    params.cmdInvocation;
  const analysisOk = shellWrapperBlocked ? false : params.analysisOk;
  const allowlistSatisfied = shellWrapperBlocked ? false : params.allowlistSatisfied;
  const approvedByAsk = params.approvalDecision !== null || params.approved === true;
  const requiresAsk =
    params.security !== "deny" &&
    requiresExecApproval({
      ask: params.ask,
      security: params.security,
      analysisOk,
      allowlistSatisfied,
      durableApprovalSatisfied: params.durableApprovalSatisfied,
    });
  const context = {
    analysisOk,
    allowlistSatisfied,
    shellWrapperBlocked,
    approvalDecision: params.approvalDecision,
    approvedByAsk,
  };

  if (params.security === "deny") {
    return {
      allowed: false as const,
      eventReason: "security=deny" as const,
      errorMessage: "SYSTEM_RUN_DISABLED: security=deny",
      ...context,
    };
  }

  if (requiresAsk && !approvedByAsk) {
    return {
      allowed: false as const,
      eventReason: "approval-required" as const,
      errorMessage: "SYSTEM_RUN_DENIED: approval required",
      ...context,
    };
  }

  if (
    params.security === "allowlist" &&
    (!analysisOk || !allowlistSatisfied) &&
    !approvedByAsk &&
    !params.durableApprovalSatisfied
  ) {
    return {
      allowed: false as const,
      eventReason: "allowlist-miss" as const,
      errorMessage: shellWrapperBlocked
        ? "SYSTEM_RUN_DENIED: allowlist miss " +
          "(Windows shell wrappers like cmd.exe /c require approval; " +
          "approve once/always or run with --ask on-miss|always)"
        : "SYSTEM_RUN_DENIED: allowlist miss",
      ...context,
    };
  }

  return {
    allowed: true as const,
    ...context,
  };
}
