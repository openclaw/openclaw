import { err, ok, type Result } from "@openclaw/normalization-core/result";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  GATEWAY_CLIENT_CAPS,
  hasGatewayClientCap,
} from "../../packages/gateway-protocol/src/client-info.js";
import {
  ErrorCodes,
  MAX_HUMAN_MENTIONS,
  MAX_MENTIONABLE_USERS,
  errorShape,
  type ErrorShape,
  type SessionMemberPermissionLevel,
  type MentionableUser,
  type UsersMentionableParams,
  type UsersMentionableResult,
} from "../../packages/gateway-protocol/src/index.js";
import type { SessionEntry } from "../config/sessions.js";
import { canReadSessionAccess } from "../config/sessions/session-access.js";
import { updateSessionProfileInvolvementAsync } from "../config/sessions/session-accessor.js";
import { readSessionEntriesFromStoreInWorker } from "../config/sessions/session-entry-read-runtime.js";
import type { SessionParticipantRecord } from "../config/sessions/session-membership-facts.types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { pruneMapToMaxSize } from "../infra/map-size.js";
import { isIncognitoSessionKey } from "../routing/session-key.js";
import { operatorScopeSatisfied } from "../shared/operator-scope-compat.js";
import { foldSearchCase } from "../shared/search-case.js";
import { readUserProfileVersion } from "../state/user-profile-events.js";
import { readUserProfileDirectory } from "../state/user-profile-reads.js";
import {
  resolveCurrentUserProfileDisplay,
  type CurrentUserProfileDisplay,
} from "./current-user-profile-display.js";
import { prepareHumanMentionInvitation } from "./human-mention-invitation.js";
import { readNotificationPage } from "./mention-inbox-input.js";
import type { MentionInbox } from "./mention-inbox.contracts.js";
import type { MentionCommittedInput } from "./mention-inbox.types.js";
import {
  authorizeGatewaySessionCreation,
  resolveOperatorRolePolicy,
  resolveOperatorRolePolicyForProfile,
} from "./operator-role-policy.js";
import { ADMIN_SCOPE, READ_SCOPE, SESSION_READ_SCOPE } from "./operator-scopes.js";
import { authenticatedProfileUnavailableError } from "./server-methods/gateway-client-identity.js";
import type { GatewayClient } from "./server-methods/types.js";
import { resolveOperatorSessionCreation } from "./session-creation-provenance.js";
import { isSessionCreatorProfile } from "./session-creator.js";
import { resolveSessionMemberAccess } from "./session-member-access.js";
import { readSessionMemberFacts } from "./session-member-profile.js";
import { resolveRequestedSessionAgentId } from "./session-request-agent.js";
import type { SessionSharingTarget } from "./session-sharing-policy.js";
import {
  isSameSessionSharingTarget,
  prepareSessionSharingRead,
} from "./session-sharing-target-read.js";
import {
  isSessionVisibilityAllowed,
  prepareSessionSharing,
  resolveSessionVisibility,
} from "./session-sharing.js";

const MAX_DIRECTORY_PROFILES = 10_000;

type MentionProfile = Extract<CurrentUserProfileDisplay, { kind: "resolved" }>;
export type MentionSharingTarget = SessionSharingTarget & {
  membership?: ReadonlySet<string>;
  memberAccess?: Readonly<Record<string, SessionMemberPermissionLevel>>;
};
type MentionTarget = {
  agentId: string;
  sessionKey?: string;
  entry: Pick<SessionEntry, "createdActor" | "visibility" | "incognito" | "access">;
  membership?: ReadonlySet<string>;
  memberAccess?: Readonly<Record<string, SessionMemberPermissionLevel>>;
};
type MentionReader = {
  profile: MentionProfile;
  rolePolicy: ReturnType<typeof resolveOperatorRolePolicy>;
  canRead: (target: MentionTarget) => boolean;
  canInvite: (target: MentionTarget) => boolean;
};
type MentionRanking = {
  participants: readonly SessionParticipantRecord[];
  members: ReadonlySet<string>;
};
type PreparedMentionContext = {
  readTarget: () => MentionSharingTarget | null;
  readRanking?: () => MentionRanking | undefined;
  release: () => void;
};

/** UI labels are text, never identity or an email-address fallback. */
export function humanMentionDisplayLabel(label: string | undefined, profileId: string): string {
  const text = label
    ?.replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return truncateUtf16Safe(text || `Person ${profileId.slice(0, 8)}`, 256);
}

export function createHumanMentionPolicy(params: {
  getRuntimeConfig: () => OpenClawConfig;
  getClients: () => Iterable<GatewayClient>;
  readSessionTarget: (sessionKey: string, agentId?: string) => MentionSharingTarget | null;
}) {
  let active = true;
  let profileVersion = -1;
  const displays = new Map<string, CurrentUserProfileDisplay>();
  let directory: { profiles: { id: string; logins: string[] }[]; truncated: boolean } | undefined;
  let eligibleDirectory:
    | { key: string; users: (MentionableUser & { logins: string[] })[]; truncated: boolean }
    | undefined;

  function synchronizeProfileVersion(): void {
    const version = readUserProfileVersion();
    if (profileVersion !== version) {
      profileVersion = version;
      displays.clear();
      directory = undefined;
      eligibleDirectory = undefined;
    }
  }

  function needsDirectoryPreparation(): boolean {
    synchronizeProfileVersion();
    return active && !directory;
  }

  async function prepareDirectory(): Promise<void> {
    if (!needsDirectoryPreparation()) {
      return;
    }
    const version = profileVersion;
    const prepared = await readUserProfileDirectory(MAX_DIRECTORY_PROFILES);
    if (active && version === readUserProfileVersion()) {
      directory = prepared;
    }
  }

  function readProfile(profileId: string): MentionProfile | undefined {
    synchronizeProfileVersion();
    let profile = displays.get(profileId);
    if (!profile) {
      profile = resolveCurrentUserProfileDisplay(profileId);
      // Catalog hydration does not advance the profile revision; retry unresolved reads.
      if (profile.kind === "resolved") {
        pruneMapToMaxSize(displays, MAX_DIRECTORY_PROFILES - 1);
        displays.set(profileId, profile);
      }
    }
    return profile.kind === "resolved" ? profile : undefined;
  }

  function identify(
    client: GatewayClient | null,
    cfg: OpenClawConfig,
  ): Result<MentionReader, ErrorShape> {
    if (
      !client?.connect ||
      client.invalidated === true ||
      client.internal?.syntheticClient ||
      (client.connect.role ?? "operator") !== "operator" ||
      !operatorScopeSatisfied(SESSION_READ_SCOPE, client.connect.scopes ?? [])
    ) {
      return err(errorShape(ErrorCodes.FORBIDDEN, "Human mentions require a signed-in operator."));
    }
    const verifiedProfile = client.authenticatedUserProfile;
    if (!verifiedProfile?.profileId) {
      return err(
        client.authenticatedGitHubIdentitySync
          ? authenticatedProfileUnavailableError()
          : errorShape(
              ErrorCodes.FORBIDDEN,
              "Human mentions require a verified user profile. Sign in to use mentions.",
            ),
      );
    }
    const profile = readProfile(verifiedProfile.profileId);
    if (!profile) {
      return err(authenticatedProfileUnavailableError());
    }
    const readerClient: GatewayClient = {
      connect: { ...client.connect },
      internal: {
        ...client.internal,
        operatorRoleActor: { kind: "operator", profileId: profile.profileId },
      },
    };
    const policy = resolveOperatorRolePolicy(readerClient, cfg);
    if (policy && !operatorScopeSatisfied(SESSION_READ_SCOPE, policy.scopes)) {
      return err(errorShape(ErrorCodes.FORBIDDEN, "Your operator role cannot read mentions."));
    }
    const admin =
      client.connect.scopes?.includes(ADMIN_SCOPE) &&
      (!policy || policy.scopes.includes(ADMIN_SCOPE));
    // Keep connection authority even when its linked profile has broader local access.
    readerClient.connect.scopes = admin ? [ADMIN_SCOPE] : [SESSION_READ_SCOPE];
    // The reader lives for one synchronous projection, never across an await.
    const { entryFilter } = prepareSessionSharing({ cfg, client: readerClient });
    return ok({
      profile,
      rolePolicy: policy,
      canRead: (target) =>
        entryFilter?.(
          target.sessionKey,
          target.entry,
          readSessionMemberFacts(profile.profileId, target).present,
        ) ?? true,
      canInvite: (target) =>
        admin || isSessionCreatorProfile(target.entry.createdActor, profile.profileId),
    });
  }

  function recipientProfile(
    profileId: string,
    target: MentionTarget,
    cfg: OpenClawConfig,
    canInvite = false,
  ): MentionProfile | undefined {
    const profile = readProfile(profileId);
    // Administrator read access does not make incognito sessions eligible for mentions.
    if (!profile || target.entry.incognito === true || isIncognitoSessionKey(target.sessionKey)) {
      return undefined;
    }
    const policy = resolveOperatorRolePolicyForProfile(profile.profileId, cfg);
    const scopes = policy?.scopes ?? [READ_SCOPE];
    if (!operatorScopeSatisfied(SESSION_READ_SCOPE, scopes)) {
      return undefined;
    }
    if (scopes.includes(ADMIN_SCOPE)) {
      return profile;
    }
    if (
      !canReadSessionAccess(cfg, target.sessionKey, target.entry, (actor) =>
        isSessionCreatorProfile(actor, profile.profileId),
      )
    ) {
      return undefined;
    }
    const access = resolveSessionMemberAccess({
      policy,
      scopes,
      creator: isSessionCreatorProfile(target.entry.createdActor, profile.profileId),
      admin: false,
      member: readSessionMemberFacts(profile.profileId, target),
      visibility: resolveSessionVisibility(target.entry),
      incognito: target.entry.incognito,
    });
    return access.canRead ||
      (canInvite &&
        policy?.sessions.others === "invited" &&
        resolveSessionVisibility(target.entry) !== "draft")
      ? profile
      : undefined;
  }

  function resolveContext(
    client: GatewayClient | null,
    input: UsersMentionableParams,
    cfg: OpenClawConfig,
    prepared?: { readTarget: () => MentionSharingTarget | null },
  ): Result<{ target: MentionTarget; profile: MentionProfile; canInvite: boolean }, ErrorShape> {
    const identified = identify(client, cfg);
    if (!identified.ok) {
      return identified;
    }
    const requester = identified.value;
    if ("sessionKey" in input) {
      const agent = resolveRequestedSessionAgentId(cfg, input.sessionKey, input.agentId);
      if (!agent.ok) {
        return err(agent.error);
      }
      const resolved = prepared
        ? prepared.readTarget()
        : params.readSessionTarget(input.sessionKey, agent.agentId);
      const target = resolved && {
        agentId: resolved.agentId,
        sessionKey: resolved.canonicalKey,
        membership: resolved.membership,
        memberAccess: resolved.memberAccess,
        entry: {
          createdActor: resolved.entry.createdActor,
          visibility: resolved.entry.visibility,
          incognito: resolved.entry.incognito,
          access: resolved.entry.access,
        },
      };
      if (!target || !requester.canRead(target)) {
        return err(errorShape(ErrorCodes.INVALID_REQUEST, "Session was not found."));
      }
      return ok({ target, profile: requester.profile, canInvite: requester.canInvite(target) });
    }
    const agent = resolveRequestedSessionAgentId(cfg, undefined, input.agentId);
    if (!agent.ok) {
      return err(agent.error);
    }
    const creationError = authorizeGatewaySessionCreation(
      {
        cfg,
        profileId: requester.profile.profileId,
        agentId: agent.agentId,
      },
      requester.rolePolicy ? { policy: requester.rolePolicy } : undefined,
    );
    if (creationError) {
      return err(creationError);
    }
    const visibility = resolveSessionVisibility({ visibility: input.visibility });
    if (!isSessionVisibilityAllowed(cfg, visibility)) {
      return err(errorShape(ErrorCodes.INVALID_REQUEST, "This session visibility is disabled."));
    }
    return ok({
      profile: requester.profile,
      canInvite: true,
      target: {
        agentId: agent.agentId,
        entry: {
          visibility,
          createdActor: resolveOperatorSessionCreation({
            authenticatedUserProfile: requester.profile,
          }).actor,
        },
      },
    });
  }

  function involvedProfiles(
    input: MentionCommittedInput,
    target: MentionSharingTarget | null,
    cfg: OpenClawConfig,
  ): string[] {
    if (
      target?.entry.sessionId === input.sessionId &&
      target.entry.incognito !== true &&
      !isIncognitoSessionKey(target.canonicalKey)
    ) {
      const sender = readProfile(input.senderProfileId);
      return input.recipientProfileIds.flatMap((id) => {
        const recipient = recipientProfile(
          id,
          {
            agentId: target.agentId,
            sessionKey: target.canonicalKey,
            entry: target.entry,
            membership: target.membership,
            memberAccess: target.memberAccess,
          },
          cfg,
        );
        return sender && recipient && sender.profileId !== recipient.profileId
          ? [recipient.profileId]
          : [];
      });
    }
    return [];
  }

  return {
    prepareInvitation(
      this: void,
      ...args: Parameters<MentionInbox["prepareInvitation"]>
    ): ReturnType<MentionInbox["prepareInvitation"]> {
      return prepareHumanMentionInvitation(
        {
          getRuntimeConfig: params.getRuntimeConfig,
          readRecipientPolicy: resolveOperatorRolePolicyForProfile,
          isActive: () => active,
          readProfile,
          identify,
          recipientProfile,
        },
        ...args,
      );
    },
    async prepareContext(
      input: UsersMentionableParams,
      includeRanking = false,
    ): Promise<PreparedMentionContext> {
      if (!("sessionKey" in input)) {
        return { readTarget: () => null, release() {} };
      }
      const cfg = params.getRuntimeConfig();
      const agent = resolveRequestedSessionAgentId(cfg, input.sessionKey, input.agentId);
      if (!agent.ok) {
        return { readTarget: () => null, release() {} };
      }
      const prepared = await prepareSessionSharingRead({
        cfg,
        sessionKey: input.sessionKey,
        agentId: agent.agentId,
      });
      try {
        const target = prepared.readCurrent(params.getRuntimeConfig()).target;
        const records =
          includeRanking && target && !isIncognitoSessionKey(target.canonicalKey)
            ? await readSessionEntriesFromStoreInWorker({
                agentId: target.agentId,
                storePath: target.storePath,
                sessionKeys: [target.storeKey],
                snapshotFields: [],
                includeParticipantRecords: true,
              })
            : undefined;
        return {
          readTarget: () => {
            const current = prepared.readCurrent(params.getRuntimeConfig());
            return (
              current.target && {
                ...current.target,
                membership: current.membership,
                memberAccess: current.memberAccess,
              }
            );
          },
          readRanking: () => {
            const current = prepared.readCurrent(params.getRuntimeConfig());
            if (!target || !isSameSessionSharingTarget(current.target, target)) {
              return undefined;
            }
            return {
              participants: records?.participantRecords?.[target.storeKey] ?? [],
              members: current.membership,
            };
          },
          release: prepared.release,
        };
      } catch (error) {
        prepared.release();
        throw error;
      }
    },
    async recordCommittedInvolvementAsync(
      input: MentionCommittedInput,
      facts: Awaited<ReturnType<typeof prepareSessionSharingRead>>,
      client?: GatewayClient | null,
    ): Promise<void> {
      const initialCfg = params.getRuntimeConfig();
      const agent = resolveRequestedSessionAgentId(initialCfg, input.sessionKey, input.agentId);
      if (!agent.ok || isIncognitoSessionKey(input.sessionKey)) {
        return;
      }
      const current = facts.readCurrent(initialCfg);
      const target = current.target && {
        ...current.target,
        membership: current.membership,
        memberAccess: current.memberAccess,
      };
      const profileIds = involvedProfiles(input, target, initialCfg);
      const requester = client && identify(client, initialCfg);
      if (
        client &&
        (!target ||
          !requester?.ok ||
          requester.value.profile.profileId !== readProfile(input.senderProfileId)?.profileId ||
          !requester.value.canRead({
            agentId: target.agentId,
            sessionKey: target.canonicalKey,
            entry: target.entry,
            membership: current.membership,
          }) ||
          input.recipientProfileIds.some((id) => {
            const profile = readProfile(id);
            return !profile || !profileIds.includes(profile.profileId);
          }))
      ) {
        throw new Error(
          "Committed mention recipients or sender are unavailable. Retry the request.",
        );
      }
      if (!target || !profileIds.length) {
        return;
      }
      const accepted = await updateSessionProfileInvolvementAsync(
        { agentId: target.agentId, sessionKey: target.storeKey, storePath: target.storePath },
        {
          expectedSessionId: input.sessionId,
          expectedEntry: target.entry,
          profileIds,
          change: { kind: "mention", source: input.committedSource },
          assertCurrent() {
            if (!active) {
              throw new Error("Mention policy closed. Retry the request.");
            }
          },
        },
      );
      if (!accepted) {
        throw new Error("Committed mention involvement was refused for a changed session");
      }
    },
    identify,
    senderConnectionIds(client: GatewayClient, senderProfileId: string): Set<string> {
      const sender = readProfile(senderProfileId);
      const requesterId = client.authenticatedUserProfile?.profileId;
      if (!sender || !requesterId || readProfile(requesterId)?.profileId !== sender.profileId) {
        return new Set();
      }
      // Recovery retains the authenticated sender, not the original socket.
      // Delivery uses current connections without borrowing invitation authority.
      const cfg = params.getRuntimeConfig();
      return new Set(
        [...params.getClients()].flatMap((connected) => {
          if (!connected.connId || connected.connectionSignal?.aborted) {
            return [];
          }
          const recipient = identify(connected, cfg);
          return recipient.ok && recipient.value.profile.profileId === sender.profileId
            ? [connected.connId]
            : [];
        }),
      );
    },
    prepareDirectory,
    needsDirectoryPreparation,
    readProfile,
    recipientProfile,
    invalidateDirectory(): void {
      eligibleDirectory = undefined;
    },
    dispose(): void {
      active = false;
      displays.clear();
      directory = undefined;
      eligibleDirectory = undefined;
    },
    mentionable(
      client: GatewayClient | null,
      input: UsersMentionableParams,
      prepared?: Pick<PreparedMentionContext, "readTarget" | "readRanking">,
      displayProfileIds?: readonly string[],
    ): Result<UsersMentionableResult, ErrorShape> {
      const cfg = params.getRuntimeConfig();
      const context = resolveContext(client, input, cfg, prepared);
      if (!context.ok) {
        return context;
      }
      const { target, profile, canInvite } = context.value;
      if (!directory) {
        throw new Error("The mention directory has not been prepared.");
      }
      // Keystrokes reuse one bounded eligible roster; identity/session/role changes replace it.
      const key = JSON.stringify([
        profileVersion,
        target,
        canInvite,
        target.membership && [...target.membership].toSorted(),
        cfg.gateway?.roles,
        cfg.session?.sharing?.accessPolicy,
      ]);
      if (eligibleDirectory?.key !== key) {
        const users = directory.profiles.flatMap(({ id, logins }) => {
          const candidate = recipientProfile(id, target, cfg, canInvite);
          const policy = candidate && resolveOperatorRolePolicyForProfile(candidate.profileId, cfg);
          const ceiling = policy?.sessions.maxInvitedAccess;
          const levels = ["read", "suggest", "send"] as const;
          return candidate
            ? [
                {
                  profileId: candidate.profileId,
                  displayName: humanMentionDisplayLabel(
                    candidate.label ?? logins[0],
                    candidate.profileId,
                  ),
                  avatarUrl: candidate.avatarUrl,
                  logins,
                  online: false,
                  invitePending: candidate.invitePending,
                  ...(canInvite && ceiling
                    ? { inviteAccessOptions: levels.slice(0, levels.indexOf(ceiling) + 1) }
                    : {}),
                },
              ]
            : [];
        });
        eligibleDirectory = { key, users, truncated: directory.truncated };
      }
      const query = foldSearchCase(input.query?.trim().toLocaleLowerCase() ?? "");
      const users = eligibleDirectory.users.filter(
        (candidate) =>
          (displayProfileIds
            ? displayProfileIds.includes(candidate.profileId)
            : candidate.profileId !== profile.profileId) &&
          (!query ||
            foldSearchCase(candidate.displayName.toLocaleLowerCase()).includes(query) ||
            candidate.logins.some((login) =>
              foldSearchCase(login.toLocaleLowerCase()).includes(query),
            )),
      );
      const names = new Map<string, number>();
      for (const candidate of users) {
        names.set(candidate.displayName, (names.get(candidate.displayName) ?? 0) + 1);
      }
      const online = new Set<string>();
      for (const connected of params.getClients()) {
        const id = connected.authenticatedUserProfile?.profileId;
        if (id && !connected.internal?.syntheticClient) {
          const current = readProfile(id);
          if (current) {
            online.add(current.profileId);
          }
        }
      }
      const showsInvitePending = hasGatewayClientCap(
        client?.connect?.caps,
        GATEWAY_CLIENT_CAPS.INVITE_PENDING_PROFILES,
      );
      const projected = users.map((candidate) => {
        const user: {
          profileId: string;
          displayName: string;
          avatarUrl: typeof candidate.avatarUrl;
          online: boolean;
          invitePending?: true;
          inviteAccessOptions: typeof candidate.inviteAccessOptions;
        } = {
          profileId: candidate.profileId,
          displayName:
            (names.get(candidate.displayName) ?? 0) > 1
              ? `${truncateUtf16Safe(candidate.displayName, 244)} (${candidate.profileId.slice(0, 8)})`
              : candidate.displayName,
          avatarUrl: candidate.avatarUrl,
          online: online.has(candidate.profileId),
          inviteAccessOptions: canInvite ? candidate.inviteAccessOptions : undefined,
        };
        // Older clients validate a closed shape; only clients that advertise the cap get the field.
        if (showsInvitePending && candidate.invitePending) {
          user.invitePending = true;
        }
        return user;
      });
      const ranking = prepared?.readRanking?.();
      const speakers = new Map<string, number>();
      for (const record of ranking?.participants ?? []) {
        if (
          record.identity.type === "profile" &&
          record.contributionCount > 0 &&
          record.lastPromptedAt !== null
        ) {
          // Profile merges retain historical contribution IDs; combine their latest sent times.
          const profileId = readProfile(record.identity.id)?.profileId;
          if (profileId) {
            speakers.set(
              profileId,
              Math.max(speakers.get(profileId) ?? record.lastPromptedAt, record.lastPromptedAt),
            );
          }
        }
      }
      // Rank before truncation: a current-chat speaker must not be lost to global names.
      // Silent members follow speakers; presence and names remain the stable fallback.
      projected.sort(
        (left, right) =>
          Number(speakers.has(right.profileId)) - Number(speakers.has(left.profileId)) ||
          (speakers.get(right.profileId) ?? 0) - (speakers.get(left.profileId) ?? 0) ||
          Number(ranking?.members.has(right.profileId) ?? false) -
            Number(ranking?.members.has(left.profileId) ?? false) ||
          Number(right.online) - Number(left.online) ||
          left.displayName.localeCompare(right.displayName) ||
          left.profileId.localeCompare(right.profileId),
      );
      return ok({
        users: projected.slice(0, MAX_MENTIONABLE_USERS),
        truncated: eligibleDirectory.truncated || projected.length > MAX_MENTIONABLE_USERS,
      });
    },
    validateRecipients(
      client: GatewayClient | null,
      input: UsersMentionableParams,
      profileIds: readonly string[],
      prepared?: { readTarget: () => MentionSharingTarget | null },
    ): Result<readonly string[], ErrorShape> {
      if (profileIds.length === 0) {
        return ok([]);
      }
      const cfg = params.getRuntimeConfig();
      const context = resolveContext(client, input, cfg, prepared);
      if (!context.ok) {
        return context;
      }
      const { target, profile, canInvite } = context.value;
      const page = readNotificationPage(input);
      const recipients = new Set<string>();
      for (const id of profileIds) {
        const candidate = recipientProfile(id, target, cfg, canInvite && !page);
        if (
          !candidate ||
          candidate.profileId === profile.profileId ||
          profileIds.length > MAX_HUMAN_MENTIONS
        ) {
          return err(
            errorShape(
              ErrorCodes.INVALID_REQUEST,
              page
                ? "Select someone who can already read this conversation."
                : "One or more mentioned people are unavailable. Select the recipients again.",
            ),
          );
        }
        recipients.add(candidate.profileId);
      }
      return ok([...recipients]);
    },
  };
}
