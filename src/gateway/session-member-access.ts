import { err, ok, type Result } from "@openclaw/normalization-core/result";
import type {
  SessionMemberPermissionLevel,
  SessionSharingRole,
  SessionVisibility,
} from "../../packages/gateway-protocol/src/schema/sessions-sharing.js";
import type { GatewayOperatorRoleDefinition } from "../config/types.gateway.js";
import { operatorScopeSatisfied } from "../shared/operator-scope-compat.js";

export type SessionMemberAccess = "owner" | "admin" | SessionMemberPermissionLevel | "none";
export type SessionMemberAccessFacts = {
  policy?: Pick<GatewayOperatorRoleDefinition, "sessions"> & { scopes?: readonly string[] };
  scopes: readonly string[];
  creator: boolean;
  admin: boolean;
  member: { present: boolean; access?: SessionMemberPermissionLevel };
  visibility: SessionVisibility;
  incognito?: boolean;
};

/** Sharing facts only: method scopes, agent admission, and lifecycle remain separate checks. */
export function resolveSessionMemberAccess(facts: SessionMemberAccessFacts): {
  access: SessionMemberAccess;
  role: SessionSharingRole;
  canRead: boolean;
  canMutate: boolean;
  canSuggest: boolean;
  level: SessionMemberPermissionLevel;
  invitedAccessCeiling: SessionMemberPermissionLevel | undefined;
  canReact: boolean;
  canType: boolean;
} {
  const cap = facts.policy?.sessions.others;
  const ceiling = facts.policy?.sessions.maxInvitedAccess;
  const role: SessionSharingRole = facts.admin
    ? "admin"
    : facts.creator
      ? "owner"
      : cap === "write" && facts.visibility !== "draft" && !facts.incognito
        ? "member"
        : cap !== "none" && facts.member.present
          ? "member"
          : "viewer";
  const privileged = role === "owner" || role === "admin";
  // The ceiling bounds every foreign session of an "invited" role, and only member sessions of a
  // "view" or "suggest" role, which keep their role-wide access elsewhere.
  const invited =
    ceiling !== undefined && !privileged && (cap === "invited" || facts.member.present);
  const canRead =
    facts.admin ||
    (!facts.incognito &&
      (facts.creator ||
        (cap !== "none" &&
          (cap !== "invited" || facts.member.present) &&
          facts.visibility !== "draft")));
  const hidden = !privileged && (cap === "none" || (cap === "invited" && !facts.member.present));
  const capped = cap === "invited" || cap === "view" || cap === "suggest";
  const levels = ["read", "suggest", "send"] as const;
  // A suggest role keeps its role-wide suggestion level in member sessions that allow suggestions.
  const floor = cap === "suggest" && facts.visibility === "suggest" ? 1 : 0;
  const invitedLevel =
    ceiling && facts.member.present
      ? levels[
          Math.max(
            Math.min(levels.indexOf(facts.member.access ?? "read"), levels.indexOf(ceiling)),
            floor,
          )
        ]!
      : undefined;
  const canMutate = invited
    ? canRead && invitedLevel === "send"
    : !hidden &&
      (facts.visibility === "draft"
        ? privileged
        : role !== "viewer" || (facts.visibility === "shared" && !capped));
  const canSuggest = invited
    ? canRead && (invitedLevel === "suggest" || invitedLevel === "send")
    : !(role === "viewer" && cap === "view") && facts.visibility === "suggest";
  // Mirrors the existing permission projection; session-only writes cannot start foreign turns.
  const canStart =
    operatorScopeSatisfied("operator.write", facts.scopes) ||
    (facts.creator && operatorScopeSatisfied("operator.sessions.write", facts.scopes));
  const level =
    canStart && canMutate
      ? "send"
      : operatorScopeSatisfied("operator.write", facts.scopes) && canSuggest
        ? "suggest"
        : "read";
  return {
    invitedAccessCeiling: invited ? ceiling : undefined,
    canReact: invited
      ? canSuggest
      : cap !== "none" &&
        !(cap === "view" && role === "viewer") &&
        (canMutate || (facts.visibility === "suggest" && cap !== "view")),
    canType: invited
      ? canSuggest
      : !(role === "viewer" && cap === "view") &&
        (facts.visibility !== "draft" || privileged) &&
        (role !== "viewer" || facts.visibility === "shared" || facts.visibility === "suggest"),
    access: !canRead ? "none" : privileged ? role : invited ? (invitedLevel ?? "none") : level,
    role,
    canRead,
    canMutate,
    canSuggest,
    level,
  };
}

/** Validate a requested grant against the invitee's role, never the inviter's scopes. */
export function resolveSessionInvitationAccess(
  policy: Pick<GatewayOperatorRoleDefinition, "sessions"> | undefined,
  requested: SessionMemberPermissionLevel | undefined,
): Result<SessionMemberPermissionLevel | undefined, string> {
  const ceiling = policy?.sessions.maxInvitedAccess;
  if (!ceiling) {
    return requested === undefined
      ? ok(undefined)
      : err("access is only supported for roles with sessions.maxInvitedAccess");
  }
  const access = requested ?? "read";
  const levels = ["read", "suggest", "send"];
  return levels.indexOf(access) <= levels.indexOf(ceiling)
    ? ok(access)
    : err(`access ${access} exceeds the invitee role ceiling ${ceiling}`);
}
