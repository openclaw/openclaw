import {
  ErrorCodes,
  errorShape,
  missingScopeErrorShape,
  type ErrorShape,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  gatewayStartupUnavailableDetails,
  GATEWAY_STARTUP_RETRY_AFTER_MS,
} from "../../../packages/gateway-protocol/src/startup-unavailable.js";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { operatorScopeSatisfied } from "../../shared/operator-scope-compat.js";
import {
  resolveSessionMethodScope,
  type SessionOperatorScope,
} from "../../shared/session-method-scopes-base.js";
import { holdsCronManagementGrant } from "../cron-creator-authority-grant.js";
import { authorizeParticipationExecApprovalMethod } from "../exec-approval-participation.js";
import { readParticipantPublicationAuthority } from "../github-publication-participation.js";
import { isInProcessSessionRun } from "../in-process-session-run.js";
import {
  ADMIN_SCOPE,
  authorizeOperatorScopesForMethod,
  authorizeOperatorScopesForRequiredScope,
  resolveAgentRuntimeCronScope,
  requiresSessionParticipation,
  resolveLeastPrivilegeOperatorScopesForMethod,
} from "../method-scopes.js";
import type { GatewayMethodRegistryView } from "../methods/descriptor.js";
import { isHostPluginApprovalCall } from "../operator-approval-authorization.js";
import {
  authorizeCurrentOperatorRoleScopes,
  resolveGatewayOperatorRoleActor,
} from "../operator-role-policy.js";
import { APPROVALS_SCOPE, isOperatorScope } from "../operator-scopes.js";
import {
  isPublicationTransportCurrent,
  isPublicationTransportEnabled,
  isPublicationTransportMethod,
  isPublicationTransportScope,
} from "../publication-reader.js";
import { isRoleAuthorizedForMethod, parseGatewayRole } from "../role-policy.js";
import { isDirectCronOwnerClient, isHumanCronMutation } from "./cron-human-owner.js";
import { resolveAuthenticatedPersonalGatewayProfileId } from "./gateway-personal-caller.js";
import type { GatewayRequestContext, GatewayRequestOptions } from "./shared-types.js";

export function gatewayStartupUnavailableError(method: string): ErrorShape {
  return errorShape(ErrorCodes.UNAVAILABLE, `${method} unavailable during gateway startup`, {
    retryable: true,
    retryAfterMs: GATEWAY_STARTUP_RETRY_AFTER_MS,
    details: { ...gatewayStartupUnavailableDetails(), method },
  });
}

function authorizeGatewayMethodScopes(
  method: string,
  scopes: readonly string[],
  params: unknown,
  methodRegistry: GatewayMethodRegistryView,
  operatorAuthority?: AdmittedRunOperatorAuthority,
) {
  const registeredScope = methodRegistry.getScope(method);
  let scopeAuth = isOperatorScope(registeredScope)
    ? authorizeOperatorScopesForRequiredScope(
        registeredScope,
        scopes,
        methodRegistry.getSessionAccess?.(method)?.allowOwnSessionScope
          ? "operator.sessions.write"
          : resolveSessionMethodScope(method, params),
        method,
      )
    : authorizeOperatorScopesForMethod(method, scopes, params);
  if (!scopeAuth.allowed && isInProcessSessionRun(method, params)) {
    scopeAuth = authorizeOperatorScopesForRequiredScope(
      operatorAuthority?.participationCeiling ? "operator.read" : scopeAuth.missingScope,
      scopes,
      operatorAuthority?.participationCeiling
        ? "operator.sessions.read"
        : "operator.sessions.write",
      method,
    );
  }
  return scopeAuth;
}

const PERSONAL_NODE_METHODS = new Set([
  "node.event",
  "node.invoke.result",
  "node.invoke.progress",
  "node.pending.pull",
  "node.pending.ack",
  "node.pending.drain",
]);

export function authorizeGatewayMethod(
  method: string,
  client: GatewayRequestOptions["client"],
  params: unknown,
  methodRegistry: GatewayMethodRegistryView,
  context: GatewayRequestContext,
): { error: ErrorShape | null; sessionScope?: SessionOperatorScope; participationRequired?: true } {
  if (
    client?.internal?.publicationTransport ||
    client?.connect.scopes?.some(isPublicationTransportScope)
  ) {
    const admission = client.internal?.publicationTransport;
    const allowed =
      isPublicationTransportCurrent(admission) &&
      isPublicationTransportEnabled(admission.scope) &&
      !client.invalidated &&
      client.isDeviceTokenAuth === true &&
      client.connect.role === "operator" &&
      client.connect.scopes?.length === 1 &&
      client.connect.scopes[0] === admission.scope &&
      client.connect.device?.id === admission.deviceId &&
      client.internal?.operatorDeviceTokenIdentity?.key === admission.key &&
      !client.internal?.syntheticClient &&
      !client.authenticatedUserProfile &&
      !client.internal?.operatorRoleActor &&
      isPublicationTransportMethod(methodRegistry, method, admission.scope);
    return {
      error: allowed
        ? null
        : errorShape(ErrorCodes.FORBIDDEN, "publication transport method denied"),
    };
  }
  if (!client?.connect || method === "health") {
    return { error: null };
  }
  const roleRaw = client.connect.role ?? "operator";
  const role = parseGatewayRole(roleRaw);
  if (!role) {
    return { error: errorShape(ErrorCodes.INVALID_REQUEST, `unauthorized role: ${roleRaw}`) };
  }
  const scopes = client.connect.scopes ?? [];
  if (!isRoleAuthorizedForMethod(role, method)) {
    return { error: errorShape(ErrorCodes.INVALID_REQUEST, `unauthorized role: ${role}`) };
  }
  if (role === "node") {
    return {
      error:
        client.internal?.personalNodeOwnerProfileId && !PERSONAL_NODE_METHODS.has(method)
          ? errorShape(ErrorCodes.FORBIDDEN, "personal nodes cannot provide shared infrastructure")
          : null,
    };
  }
  if (client.invalidated) {
    return {
      error: errorShape(
        ErrorCodes.FORBIDDEN,
        "This connection lost access. Reconnect and try again.",
      ),
    };
  }
  if (resolveGatewayOperatorRoleActor(client)?.kind === "operator") {
    const roleError = authorizeCurrentOperatorRoleScopes(
      client,
      (context.getCommittedRuntimeConfig ?? context.getRuntimeConfig)(),
    );
    if (roleError) {
      return { error: roleError };
    }
  }
  if (method === "device.scopes.requestUpgrade" || method === "device.scopes.waitUpgrade") {
    return { error: null };
  }
  const participationApproval = authorizeParticipationExecApprovalMethod({
    method,
    params,
    client,
    manager: context.execApprovalManager,
    pluginManager: context.pluginApprovalManager,
  });
  if (participationApproval !== undefined) {
    return {
      error: participationApproval
        ? null
        : errorShape(
            ErrorCodes.FORBIDDEN,
            "Only the session creator or an administrator may review this participation approval.",
          ),
    };
  }
  if (context.unavailableGatewayMethods?.size && !methodRegistry.getHandler(method)) {
    return { error: gatewayStartupUnavailableError(method) };
  }
  if (scopes.includes(ADMIN_SCOPE)) {
    return { error: null };
  }
  const registeredScope = methodRegistry.getScope(method);
  if (registeredScope === APPROVALS_SCOPE && isHostPluginApprovalCall(method, client)) {
    return { error: null };
  }
  const scopeAuth = authorizeGatewayMethodScopes(
    method,
    scopes,
    params,
    methodRegistry,
    client.internal?.operatorRunAuthority,
  );
  if (!scopeAuth.allowed) {
    if (
      requiresSessionParticipation(method, scopes, params) &&
      (readParticipantPublicationAuthority(method, params) !== undefined ||
        (!client.internal?.syntheticClient &&
          resolveAuthenticatedPersonalGatewayProfileId(client)) ||
        (method === "chat.send" &&
          client.internal?.operatorRunAuthority?.participationCeiling !== undefined))
    ) {
      return { error: null, participationRequired: true };
    }
    if (isHumanCronMutation(method) && isDirectCronOwnerClient(client)) {
      return { error: null };
    }
    const runtimeIdentity = client.internal?.agentRuntimeIdentity;
    if (
      runtimeIdentity?.cronManagementGrant &&
      holdsCronManagementGrant(runtimeIdentity.cronManagementGrant, runtimeIdentity, method)
    ) {
      return { error: null };
    }
    const cronScope = runtimeIdentity && resolveAgentRuntimeCronScope(method);
    if (cronScope && operatorScopeSatisfied(cronScope, scopes)) {
      return { error: null };
    }
    const resolvedRequiredScopes = isOperatorScope(registeredScope)
      ? [registeredScope]
      : resolveLeastPrivilegeOperatorScopesForMethod(method, params);
    return {
      error: missingScopeErrorShape({
        missingScope: scopeAuth.missingScope,
        requiredScopes:
          resolvedRequiredScopes.length > 0 ? resolvedRequiredScopes : [scopeAuth.missingScope],
      }),
    };
  }
  return { error: null, sessionScope: scopeAuth.sessionScope };
}
