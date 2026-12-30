import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { OperatorScope } from "../../../src/gateway/operator-scopes.js";
import { roleScopesAllow } from "../../../src/shared/operator-scope-compat.js";
import {
  resolveBaseSessionMutationRequiredScope,
  resolveSessionMethodScope,
} from "../../../src/shared/session-method-scopes-base.js";
import type { GatewaySessionRow } from "../api/types.ts";
import type { ApplicationGatewaySnapshot } from "../app/gateway.ts";
import { invitedSessionAccess } from "../app/operator-access.ts";
import { t } from "../i18n/index.ts";
import { isGatewayMethodAdvertised } from "./gateway-methods.ts";
import { isSessionDeferredPatch } from "./sessions/patch.ts";

type SessionAccessRow = Pick<GatewaySessionRow, "sharingRole" | "invitedAccess" | "permissionMode">;

export type SessionMethodAccess =
  | { allowed: true; requiredScope: OperatorScope }
  | {
      allowed: false;
      requiredScope: OperatorScope;
      reason: string;
      cause: "disconnected" | "method-unavailable" | "missing-scope" | "session-not-owned";
    };

export type SessionMethodAccessRequest = {
  method: string;
  params?: unknown;
  requiredScope?: OperatorScope;
  missingScopeReasonKey?: string;
  sessionScope?: boolean;
  allowDeferred?: boolean;
  session?: SessionAccessRow;
  sessionAbsent?: boolean;
};

export function sessionAccessRowForBatch(rows: readonly SessionAccessRow[]) {
  return rows.find((row) => row.sharingRole !== "owner" && row.sharingRole !== "admin") ?? rows[0];
}

function deniedAccess(
  requiredScope: OperatorScope,
  cause: Exclude<SessionMethodAccess, { allowed: true }>["cause"],
  missingScopeReasonKey?: string,
): SessionMethodAccess {
  return {
    allowed: false,
    requiredScope,
    cause,
    reason: t(
      {
        disconnected: "sessionsView.actionRequiresConnection",
        "method-unavailable": "sessionsView.actionUnavailable",
        "session-not-owned": "sessionsView.actionRequiresOwnership",
        "missing-scope": missingScopeReasonKey ?? "sessionsView.actionPermissionDenied",
      }[cause],
    ),
  };
}

export function readSessionMethodScopeAccess(
  auth: { role?: string; scopes?: readonly string[] } | null | undefined,
  request: SessionMethodAccessRequest,
): SessionMethodAccess {
  const broadScope =
    request.requiredScope === "operator.admin"
      ? request.requiredScope
      : (resolveBaseSessionMutationRequiredScope(request.method, request.params) ??
        request.requiredScope);
  const requiredScope =
    (request.sessionScope && broadScope !== "operator.admin"
      ? resolveSessionMethodScope(request.method, request.params)
      : undefined) ?? broadScope;
  if (!requiredScope) {
    throw new Error(`Missing session method scope: ${request.method}`);
  }
  const invitation = invitedSessionAccess(request.session);
  if (request.sessionScope && invitation === "send" && broadScope !== "operator.admin") {
    const params = request.params;
    const stricterPermission =
      request.method === "sessions.patch" &&
      isRecord(params) &&
      Object.keys(params).every((key) =>
        ["key", "agentId", "expectedSessionId", "permissionMode"].includes(key),
      ) &&
      (params.permissionMode === "read-only" ||
        (params.permissionMode === "guarded" && request.session?.permissionMode !== "read-only"));
    const exactChatAbort =
      request.method === "chat.abort" &&
      isRecord(params) &&
      typeof params.runId === "string" &&
      params.runId.trim().length > 0 &&
      roleScopesAllow({
        role: auth?.role ?? "operator",
        requestedScopes: ["operator.sessions.read"],
        allowedScopes: auth?.scopes ?? [],
      });
    if (request.method === "chat.send" || stricterPermission || exactChatAbort) {
      return { allowed: true, requiredScope };
    }
  }
  const scopes = auth?.scopes;
  const role = auth?.role ?? "operator";
  if (
    !Array.isArray(scopes) ||
    !roleScopesAllow({ role, requestedScopes: [requiredScope], allowedScopes: scopes })
  ) {
    return deniedAccess(requiredScope, "missing-scope", request.missingScopeReasonKey);
  }
  const patch =
    request.method === "sessions.patchMany" && isRecord(request.params)
      ? request.params.patch
      : request.method === "sessions.patch"
        ? request.params
        : undefined;
  const patchNeedsOwner =
    isRecord(patch) &&
    (typeof patch.archived === "boolean" ||
      Object.hasOwn(patch, "communication") ||
      Object.hasOwn(patch, "sidebarParentKey")) &&
    !roleScopesAllow({ role, requestedScopes: ["operator.admin"], allowedScopes: scopes });
  const createsWithoutParent =
    (request.method === "sessions.create" &&
      !(
        isRecord(request.params) &&
        typeof request.params.parentSessionKey === "string" &&
        request.params.parentSessionKey.trim()
      )) ||
    (request.method === "chat.send" && request.sessionAbsent === true && !request.session);
  if (
    (patchNeedsOwner ||
      (requiredScope === "operator.sessions.write" &&
        !roleScopesAllow({ role, requestedScopes: ["operator.write"], allowedScopes: scopes }) &&
        !createsWithoutParent)) &&
    request.session?.sharingRole !== "owner" &&
    request.session?.sharingRole !== "admin"
  ) {
    return deniedAccess(requiredScope, "session-not-owned");
  }
  return { allowed: true, requiredScope };
}

export function readSessionMethodAccess(
  snapshot: Pick<ApplicationGatewaySnapshot, "client" | "hello" | "phase"> | null | undefined,
  request: SessionMethodAccessRequest,
): SessionMethodAccess {
  const access = readSessionMethodScopeAccess(snapshot?.hello?.auth, request);
  const deferredMutation =
    request.allowDeferred &&
    isRecord(request.params) &&
    ((request.method === "sessions.patch" &&
      isSessionDeferredPatch(
        Object.fromEntries(
          Object.entries(request.params).filter(
            ([key]) => key !== "key" && key !== "agentId" && key !== "expectedSessionId",
          ),
        ),
      )) ||
      request.method === "sessions.delete") &&
    snapshot?.hello &&
    snapshot.client &&
    snapshot.phase !== "stopped" &&
    !snapshot.client.offlineRecoveryRetired;
  if ((!deferredMutation && snapshot?.phase !== "connected") || !snapshot?.client) {
    return deniedAccess(access.requiredScope, "disconnected");
  }
  if (isGatewayMethodAdvertised(snapshot, request.method) !== true) {
    return deniedAccess(access.requiredScope, "method-unavailable");
  }
  return access;
}
