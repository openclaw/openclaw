import { roleScopesAllow } from "../../../src/shared/operator-scope-compat.js";
import type { GatewaySessionRow } from "../api/types.ts";
import {
  canCallGatewayMethod,
  canPresentGatewayMethod,
  isGatewayMethodAdvertised,
} from "../lib/gateway-methods.ts";
import type { ApplicationGatewaySnapshot } from "./gateway.ts";

type OperatorAuth = {
  role?: string;
  scopes?: readonly string[];
  sessionCap?: NonNullable<ApplicationGatewaySnapshot["hello"]>["auth"]["sessionCap"];
} | null;
function hasOperatorScope(
  auth: OperatorAuth,
  requestedScope:
    | "operator.read"
    | "operator.sessions.read"
    | "operator.write"
    | "operator.admin"
    | "operator.pairing"
    | "operator.approvals",
  missingAuthHasAccess: boolean,
): boolean {
  if (!auth) {
    return missingAuthHasAccess;
  }
  if (!auth.scopes) {
    return true;
  }
  return roleScopesAllow({
    role: auth.role ?? "operator",
    requestedScopes: [requestedScope],
    allowedScopes: auth.scopes,
  });
}

export function readGatewayOperatorAccess(
  snapshot: Pick<ApplicationGatewaySnapshot, "hello"> | null | undefined,
) {
  const auth = snapshot?.hello?.auth ?? null;
  return {
    canWrite: hasOperatorWriteAccess(auth),
    canAdmin: hasOperatorAdminAccess(auth),
    canPair: hasOperatorPairingAccess(auth),
    canReviewApprovals: !auth || hasOperatorApprovalsAccess(auth),
    canGrantApprovals: hasOperatorApprovalsAccess(auth),
  };
}

export function hasOperatorWriteAccess(auth: OperatorAuth): boolean {
  return hasOperatorScope(auth, "operator.write", true);
}

export function hasOperatorReadAccess(auth: OperatorAuth): boolean {
  return hasOperatorScope(auth, "operator.read", true);
}

export function hasOperatorAdminAccess(auth: OperatorAuth): boolean {
  return hasOperatorScope(auth, "operator.admin", true);
}

export function hasOperatorPairingAccess(auth: OperatorAuth): boolean {
  return hasOperatorScope(auth, "operator.pairing", false);
}

export function hasOperatorApprovalsAccess(auth: OperatorAuth): boolean {
  return hasOperatorScope(auth, "operator.approvals", false);
}

export { isRestrictedSessionGuest } from "../../../src/shared/operator-scope-compat.js";

export function hasOperatorSelfReadAccess(auth: OperatorAuth): boolean {
  return hasOperatorReadAccess(auth) || hasOperatorScope(auth, "operator.sessions.read", true);
}

export function canReactToSession(
  snapshot: Pick<ApplicationGatewaySnapshot, "hello" | "phase" | "client">,
  session: Pick<GatewaySessionRow, "sharingRole" | "visibility"> | undefined,
  options: { archived: boolean; catalog: boolean },
): boolean {
  const auth = snapshot.hello?.auth;
  const cap = auth?.sessionCap;
  const role = session?.sharingRole;
  const canDefer =
    snapshot.phase !== "stopped" && snapshot.client && !snapshot.client.offlineRecoveryRetired;
  const actionAvailable = canDefer
    ? canPresentGatewayMethod(snapshot, "session.reactions.set", "operator.write")
    : canCallGatewayMethod(snapshot, "session.reactions.set", "operator.write");
  if (
    !session ||
    !role ||
    options.archived ||
    options.catalog ||
    cap === "none" ||
    !actionAvailable
  ) {
    return false;
  }
  const visibility = session.visibility ?? "shared";
  if (visibility === "draft") {
    return role === "owner" || role === "admin";
  }
  if (role !== "viewer") {
    return true;
  }
  return visibility === "shared"
    ? cap !== "view" && cap !== "suggest"
    : visibility === "suggest" && cap !== "view";
}

export function invitedSessionAccess(
  session: Pick<GatewaySessionRow, "sharingRole" | "invitedAccess"> | undefined,
) {
  return session?.sharingRole === "member" || session?.sharingRole === "viewer"
    ? session.invitedAccess
    : undefined;
}

export function sessionParticipationBlocked(
  session: Pick<GatewaySessionRow, "sharingRole" | "visibility" | "invitedAccess">,
): boolean {
  const { sharingRole, visibility, invitedAccess } = session;
  if (sharingRole === "owner" || sharingRole === "admin") {
    return false;
  }
  if (invitedAccess !== undefined) {
    return invitedAccess !== "send";
  }
  return (
    visibility === "draft" ||
    (visibility !== undefined && visibility !== "shared" && sharingRole === "viewer")
  );
}

export function canSuggestInSession(
  snapshot: Pick<ApplicationGatewaySnapshot, "hello">,
  session: Pick<GatewaySessionRow, "sharingRole" | "visibility" | "invitedAccess"> | undefined,
  options: { multiIdentity: boolean; archived: boolean },
) {
  const invitation = invitedSessionAccess(session);
  return (
    !options.archived &&
    (invitation !== undefined
      ? invitation === "suggest"
      : options.multiIdentity &&
        hasOperatorWriteAccess(snapshot.hello?.auth ?? null) &&
        session?.visibility === "suggest" &&
        session.sharingRole === "viewer") &&
    isGatewayMethodAdvertised(snapshot, "session.suggestions.add") === true &&
    isGatewayMethodAdvertised(snapshot, "session.suggestions.list") === true
  );
}
