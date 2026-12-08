import type { ApprovalScope } from "./approval-scope.js";
import type { AllowAlwaysPersistenceReason } from "./exec-approvals-contracts.js";
import type { ExecApprovalDecision } from "./exec-approvals-core.js";

const PERSISTENCE_REASON_COPY: Record<AllowAlwaysPersistenceReason, string> = {
  "no-reusable-pattern": "OpenClaw can’t save a reusable allowlist rule for this command",
  "prompt-only": "this command needs approval each time it runs",
  "runtime-payload": "this command includes code or shell values evaluated when it runs",
  unplanned: "OpenClaw couldn’t fully analyze this command",
};

export function readAllowAlwaysUnavailableReasons(
  value: unknown,
): AllowAlwaysPersistenceReason[] | undefined {
  return Array.isArray(value)
    ? value.filter(
        (reason): reason is AllowAlwaysPersistenceReason =>
          typeof reason === "string" && Object.hasOwn(PERSISTENCE_REASON_COPY, reason),
      )
    : undefined;
}

export function formatExecApprovalAllowAlwaysHint(params: {
  allowedDecisions: readonly ExecApprovalDecision[];
  ask?: string | null;
  allowAlwaysUnavailableReasons?: readonly AllowAlwaysPersistenceReason[];
  scope?: ApprovalScope | null;
}): string {
  if (params.allowedDecisions.includes("allow-always")) {
    return params.scope?.kind === "standing-grant"
      ? "Always allow here covers this exact command in this folder for this automation only."
      : "Always allow here covers only this exact command in this folder.";
  }
  const reasons = params.allowAlwaysUnavailableReasons ?? [];
  if (reasons.length > 0) {
    return `Always allow here is unavailable because ${reasons.map((reason) => PERSISTENCE_REASON_COPY[reason]).join(" and ")}.`;
  }
  return params.ask === "always"
    ? "Always allow here is unavailable because your approval policy requires approval every time."
    : "Always allow here is unavailable for this command.";
}

export const EXEC_APPROVAL_BACKGROUND_HINT =
  "Background mode: runs can’t wait for chat approvals. For jobs whose arguments change, configure a manual allowlist rule.";
