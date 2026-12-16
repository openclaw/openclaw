import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/users.js";
import type { SessionEntry } from "../config/sessions.js";
import {
  authorizeControlUiReadRequestOrReply,
  type AuthorizedControlUiReadRequest,
} from "./http-auth-utils.js";
import { sendJson } from "./http-common.js";
import { getRemoteControlUiIngressContext } from "./ingress-attribution.js";
import { ADMIN_SCOPE } from "./method-scopes.js";
import { prepareSessionCreatorProfile } from "./session-creator.js";
import { createProfileSessionEntryFilter } from "./session-sharing-read.js";

type ControlUiSessionReadFilter = (
  sessionKey: string | undefined,
  entry: Pick<SessionEntry, "createdActor" | "visibility" | "incognito">,
) => boolean;

export type AuthorizedControlUiSessionOwnerReadRequest = AuthorizedControlUiReadRequest & {
  canReadSession: ControlUiSessionReadFilter;
};

export async function authorizeControlUiSessionOwnerReadRequestOrReply(
  params: Omit<
    Parameters<typeof authorizeControlUiReadRequestOrReply>[0],
    "allowQueryToken" | "requiredOperatorMethod"
  >,
): Promise<AuthorizedControlUiSessionOwnerReadRequest | null> {
  const requestAuth = await authorizeControlUiReadRequestOrReply({
    ...params,
    requiredOperatorMethod: "sessions.list",
  });
  if (!requestAuth) {
    return null;
  }
  if (
    requestAuth.operatorScopes.includes(ADMIN_SCOPE) ||
    (getRemoteControlUiIngressContext(params.req) &&
      requestAuth.authenticatedUserProfile?.profileId === GATEWAY_OWNER_PROFILE_ID)
  ) {
    return { ...requestAuth, canReadSession: () => true };
  }
  const profile = requestAuth.preparedSessionProfile;
  if (!profile?.profileId) {
    sendJson(params.res, 403, {
      ok: false,
      error: { message: "owner access required", type: "forbidden" },
    });
    return null;
  }
  const canReadSession = createProfileSessionEntryFilter(
    { profileId: profile.profileId, sessionCap: requestAuth.operatorRolePolicy?.sessions.others },
    prepareSessionCreatorProfile(profile.profileId, profile.aliases),
  );
  return { ...requestAuth, canReadSession };
}
