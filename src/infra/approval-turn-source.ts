import { getRuntimeConfig } from "../config/config.js";
import { INTERNAL_MESSAGE_CHANNEL, normalizeMessageChannel } from "../utils/message-channel.js";
import type { ChannelApprovalKind } from "./approval-types.js";
import { resolveApprovalInitiatingSurfaceStateAsync } from "./exec-approval-surface.js";
import type { PluginApprovalRequest } from "./plugin-approvals.js";

export async function hasApprovalTurnSourceRoute(params: {
  turnSourceChannel?: string | null;
  turnSourceAccountId?: string | null;
  approvalKind?: ChannelApprovalKind;
  request?: PluginApprovalRequest;
}): Promise<boolean> {
  const channel = normalizeMessageChannel(params.turnSourceChannel);
  if (!channel || channel === INTERNAL_MESSAGE_CHANNEL || channel === "tui") {
    return false;
  }
  return (
    (
      await resolveApprovalInitiatingSurfaceStateAsync({
        channel,
        accountId: params.turnSourceAccountId,
        cfg: getRuntimeConfig(),
        approvalKind: params.approvalKind ?? "exec",
        ...(params.request ? { request: params.request } : {}),
      })
    ).kind === "enabled"
  );
}
