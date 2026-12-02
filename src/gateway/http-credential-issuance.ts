import { GatewayRequestAuthorityExpiredError } from "../infra/operator-authority-error.js";
import { intersectOperatorScopes } from "../shared/operator-scope-compat.js";
import type { GatewayAuthResult } from "./auth.js";
import type { AuthenticatedHttpUserProfile } from "./http-auth-user-profile.js";
import { authorizeOperatorScopesForMethod } from "./method-scopes.js";
import { hasCurrentGatewayOperatorAccess } from "./operator-access-policy.js";

export type HttpCredentialIssuanceIdentity = {
  authResult: GatewayAuthResult;
  profile: AuthenticatedHttpUserProfile;
  scopes: readonly string[];
};

/** The HTTP authentication owner validates its original source at a new security commit. */
export function captureHttpCredentialIssuance(
  original: HttpCredentialIssuanceIdentity,
  authenticate: () => Promise<HttpCredentialIssuanceIdentity | undefined>,
): (method: string) => Promise<void> {
  const profileId = original.profile.authenticatedUserProfile?.profileId;
  const personProfileId = original.profile.personProfileId;
  const grant = original.profile.operatorAccessAuthority?.gatewayAccessGrant;
  const grantRef = grant ? { ...grant } : grant;
  const scopes = [...original.scopes];
  return async (method) => {
    if (
      original.profile.hasCurrentProfileAuthority?.() === false ||
      !hasCurrentGatewayOperatorAccess(original.profile.operatorAccessAuthority)
    ) {
      throw new GatewayRequestAuthorityExpiredError();
    }
    const current = await authenticate();
    if (
      !current?.authResult.ok ||
      current.authResult.method !== original.authResult.method ||
      current.authResult.user !== original.authResult.user ||
      current.profile.authenticatedUserProfile?.profileId !== profileId ||
      current.profile.personProfileId !== personProfileId ||
      (grantRef !== undefined &&
        (current.profile.operatorAccessAuthority?.gatewayAccessGrant?.pluginId !==
          grantRef?.pluginId ||
          current.profile.operatorAccessAuthority?.gatewayAccessGrant?.grantId !==
            grantRef?.grantId)) ||
      !authorizeOperatorScopesForMethod(method, intersectOperatorScopes(scopes, current.scopes))
        .allowed
    ) {
      throw new GatewayRequestAuthorityExpiredError();
    }
  };
}
