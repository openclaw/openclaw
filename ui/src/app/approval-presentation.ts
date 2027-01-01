import type { PluginApprovalPresentationScope } from "../../../packages/gateway-protocol/src/schema/approvals.ts";

export function grantsForSession(
  scope: PluginApprovalPresentationScope | null | undefined,
): boolean {
  return scope?.kind === "participant-session-grant";
}
