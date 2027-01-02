import { isDeepStrictEqual } from "node:util";
import type { AllowAlwaysPersistenceDecision } from "./exec-approvals-contracts.js";
import {
  EXEC_APPROVAL_DECISIONS,
  loginDisclosureError,
  normalizeExecAsk,
  type ExecApprovalsFile,
  type ExecApprovalDecision,
  type ExecApprovalRequestPayload,
  type ExecApprovalUnavailableDecision,
  type ExecAsk,
  type ExecSecurity,
} from "./exec-approvals-core.js";

export function requiresExecApproval(params: {
  ask: ExecAsk;
  security: ExecSecurity;
  analysisOk: boolean;
  allowlistSatisfied: boolean;
  durableApprovalSatisfied?: boolean;
}): boolean {
  if (params.ask === "always") {
    return true;
  }
  if (params.durableApprovalSatisfied === true) {
    return false;
  }
  return (
    params.ask === "on-miss" &&
    params.security === "allowlist" &&
    (!params.analysisOk || !params.allowlistSatisfied)
  );
}

export function minSecurity(a: ExecSecurity, b: ExecSecurity): ExecSecurity {
  const order: Record<ExecSecurity, number> = { deny: 0, allowlist: 1, full: 2 };
  return order[a] <= order[b] ? a : b;
}

export function maxAsk(a: ExecAsk, b: ExecAsk): ExecAsk {
  const order: Record<ExecAsk, number> = { off: 0, "on-miss": 1, always: 2 };
  return order[a] >= order[b] ? a : b;
}

const OPTIONAL_EXEC_APPROVAL_DECISIONS = [
  "allow-always",
] as const satisfies readonly ExecApprovalDecision[];
export function normalizeExecApprovalUnavailableDecisions(
  decisions?: readonly string[] | readonly ExecApprovalUnavailableDecision[] | null,
): readonly ExecApprovalUnavailableDecision[] {
  return OPTIONAL_EXEC_APPROVAL_DECISIONS.filter(
    (decision) => Array.isArray(decisions) && decisions.includes(decision),
  );
}

export function resolveExecApprovalAllowedDecisions(params?: {
  ask?: string | null;
  allowAlways?: boolean;
  allowAlwaysPersistence?: AllowAlwaysPersistenceDecision | null;
}): readonly ExecApprovalDecision[] {
  const ask = normalizeExecAsk(params?.ask);
  if (
    ask === "always" ||
    params?.allowAlways === false ||
    params?.allowAlwaysPersistence?.kind === "one-shot"
  ) {
    return ["allow-once", "deny"];
  }
  return EXEC_APPROVAL_DECISIONS;
}

export function resolveExecApprovalUnavailableDecisions(params?: {
  ask?: string | null;
  allowAlways?: boolean;
  allowAlwaysPersistence?: AllowAlwaysPersistenceDecision | null;
}): readonly ExecApprovalUnavailableDecision[] {
  const allowed = new Set(resolveExecApprovalAllowedDecisions(params));
  return OPTIONAL_EXEC_APPROVAL_DECISIONS.filter((decision) => !allowed.has(decision));
}

export function resolveExecApprovalRequestAllowedDecisions(params?: {
  cronExecutionSource?: ExecApprovalRequestPayload["cronExecutionSource"];
  loginOperation?: string | null;
  cwd?: string | null;
  warningText?: string | null;
  ask?: string | null;
  unavailableDecisions?: readonly ExecApprovalUnavailableDecision[] | readonly string[] | null;
}): readonly ExecApprovalDecision[] {
  if (params?.loginOperation && loginDisclosureError(params)) {
    return ["deny"];
  }
  const policyDecisions = resolveExecApprovalAllowedDecisions({ ask: params?.ask });
  const unavailableDecisions = new Set<string>(
    normalizeExecApprovalUnavailableDecisions(params?.unavailableDecisions),
  );
  if (params?.cronExecutionSource?.renewal) {
    unavailableDecisions.add("allow-once");
  }
  if (unavailableDecisions.size === 0) {
    return policyDecisions;
  }
  return policyDecisions.filter((decision) => !unavailableDecisions.has(decision));
}

export function assertExecApprovalsHostPolicyUnchanged(
  before: ExecApprovalsFile,
  after: ExecApprovalsFile,
): void {
  const fields = (file: ExecApprovalsFile) => ({
    security: file.defaults?.security,
    ask: file.defaults?.ask,
    allowAlways: file.defaults?.allowAlways,
    agents: Object.fromEntries(
      Object.entries(file.agents ?? {})
        .filter(
          ([, agent]) =>
            agent.security !== undefined ||
            agent.ask !== undefined ||
            agent.allowAlways !== undefined,
        )
        .map(([id, agent]) => [
          id,
          { security: agent.security, ask: agent.ask, allowAlways: agent.allowAlways },
        ]),
    ),
  });
  if (!isDeepStrictEqual(fields(before), fields(after))) {
    throw new Error("Exec grant workers cannot change host security, ask, or allowAlways policy");
  }
}
