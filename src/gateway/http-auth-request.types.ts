import type { GatewayAuthResult } from "./auth.js";
import type { ControlUiPluginTabAuthGrant } from "./control-ui-plugin-tabs.js";
import type { AuthenticatedHttpUserProfile } from "./http-auth-user-profile.js";
import type { VerifiedHttpOperatorDeviceToken } from "./http-operator-device-token.js";

export type AuthorizedGatewayHttpRequest = AuthenticatedHttpUserProfile & {
  authMethod?: GatewayAuthResult["method"];
  user?: string;
  trustDeclaredOperatorScopes: boolean;
  deviceOperatorScopes?: string[];
  operatorDeviceTokenIdentity?: VerifiedHttpOperatorDeviceToken["identity"];
  revalidate?: () => Promise<void>;
  hasCurrentClientAuthority?: () => boolean;
  controlUiPluginGrants?: ControlUiPluginTabAuthGrant[];
  controlUiPluginGrant?: ControlUiPluginTabAuthGrant;
};
