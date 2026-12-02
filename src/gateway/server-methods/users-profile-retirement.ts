import { stopWorkStartedBy } from "../chat-abort-stop-work.js";
import { invalidateOperatorRolePolicy } from "../operator-role-policy.js";
import { cancelOperatorStartedWork } from "../operator-started-work.js";
import type { GatewayRequestContext } from "./types.js";

export function prepareProfileRetirement(context: GatewayRequestContext) {
  const retired = new Set<string>();
  return {
    onProfilesRetired: (profileIds: string[]) => {
      for (const profileId of profileIds) {
        retired.add(profileId);
        invalidateOperatorRolePolicy(profileId);
        context.disconnectClientsForUserProfile?.(profileId);
        cancelOperatorStartedWork({
          resolveGatewayContext: context.resolveGatewayContext,
          profileId,
        });
      }
    },
    settle: async () => {
      for (const profileId of retired) {
        await stopWorkStartedBy(context, { profileId, stopReason: "access-removed" });
        retired.delete(profileId);
      }
    },
  };
}
