import { rebindPersonalNodeOwners } from "../../infra/device-pairing-node.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { prepareUserProfileRoleAuthority } from "../../state/user-channel-identity-operations.js";
import { stopWorkStartedBy } from "../chat-abort-stop-work.js";
import { invalidateOperatorRolePolicy } from "../operator-role-policy.js";
import type { GatewayRequestContext } from "./types.js";

export function prepareProfileRetirement(context: GatewayRequestContext) {
  const retired = new Set<string>();
  return {
    onProfilesRetired: (profileIds: string[]) => {
      for (const profileId of profileIds) {
        retired.add(profileId);
      }
    },
    disconnectProfiles: (profileIds: string[]) => {
      for (const profileId of profileIds) {
        invalidateOperatorRolePolicy(profileId);
        context.disconnectClientsForUserProfile?.(profileId);
      }
    },
    rebindPersonalNodes: async (toProfileId: string) => {
      if (retired.size === 0) {
        return;
      }
      await prepareUserProfileRoleAuthority(toProfileId)
        .then((authority) =>
          rebindPersonalNodeOwners({
            fromProfileIds: [...new Set([...retired, ...(authority?.aliases ?? [])])].filter(
              (profileId) => profileId !== toProfileId,
            ),
            toProfileId,
            isOwnerCurrent: () => authority?.profileId === toProfileId && authority.isCurrent(),
          }),
        )
        .catch((error: unknown) => {
          context.logGateway.warn(
            `personal node owner rebind after profile retirement failed: ${formatErrorMessage(error)}`,
          );
        });
    },
    settle: async () => {
      for (const profileId of retired) {
        await stopWorkStartedBy(context, { profileId, stopReason: "access-removed" });
        retired.delete(profileId);
      }
    },
  };
}
