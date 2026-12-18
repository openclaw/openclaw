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
    settle: async () => {
      for (const profileId of retired) {
        await stopWorkStartedBy(context, { profileId, stopReason: "access-removed" });
        retired.delete(profileId);
      }
    },
  };
}
