import { resolveControlUiLinkLocation } from "../config/control-ui-link-base.js";
import type { OpenClawConfig } from "../config/types.js";

export { LOGIN_STARTUP_WARNING } from "../infra/exec-approvals-core.js";
export { truncateExecApprovalCommand } from "../infra/exec-approval-text-sanitize.js";

export function resolveExecApprovalReviewUrl(
  cfg: OpenClawConfig,
  approvalId: string,
): string | undefined {
  const location = resolveControlUiLinkLocation(cfg);
  return location
    ? `${location.origin}${location.basePath}/approve/${encodeURIComponent(approvalId)}`
    : undefined;
}

export {
  buildApprovalButtonPresentation as buildApprovalPresentation,
  buildApprovalPresentationFromActionDescriptors,
  buildExecApprovalPresentation,
  buildExecApprovalActionDescriptors,
  buildExecApprovalPendingReplyPayload,
  formatExecApprovalExpiresIn,
  buildTypedApprovalPresentation,
  buildTypedExecApprovalPendingReplyPayload,
  getExecApprovalApproverDmNoticeText,
  getExecApprovalReplyMetadata,
  loginApprovalDisplay,
  parseExecApprovalCommandText,
  type ExecApprovalActionDescriptor,
  type ExecApprovalPendingReplyParams,
  type ExecApprovalReplyDecision,
  type ExecApprovalReplyMetadata,
} from "../infra/exec-approval-reply.js";
export { resolveExecApprovalCommandDisplay } from "../infra/exec-approval-command-display.js";
export {
  resolveExecApprovalAllowedDecisions,
  resolveExecApprovalRequestAllowedDecisions,
  type ExecApprovalDecision,
} from "../infra/exec-approvals.js";
export {
  buildPluginApprovalPendingReplyPayload,
  buildTypedPluginApprovalPendingReplyPayload,
} from "./approval-renderers.js";
