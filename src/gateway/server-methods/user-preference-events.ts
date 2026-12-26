import { USER_PREFS_ENTRY_LIMIT } from "../../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { readResidentUserProfileId } from "../../state/user-profile-list.js";
import type { GatewayRequestContext } from "./types.js";

export function publishUserPreferencesChanged(
  context: GatewayRequestContext,
  profileId: string,
  keys: string[],
  removedDeviceIds?: ReadonlySet<string>,
): void {
  if (!keys.length || !context.getClientConnIds) {
    return;
  }
  const canonicalProfileId = readResidentUserProfileId(profileId);
  if (!canonicalProfileId) {
    return;
  }
  const connIds = context.getClientConnIds((client) => {
    if (
      removedDeviceIds &&
      client.connect.device &&
      removedDeviceIds.has(client.connect.device.id)
    ) {
      return false;
    }
    const connectedProfileId = client.authenticatedUserProfile?.profileId;
    return Boolean(
      connectedProfileId &&
      (connectedProfileId === canonicalProfileId ||
        readResidentUserProfileId(connectedProfileId) === canonicalProfileId),
    );
  });
  if (!connIds?.size) {
    return;
  }
  for (let offset = 0; offset < keys.length; offset += USER_PREFS_ENTRY_LIMIT) {
    context.broadcastToConnIds(
      "users.prefs.changed",
      { profileId: canonicalProfileId, keys: keys.slice(offset, offset + USER_PREFS_ENTRY_LIMIT) },
      connIds,
    );
  }
}
