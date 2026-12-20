import { rebindPersonalNodeOwners } from "../infra/device-pairing-node.js";
import { prepareUserProfileRoleAuthority } from "../state/user-channel-identity-operations.js";

export async function preparePersonalNodeConnectOwner(
  storedProfileId: string,
  admittedProfileId?: string,
): Promise<{ profileId: string; isCurrent: () => boolean } | undefined> {
  const owner = await prepareUserProfileRoleAuthority(storedProfileId);
  if (!owner || (admittedProfileId !== undefined && owner.profileId !== admittedProfileId)) {
    return undefined;
  }
  if (owner.profileId !== storedProfileId) {
    await rebindPersonalNodeOwners({
      fromProfileIds: [storedProfileId],
      toProfileId: owner.profileId,
      isOwnerCurrent: owner.isCurrent,
    });
  }
  return owner;
}
