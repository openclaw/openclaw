import type { ApprovalScope } from "./approval-scope.js";
import type {
  AllowAlwaysPersistenceDecision,
  AllowAlwaysPersistenceReason,
} from "./exec-approvals-contracts.js";
import type { ExecApprovalDecision, ExecAsk } from "./exec-approvals-core.js";

const PERSISTENCE_REASON_COPY: Record<AllowAlwaysPersistenceReason, string> = {
  "no-reusable-pattern": "OpenClaw can’t save a reusable allowlist rule for this command",
  "prompt-only": "this command needs approval each time it runs",
  "runtime-payload": "this command includes code or shell values evaluated when it runs",
  unplanned: "OpenClaw couldn’t fully analyze this command",
};

export function formatExecApprovalAllowAlwaysUnavailableReason(params: {
  ask: ExecAsk;
  persistence: AllowAlwaysPersistenceDecision;
}): string | undefined {
  if (params.persistence.kind === "one-shot" && params.persistence.reasons.length > 0) {
    return `Always allow here is unavailable because ${params.persistence.reasons.map((reason) => PERSISTENCE_REASON_COPY[reason]).join(" and ")}.`;
  }
  return params.ask === "always"
    ? "Always allow here is unavailable because your approval policy requires approval every time."
    : undefined;
}

export function buildExecApprovalAllowAlwaysScopeLines(params: {
  allowedDecisions: readonly ExecApprovalDecision[];
  scope?: ApprovalScope | null;
}): string[] {
  if (!params.allowedDecisions.includes("allow-always")) {
    return [];
  }
  return [
    params.scope?.kind === "standing-grant"
      ? "Always allow here covers this exact command in this folder for this automation only."
      : "Always allow here covers only this exact command in this folder.",
  ];
}

export const EXEC_APPROVAL_BACKGROUND_HINT =
  "Background mode: runs can’t wait for chat approvals. For jobs whose arguments change, configure a manual allowlist rule.";
