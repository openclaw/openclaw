import type { IncomingMessage } from "node:http";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { intersectOperatorScopes } from "../shared/operator-scope-compat.js";
import { usesSharedSecretGatewayMethod } from "./gateway-owner-profile.js";
import type { AuthorizedGatewayHttpRequest } from "./http-auth-request.types.js";
import { applyHttpOperatorRoleScopeCeiling } from "./http-auth-user-profile.js";
import { getHeader } from "./http-header-value.js";
import { getRemoteControlUiIngressContext } from "./ingress-attribution.js";
import { ADMIN_SCOPE, CLI_DEFAULT_OPERATOR_SCOPES } from "./method-scopes.js";

export function resolveTrustedHttpOperatorScopes(
  req: IncomingMessage,
  requestAuth: Pick<
    AuthorizedGatewayHttpRequest,
    "trustDeclaredOperatorScopes" | "operatorRolePolicy"
  >,
): string[] {
  const ingress = getRemoteControlUiIngressContext(req);
  if (ingress) {
    const scopes = ingress.resolvePrincipal().scopes;
    const header = getHeader(req, "x-openclaw-scopes");
    return header === undefined
      ? scopes
      : intersectOperatorScopes(
          scopes,
          header
            .split(",")
            .map((scope) => scope.trim())
            .filter(Boolean),
        );
  }
  if (!requestAuth.trustDeclaredOperatorScopes) {
    // Gateway bearer auth only proves possession of the shared secret. Do not
    // let HTTP clients self-assert operator scopes through request headers.
    return [];
  }

  const headerValue = getHeader(req, "x-openclaw-scopes");
  // Missing headers preserve trusted-client defaults; present empty headers grant nothing.
  const scopes =
    headerValue === undefined
      ? [...CLI_DEFAULT_OPERATOR_SCOPES]
      : headerValue
          .split(",")
          .map((scope) => scope.trim())
          .filter((scope) => scope.length > 0);
  return applyHttpOperatorRoleScopeCeiling(scopes, requestAuth);
}

export function resolveSharedSecretHttpOperatorScopes(
  req: IncomingMessage,
  requestAuth: AuthorizedGatewayHttpRequest,
): string[] {
  if (usesSharedSecretGatewayMethod(requestAuth.authMethod)) {
    // Shared-secret HTTP bearer auth is a documented trusted-operator surface
    // for direct HTTP surfaces that opt into it. This is designed-as-is:
    // token/password auth proves possession of the gateway operator secret, not
    // a narrower per-request scope identity, so restore the normal defaults.
    return [...CLI_DEFAULT_OPERATOR_SCOPES];
  }
  return resolveTrustedHttpOperatorScopes(req, requestAuth);
}

export function resolveOpenAiCompatibleHttpSenderIsOwner(
  req: IncomingMessage,
  requestAuth: AuthorizedGatewayHttpRequest,
): boolean {
  return resolveSharedSecretHttpOperatorScopes(req, requestAuth).includes(ADMIN_SCOPE);
}

export function authorizeOpenAiCompatibleHttpModelOverride(
  req: IncomingMessage,
  requestAuth: AuthorizedGatewayHttpRequest,
): { allowed: true } | { allowed: false; missingScope: typeof ADMIN_SCOPE } {
  const requestedModelOverride = normalizeOptionalString(getHeader(req, "x-openclaw-model"));
  if (!requestedModelOverride || resolveOpenAiCompatibleHttpSenderIsOwner(req, requestAuth)) {
    return { allowed: true };
  }
  return { allowed: false, missingScope: ADMIN_SCOPE };
}
