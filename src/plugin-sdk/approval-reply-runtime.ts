import { resolveGatewayPublicOrigin } from "../config/gateway-public-origin.js";
import type { OpenClawConfig } from "../config/types.js";

export { truncateExecApprovalCommand } from "../infra/exec-approval-text-sanitize.js";

/** Review link for a shortened native exec card; never enables a disabled Control UI. */
export function resolveExecApprovalReviewUrl(
  cfg: OpenClawConfig,
  approvalId: string,
): string | undefined {
  const origin = resolveGatewayPublicOrigin(cfg);
  if (!origin || cfg.gateway?.controlUi?.enabled === false) {
    return undefined;
  }
  const basePath = cfg.gateway?.controlUi?.basePath?.trim().replace(/^\/+|\/+$/g, "") ?? "";
  return `${origin}${basePath ? `/${basePath}` : ""}/approve/${encodeURIComponent(approvalId)}`;
}

export {
  // Shipped Plugin SDK compatibility alias; remove in the next major release.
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
