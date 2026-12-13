import type {
  SessionMemberEvidence,
  SessionMemberPermission,
  SessionMemberPermissionLevel,
  SessionSharingIdentity,
} from "../../../packages/gateway-protocol/src/schema/sessions-sharing.js";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { SessionWriteStartFacts } from "../../infra/exec-request-context.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import { intersectOperatorScopes } from "../../shared/operator-scope-compat.js";
import { profileCatalogPath } from "../../state/user-profile-identity.read.js";
import {
  listResidentUserProfileDisplayFacts,
  readResidentUserProfileRevision,
  readResidentUserProfileId,
} from "../../state/user-profile-list.js";
import { stopWorkStartedBy } from "../chat-abort-stop-work.js";
import { authorizeOperatorScopesForMethod } from "../method-scopes.js";
import { openclawIdSubjectRolePolicy } from "../openclaw-id/tunnel-principal.js";
import { operatorRoleSubject } from "../operator-role-enforcement.js";
import {
  resolveOperatorRolePolicyForAssignment,
  resolveOperatorRolePolicyForProfile,
} from "../operator-role-policy.js";
import { isSessionCreatorProfile, prepareSessionCreatorProfile } from "../session-creator.js";
import {
  resolveSessionMemberAccess,
  resolveSessionInvitationAccess,
  type SessionMemberAccessFacts,
} from "../session-member-access.js";
import {
  authorizeOwnSessionMutation,
  authorizeSessionAgentRun,
  wasSessionSendAdmitted,
  resolveSessionVisibility,
  type PreparedSessionMutationFacts,
  type SessionSharingTarget,
} from "../session-sharing-policy.js";
import { prepareProjectedSessionSharing } from "../session-sharing-read.js";
import { sharingStopTarget } from "./sessions-sharing-authority.js";
import { sessionSuggestionAddPermissionError } from "./sessions-suggestions-access.js";
import type { GatewayClient, GatewayRequestContext } from "./types.js";

function currentMemberRole(identityId: string, cfg: OpenClawConfig) {
  const profileId = readResidentUserProfileId(identityId);
  return profileId
    ? { profileId, policy: resolveOperatorRolePolicyForProfile(profileId, cfg) }
    : undefined;
}

/** Admission explains why the run could send; the committed policy decides whether it still can. */
export async function stopWorkLosingSessionWrite(
  context: GatewayRequestContext,
  target: SessionSharingTarget,
  identityId: string,
  previousAccess: SessionMemberPermissionLevel | undefined,
  remainingAccess?: SessionMemberPermissionLevel,
) {
  const cfg = context.getCommittedRuntimeConfig?.() ?? context.getRuntimeConfig();
  const current = currentMemberRole(identityId, cfg);
  const currentVisibility = resolveSessionVisibility(target.entry);
  const facts = {
    creator: isSessionCreatorProfile(target.entry.createdActor, identityId),
    incognito: target.entry.incognito === true || isIncognitoSessionKey(target.canonicalKey),
  };
  const remaining = ({
    scopes,
    principalKind,
  }: Pick<SessionWriteStartFacts, "scopes" | "principalKind">) => {
    if (principalKind !== "owner" && current?.profileId !== identityId) {
      return undefined;
    }
    const policy = openclawIdSubjectRolePolicy(
      principalKind ? { kind: principalKind } : undefined,
      () => current?.policy,
    );
    const effectiveScopes = policy ? intersectOperatorScopes(scopes, policy.scopes) : scopes;
    return {
      policy,
      access: resolveSessionMemberAccess({
        ...facts,
        visibility: currentVisibility,
        policy,
        scopes: effectiveScopes,
        admin: effectiveScopes.includes("operator.admin"),
        member: { present: remainingAccess !== undefined, access: remainingAccess },
      }),
    };
  };
  const losesWrite = ({
    scopes,
    sessions,
    principalKind,
    admittedSend,
  }: SessionWriteStartFacts) => {
    const canSend = (
      member: SessionMemberAccessFacts["member"],
      policy: SessionMemberAccessFacts["policy"],
      effectiveScopes: readonly string[],
    ) => {
      const access = resolveSessionMemberAccess({
        ...facts,
        visibility: currentVisibility,
        policy,
        scopes: effectiveScopes,
        admin: effectiveScopes.includes("operator.admin"),
        member,
      });
      return access.canRead && (access.level === "send" || access.access === "send");
    };
    // The original send admission survives replacement of its membership row.
    if (
      !admittedSend &&
      !canSend(
        { present: true, access: previousAccess },
        sessions ? { sessions } : undefined,
        scopes,
      )
    ) {
      return false;
    }
    const next = remaining({ scopes, principalKind });
    return (
      !next?.access.canRead ||
      (next.access.level !== "send" && next.access.access !== "send") ||
      authorizeSessionAgentRun({ cfg, client: null, target }, { policy: next.policy }) !== null
    );
  };
  return stopWorkStartedBy(context, {
    profileId: identityId,
    session: sharingStopTarget(target),
    stopReason: remainingAccess === undefined ? "access-removed" : "access-reduced",
    lostWriteAccess: (initiator) =>
      losesWrite({
        scopes: initiator.scopes,
        sessions: initiator.readCurrentRoleFacts?.().policy?.sessions,
        principalKind: initiator.openclawIdPrincipal?.kind,
        admittedSend: wasSessionSendAdmitted(initiator, target),
      }),
    lostWorkerWriteAccess: losesWrite,
  });
}

/** Role ceilings govern people; non-human members retain unspecified access. */
export function resolveSessionMemberInvitationAccess(
  identityId: string,
  access: SessionMemberPermissionLevel | undefined,
  cfg: OpenClawConfig,
) {
  return resolveSessionInvitationAccess(currentMemberRole(identityId, cfg)?.policy, access);
}

/** Classify explicit invitations once at session admission, not on a later send or retry. */
export function hasInvitedSessionWriter(
  cfg: OpenClawConfig,
  { target, membership, memberAccess }: PreparedSessionMutationFacts,
): boolean {
  if (!target) {
    return false;
  }
  for (const id of membership) {
    const access = memberAccess?.[id];
    if (access && access !== "send") {
      continue;
    }
    const person = currentMemberRole(id, cfg);
    if (!person || isSessionCreatorProfile(target.entry.createdActor, person.profileId)) {
      continue;
    }
    const { policy } = person;
    if (
      resolveSessionMemberAccess({
        policy,
        scopes: policy?.scopes ?? ["operator.write"],
        creator: false,
        admin: false,
        member: { present: true, access },
        visibility: resolveSessionVisibility(target.entry),
        incognito: target.entry.incognito || isIncognitoSessionKey(target.canonicalKey),
      }).access === "send"
    ) {
      return true;
    }
  }
  return false;
}

/** Synchronous profile-policy projection, not a login or transport admission. */
export function projectSessionMemberPermissions(params: {
  cfg: OpenClawConfig;
  client: GatewayClient | null;
  target: SessionSharingTarget;
  members: readonly SessionMemberEvidence[];
  identities: readonly SessionSharingIdentity[];
  profiles: ReturnType<typeof listResidentUserProfileDisplayFacts>;
}): SessionMemberPermission[] {
  const visibility = resolveSessionVisibility(params.target.entry);
  if (!params.client) {
    return [];
  }
  const pathname = profileCatalogPath({});
  const identities = new Map(params.identities.map((identity) => [identity.id, identity]));
  const profiles = new Map<
    string,
    {
      profileId: string;
      role: string | null;
      githubLogin: string | null;
      openclawIdAccountIds?: readonly string[];
      aliases: Set<string>;
    }
  >();
  // Resolve aliases once for the roster; per-profile identity reads would each scan the catalog.
  for (const display of params.profiles) {
    const current = readResidentUserProfileRevision(display.id, pathname);
    if (!current || current.id === GATEWAY_OWNER_PROFILE_ID) {
      continue;
    }
    let profile = profiles.get(current.id);
    if (!profile) {
      profile = {
        profileId: current.id,
        role: current.role ?? null,
        githubLogin: current.githubLogin ?? null,
        openclawIdAccountIds: current.openclawIdAccountIds,
        aliases: new Set<string>(),
      };
      profiles.set(current.id, profile);
    }
    profile.aliases.add(display.id);
  }
  const members = new Map<string, SessionMemberEvidence>();
  for (const member of params.members) {
    const { identityId } = member;
    if (!members.has(identityId)) {
      members.set(identityId, member);
    }
  }
  const permissions: SessionMemberPermission[] = [];
  for (const profile of profiles.values()) {
    const identity = identities.get(profile.profileId);
    const isCreator = prepareSessionCreatorProfile(profile.profileId, profile.aliases);
    if (
      identity?.type !== "human" ||
      identity.identity?.type !== "profile" ||
      isCreator(params.target.entry.createdActor)
    ) {
      continue;
    }
    const policy = resolveOperatorRolePolicyForAssignment(
      profile.profileId,
      profile.role,
      params.cfg,
      profile.githubLogin ?? null,
      operatorRoleSubject(profile),
    );
    const ceiling = policy?.sessions.maxInvitedAccess;
    if (ceiling) {
      const levels = ["read", "suggest", "send"] as const;
      const member = members.get(profile.profileId);
      const access = resolveSessionMemberAccess({
        policy,
        scopes: policy?.scopes ?? [],
        creator: false,
        admin: false,
        member: { present: Boolean(member), access: member?.access },
        // Draft visibility suspends access; its sharing editor still shows the saved bounded grant.
        visibility: visibility === "draft" ? "read-only" : visibility,
      });
      permissions.push({
        identityId: profile.profileId,
        invitation: member ? "member" : "available",
        level: access.access === "suggest" || access.access === "send" ? access.access : "read",
        options: levels.slice(0, levels.indexOf(ceiling) + 1),
      });
      continue;
    }
    if (visibility === "shared" || visibility === "draft") {
      continue;
    }
    // With no named policy, the profile has no configured scope ceiling. A device can still be narrower.
    const scopes = policy?.scopes ?? ["operator.read", "operator.write"];
    const client: GatewayClient = {
      connect: { ...params.client.connect, scopes },
      internal: { operatorRoleActor: { kind: "operator", profileId: profile.profileId } },
      preparedSessionProfile: profile,
    };
    const profilesForRead = { readCurrent: () => ({ profile, roleProfile: profile }) };
    const sharing = (member: boolean) =>
      prepareProjectedSessionSharing({
        cfg: params.cfg,
        client,
        profiles: profilesForRead,
        isMember: () => member,
      });
    const baseline = sharing(false);
    if (
      !authorizeOperatorScopesForMethod("chat.history", scopes).allowed ||
      baseline.entryFilter?.(params.target.canonicalKey, params.target.entry) === false
    ) {
      continue;
    }
    const sendScope = authorizeOperatorScopesForMethod("chat.send", scopes);
    const canStart =
      sendScope.allowed &&
      !authorizeOwnSessionMutation({
        client,
        target: params.target,
        expectedProfileId: sendScope.sessionScope ? profile.profileId : undefined,
        isCreator,
      }) &&
      !authorizeSessionAgentRun({ cfg: params.cfg, client, target: params.target }, { policy });
    const canSuggest = authorizeOperatorScopesForMethod("session.suggestions.add", scopes).allowed;
    const level = (member: boolean): SessionMemberPermissionLevel => {
      const access = member ? sharing(true) : baseline;
      if (canStart && !access.authorizeTarget(params.target, undefined, true)) {
        return "send";
      }
      if (
        canSuggest &&
        !sessionSuggestionAddPermissionError(
          access.roleForTarget(params.target),
          policy?.sessions.others,
          visibility,
        )
      ) {
        return "suggest";
      }
      return "read";
    };
    const withoutGrant = level(false);
    const withGrant = level(true);
    const options: SessionMemberPermissionLevel[] =
      withoutGrant !== "send" && withGrant === "send"
        ? [withoutGrant, "send"]
        : [members.has(profile.profileId) ? withGrant : withoutGrant];
    permissions.push({
      identityId: profile.profileId,
      level: members.has(profile.profileId) ? withGrant : withoutGrant,
      options,
    });
  }
  return permissions;
}
