import type { ExecApprovalDecision } from "./exec-approvals.js";
import { resolvePluginApprovalRequestAllowedDecisions } from "./plugin-approvals.js";

export function resolveCanonicalPluginApprovalRequestAllowedDecisions(params?: {
  allowedDecisions?: readonly ExecApprovalDecision[] | readonly string[] | null;
}): readonly ExecApprovalDecision[] {
  const allowedDecisions = resolvePluginApprovalRequestAllowedDecisions(params);
  return allowedDecisions.includes("deny") ? allowedDecisions : [...allowedDecisions, "deny"];
}
