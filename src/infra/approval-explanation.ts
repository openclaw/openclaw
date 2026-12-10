import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  ApprovalExplanation,
  ApprovalKind,
} from "../../packages/gateway-protocol/src/schema/approvals.js";
import { summarizeApprovalOrigin } from "./approval-origin.js";
import { sanitizeApprovalAgentPurpose } from "./approval-purpose.js";

export function buildApprovalExplanation(kind: ApprovalKind, input: unknown): ApprovalExplanation {
  const request = isRecord(input) ? input : {};
  const agentPurpose =
    kind === "exec" ? sanitizeApprovalAgentPurpose(request.agentPurpose) : undefined;
  const ownerClass = request.approvalActionClass;
  const actionClass =
    kind === "exec"
      ? "run"
      : kind === "system-agent"
        ? "write"
        : ownerClass === "read" ||
            ownerClass === "write" ||
            ownerClass === "run" ||
            ownerClass === "spawn"
          ? ownerClass
          : "unknown";
  return {
    ...(agentPurpose ? { agentPurpose } : {}),
    origin: summarizeApprovalOrigin(
      isRecord(request.approvalOrigin) ? request.approvalOrigin : undefined,
    ),
    actionClass,
    denyConsequence:
      kind === "exec"
        ? "This command will not run. Work already completed is not undone."
        : kind === "system-agent"
          ? "This proposed change will not be applied. Earlier changes are not undone."
          : "This requested action will not run. Work already completed is not undone.",
  };
}
