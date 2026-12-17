import type { IncomingMessage } from "node:http";
import { intersectOperatorScopes, roleScopesAllow } from "../../shared/operator-scope-compat.js";
import { applyHttpOperatorRoleScopeCeiling } from "../http-auth-user-profile.js";
import {
  getHeader,
  resolveTrustedHttpOperatorScopes,
  type AuthorizedGatewayHttpRequest,
} from "../http-auth-utils.js";
import { CLI_DEFAULT_OPERATOR_SCOPES, WRITE_SCOPE } from "../method-scopes.js";

export type PluginRouteRuntimeScopeSurface = "write-default" | "trusted-operator";

export function resolvePluginRouteRuntimeOperatorScopes(
  req: IncomingMessage,
  requestAuth: AuthorizedGatewayHttpRequest,
  surface: PluginRouteRuntimeScopeSurface = "write-default",
): string[] {
  if (requestAuth.authMethod === "remote-ingress") {
    const scopes = resolveTrustedHttpOperatorScopes(req, requestAuth);
    return surface === "trusted-operator" ? scopes : intersectOperatorScopes(scopes, [WRITE_SCOPE]);
  }
  if (requestAuth.authMethod === "device-token") {
    const deviceScopes = applyHttpOperatorRoleScopeCeiling(
      requestAuth.deviceOperatorScopes ?? [],
      requestAuth,
    );
    return surface === "trusted-operator"
      ? deviceScopes
      : [WRITE_SCOPE].filter((scope) =>
          roleScopesAllow({
            role: "operator",
            requestedScopes: [scope],
            allowedScopes: deviceScopes,
          }),
        );
  }
  const useTrustedScopes =
    surface === "trusted-operator"
      ? requestAuth.trustDeclaredOperatorScopes
      : requestAuth.authMethod === "trusted-proxy" &&
        getHeader(req, "x-openclaw-scopes") !== undefined;
  if (useTrustedScopes) {
    return resolveTrustedHttpOperatorScopes(req, requestAuth);
  }
  const defaultScopes =
    surface === "trusted-operator" ? [...CLI_DEFAULT_OPERATOR_SCOPES] : [WRITE_SCOPE];
  return applyHttpOperatorRoleScopeCeiling(defaultScopes, requestAuth);
}
