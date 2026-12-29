import {
  isOpenClawIdTunnelPrincipalCurrent,
  sameAuthority,
} from "./openclaw-id/tunnel-principal.js";
import {
  listRemoteApprovalIds,
  readRemoteApprovalRequester,
} from "./operator-approval-requester.js";
import { resolveAuthenticatedConnectionProfileId } from "./server-methods/gateway-personal-caller.js";
import type { GatewayClient } from "./server-methods/types.js";

export function isRemoteApprovalRequester(
  approvalId: string,
  client: GatewayClient | null,
): boolean {
  const requester = readRemoteApprovalRequester(approvalId);
  const principal = client?.internal?.openclawIdPrincipal;
  if (
    !requester ||
    !principal?.authority ||
    principal.kind === "node" ||
    !sameAuthority(requester.authority, principal.authority) ||
    !isOpenClawIdTunnelPrincipalCurrent(principal)
  ) {
    return false;
  }
  const profileId = client?.internal?.verifiedPushRecipient
    ? client.authenticatedUserProfile?.profileId
    : resolveAuthenticatedConnectionProfileId(client);
  return Boolean(profileId) && profileId === requester.profileId;
}

export function listRemoteApprovalsOf(client: GatewayClient | null): string[] {
  return listRemoteApprovalIds().filter((id) => isRemoteApprovalRequester(id, client));
}
