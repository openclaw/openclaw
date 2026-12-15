import type { ApprovalSnapshot } from "../../packages/gateway-protocol/src/index.js";
import { prepareExecApprovalPresentation } from "../infra/approval-presentation.js";
import type { ExecApprovalRecord } from "./exec-approval-manager.types.js";

export const PARTICIPATION_APPROVAL_DETAIL_REDACTED =
  "Only the session creator can see the arguments of this call.";

export function revealParticipationApprovalDetail<T extends ApprovalSnapshot>(
  approval: T,
  record: Pick<ExecApprovalRecord<unknown>, "participation" | "request"> | null | undefined,
): T {
  if (approval.presentation.kind !== "plugin" || !record?.participation?.creatorOnly) {
    return approval;
  }
  const live = prepareExecApprovalPresentation(
    "plugin",
    record.request,
    approval.presentation.allowedDecisions,
  );
  return live.kind === "plugin" && live.detail
    ? { ...approval, presentation: { ...approval.presentation, detail: live.detail } }
    : approval;
}
