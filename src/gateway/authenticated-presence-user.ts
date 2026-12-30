import type { SystemPresence } from "../infra/system-presence.js";
import { buildControlUiUserAvatarPath } from "./control-ui-contract.js";

export function buildAuthenticatedPresenceUser(params: {
  authenticatedUserId?: string;
  authenticatedUserIsTailscaleProvider?: boolean;
  authenticatedUserIsGuest?: boolean;
  authenticatedUserProfile?: {
    profileId: string;
    displayName: string | null;
    avatarRevision: string;
  };
}): SystemPresence["user"] | undefined {
  if (!params.authenticatedUserProfile) {
    const id = params.authenticatedUserId;
    return id && (params.authenticatedUserIsTailscaleProvider || !id.includes("@"))
      ? { id }
      : undefined;
  }
  return {
    id: params.authenticatedUserProfile.profileId,
    identity: { type: "profile", id: params.authenticatedUserProfile.profileId },
    ...(params.authenticatedUserIsGuest !== undefined
      ? { isGuest: params.authenticatedUserIsGuest }
      : {}),
    ...(params.authenticatedUserProfile.displayName
      ? { name: params.authenticatedUserProfile.displayName }
      : {}),
    avatarUrl: buildControlUiUserAvatarPath(
      params.authenticatedUserProfile.profileId,
      params.authenticatedUserProfile.avatarRevision,
    ),
  };
}
