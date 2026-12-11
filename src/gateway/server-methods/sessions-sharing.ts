import {
  ErrorCodes,
  validateSessionMemberAddParams,
  validateSessionMemberSetAccessParams,
  type SessionMemberAddParams,
  validateSessionMemberRemoveParams,
  validateSessionMemberToolGrantRevokeParams,
  validateSessionMembersListParams,
  validateSessionVisibilitySetParams,
  validateSessionPublicShareSetParams,
  type SessionPublicShare,
  type SessionMember,
  type SessionMemberEvidence,
  type SessionMemberPermissionLevel,
  type SessionMemberToolGrant,
} from "../../../packages/gateway-protocol/src/index.js";
import { addSessionMember, removeSessionMember } from "../../config/sessions.js";
import { patchSessionEntryCore } from "../../config/sessions/session-accessor.js";
import {
  resolveSessionCreatorActor,
  sessionCreatorProfileId,
} from "../../config/sessions/session-entry-provenance.js";
import type { SessionMember as StoredSessionMember } from "../../config/sessions/session-membership-facts.types.js";
import { resolveSessionParticipantToolGrants } from "../../config/sessions/session-participant-tool-grants.js";
import { resolveSessionPublicShare } from "../../config/sessions/session-public-share.js";
import {
  setSessionMemberAccess,
  readSessionMembersInWorker,
} from "../../config/sessions/session-sharing-store.js";
import {
  composeSessionSourceAssertion,
  sessionEntryCommitGuardOptions,
} from "../../config/sessions/session-source-authority.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import { listResidentUserProfileDisplayFacts } from "../../state/user-profile-list.js";
import {
  encodePublicSessionShareLocator,
  loadPublicSessionShareTokenCodec,
  type PublicSessionShareTokenCodec,
} from "../control-ui-public-session-token.js";
import { getGatewayLocalUserIngress } from "../local-user-ingress.js";
import { authorizeOperatorScopesForMethod } from "../method-scopes.js";
import { projectSessionActor } from "../session-identity-projection.js";
import {
  higherSessionMemberAccess,
  projectSessionMemberProfiles,
  sessionMemberProfileId,
} from "../session-member-profile.js";
import {
  clearParticipantSessionToolGrants,
  revokeParticipantSessionToolGrant,
} from "../session-participant-tool-grants.js";
import { prepareSessionPublicShareGrant } from "../session-publication-grant.js";
import { requireSessionRowProjection } from "../session-row-projection-access.js";
import {
  allowedSessionVisibilities,
  isSessionVisibilityAllowed,
  resolveSessionVisibility,
} from "../session-sharing.js";
import { gatewayClientSessionCreator } from "./gateway-client-identity.js";
import { respondError } from "./response.js";
import { emitSessionsChanged } from "./session-change-event.js";
import { measureSessionCollaborationPhase } from "./sessions-collaboration-diagnostics.js";
import {
  prepareManagedSessionAccess,
  runExclusiveSharingMutation,
  sharingExpectedEntry,
} from "./sessions-sharing-authority.js";
import { knownSessionIdentities, type SharingActorFacts } from "./sessions-sharing-identities.js";
import {
  projectSessionMemberPermissions,
  resolveSessionMemberInvitationAccess,
  stopWorkLosingSessionWrite,
} from "./sessions-sharing-permissions.js";
import {
  publishSharingChange,
  publishSessionMemberAccessReduced,
} from "./sessions-sharing-publication.js";
import type {
  GatewayClient,
  GatewayRequestHandlerOptions,
  GatewayRequestHandlers,
} from "./types.js";
import { defineValidatedGatewayHandler, type Validator } from "./validation.js";

const ROLE_ADMIN_METHODS = ["config.patch", "users.setRole"] as const;
const UNKNOWN_SHARING_ACTOR_STORAGE_REF = "actor-evidence:unknown";
const UNATTRIBUTED_SHARING_ACTOR_STORAGE_REF = "actor-evidence:unattributed";
const LEGACY_SYNTHETIC_SHARING_ACTOR_STORAGE_REFS = new Set(["local-operator", "operator.admin"]);

function actorIdentity(client: GatewayClient | null): SharingActorFacts {
  const principal = gatewayClientSessionCreator(client);
  if (principal) {
    return { state: "present", actor: principal };
  }
  return getGatewayLocalUserIngress(client)?.facts.invoker?.state === "unknown"
    ? { state: "unknown" }
    : { state: "absent" };
}

function sharingActorStorageRef(facts: SharingActorFacts): string {
  return facts.state === "present"
    ? facts.actor.id
    : facts.state === "unknown"
      ? UNKNOWN_SHARING_ACTOR_STORAGE_REF
      : UNATTRIBUTED_SHARING_ACTOR_STORAGE_REF;
}

function projectSessionMemberEvidence(member: StoredSessionMember): SessionMemberEvidence {
  // Sentinel ids satisfy the existing non-null storage contract only. Project
  // actor evidence here so persistence markers never become protocol identities.
  const common = {
    identityId: member.identityId,
    addedAt: member.addedAt,
    ...(member.access !== undefined ? { access: member.access } : {}),
  };
  if (member.addedBy === UNKNOWN_SHARING_ACTOR_STORAGE_REF) {
    return { ...common, addedByState: "unknown" };
  }
  if (
    member.addedBy === UNATTRIBUTED_SHARING_ACTOR_STORAGE_REF ||
    LEGACY_SYNTHETIC_SHARING_ACTOR_STORAGE_REFS.has(member.addedBy)
  ) {
    // Beta builds stored fabricated operator ids before actor evidence became
    // tri-state. Discard those unshipped values instead of presenting principals.
    return common;
  }
  return { ...common, addedBy: member.addedBy };
}

function projectLegacySessionMember(member: SessionMemberEvidence): SessionMember | null {
  if (!member.addedBy) {
    return null;
  }
  return {
    identityId: member.identityId,
    addedBy: member.addedBy,
    addedAt: member.addedAt,
    ...(member.access !== undefined ? { access: member.access } : {}),
  };
}

function projectSessionMemberToolGrants(
  entry: Parameters<typeof resolveSessionParticipantToolGrants>[0],
  members: readonly SessionMemberEvidence[],
  viewerScopes: readonly string[],
): SessionMemberToolGrant[] {
  const people = new Set(members.map((member) => member.identityId));
  const actions: SessionMemberToolGrant["actions"] = ROLE_ADMIN_METHODS.every(
    (method) => authorizeOperatorScopesForMethod(method, viewerScopes).allowed,
  )
    ? ["revoke", "makePermanent"]
    : ["revoke"];
  return resolveSessionParticipantToolGrants(entry).flatMap((grant) => {
    const identityId = sessionMemberProfileId(grant.profileId);
    return people.has(identityId)
      ? [
          {
            identityId,
            tool: grant.tool,
            grantedBy: sessionMemberProfileId(grant.grantedBy),
            grantedAt: grant.grantedAt,
            actions,
          },
        ]
      : [];
  });
}

function projectPublicSessionShare(params: {
  agentId: string;
  sessionKey: string;
  grant: NonNullable<ReturnType<typeof resolveSessionPublicShare>>;
  codec: PublicSessionShareTokenCodec;
}): SessionPublicShare {
  return {
    token: params.codec.mint({
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      sessionId: params.grant.sessionId,
      shareId: params.grant.id,
    }),
    createdAt: params.grant.createdAt,
  };
}

function defineManagedSessionHandler<T extends { sessionKey: string; agentId?: string }>(
  method: string,
  validate: Validator<T>,
  handler: (
    options: Omit<GatewayRequestHandlerOptions, "params"> & { params: T },
    access: NonNullable<Awaited<ReturnType<typeof prepareManagedSessionAccess>>>,
  ) => Promise<void>,
  operation: "read" | "mutation" = "mutation",
): GatewayRequestHandlers[string] {
  return defineValidatedGatewayHandler(method, validate, async (options) => {
    using access = await prepareManagedSessionAccess({
      ...options,
      sessionKey: options.params.sessionKey,
      agentId: options.params.agentId,
      operation,
    });
    if (access) {
      await handler(options, access);
    }
  });
}

function createSessionMembersListHandler(
  method: "session.members.list" | "session.members.listEvidence",
): GatewayRequestHandlers[string] {
  const evidenceAware = method === "session.members.listEvidence";
  return defineManagedSessionHandler(
    method,
    validateSessionMembersListParams,
    async ({ respond, client, context }, access) => {
      const managed = access.target;
      const projection = requireSessionRowProjection(context);
      await projection.withSelectionPreparation(async () => {
        do {
          await measureSessionCollaborationPhase(`${method}.projection`, () =>
            Promise.resolve(projection.prepareSelection({ metadataOnly: true })),
          );
        } while (projection.needsSelectionPreparation({ metadataOnly: true }));
        let tokenCodec = resolveSessionPublicShare(managed.entry)
          ? await loadPublicSessionShareTokenCodec()
          : undefined;
        const readEvidence = async () => {
          const evidence = await measureSessionCollaborationPhase(`${method}.evidence`, () =>
            readSessionMembersInWorker({
              agentId: managed.agentId,
              sessionKey: managed.storeKey,
              storePath: managed.storePath,
            }),
          );
          access.assertCurrent();
          if (!evidence.entry) {
            throw new Error("session changed before sharing read");
          }
          return { entry: evidence.entry, members: evidence.members };
        };
        let evidence = await readEvidence();
        if (resolveSessionPublicShare(evidence.entry) && !tokenCodec) {
          const prepared = loadPublicSessionShareTokenCodec();
          if (prepared instanceof Promise) {
            tokenCodec = await prepared;
            // Foreign publication can reveal a cold codec after discovery. Its wait
            // ends the read phase; authorize only the fresh row from the same target.
            evidence = await readEvidence();
          } else {
            tokenCodec = prepared;
          }
        }
        const { entry } = evidence;
        // Rows keep raw profile IDs; list each person once, under their merge head.
        const storedMembers = projectSessionMemberProfiles(evidence.members);
        const publicShareGrant = resolveSessionPublicShare(entry);
        const currentCfg = context.getRuntimeConfig();
        const { target, role } = access.current(entry);
        const evidenceMembers = storedMembers.map(projectSessionMemberEvidence);
        const actor = actorIdentity(client);
        const members = evidenceAware
          ? evidenceMembers
          : evidenceMembers.map(projectLegacySessionMember);
        if (!evidenceAware && members.some((member) => member === null)) {
          respondError(
            respond,
            ErrorCodes.INVALID_REQUEST,
            "session membership includes actor evidence this client cannot represent",
            {
              details: {
                code: "SESSION_MEMBER_ACTOR_EVIDENCE_UNSUPPORTED",
                recommendedMethod: "session.members.listEvidence",
              },
            },
          );
          return;
        }
        const projectedMembers = members.filter((member) => member !== null);
        const profiles = listResidentUserProfileDisplayFacts();
        const identities = knownSessionIdentities({
          creators: projection.listCreatedActors(),
          actor,
          profiles,
        });
        for (const member of projectedMembers) {
          if (!identities.some((identity) => identity.id === member.identityId)) {
            identities.push({ type: "human", id: member.identityId });
          }
        }
        identities.sort(
          (left, right) =>
            (left.label ?? left.id).localeCompare(right.label ?? right.id) ||
            left.id.localeCompare(right.id),
        );
        // Persisted provenance deliberately has no current profile label or avatar.
        // Project it at the same display boundary as session rows; never change the access identity.
        const storedOwner = resolveSessionCreatorActor(entry.createdActor);
        const owner = sessionCreatorProfileId(storedOwner)
          ? projectSessionActor(storedOwner, new Map(), currentCfg)
          : storedOwner
            ? { type: storedOwner.type, id: storedOwner.id, label: storedOwner.label }
            : undefined;
        const publicShare =
          publicShareGrant?.sessionId === target.entry.sessionId && tokenCodec
            ? projectPublicSessionShare({
                agentId: target.agentId,
                sessionKey: target.canonicalKey,
                grant: publicShareGrant,
                codec: tokenCodec,
              })
            : undefined;
        respond(
          true,
          {
            sessionKey: target.canonicalKey,
            ...(publicShare ? { publicShare } : {}),
            ...(owner?.id ? { owner } : {}),
            members: projectedMembers,
            identities,
            ...(evidenceAware
              ? {
                  toolGrants: projectSessionMemberToolGrants(
                    entry,
                    evidenceMembers,
                    client?.connect.scopes ?? [],
                  ),
                  permissions: projectSessionMemberPermissions({
                    cfg: context.getCommittedRuntimeConfig?.() ?? currentCfg,
                    client,
                    target: { ...target, entry },
                    members: evidenceMembers,
                    identities,
                    profiles,
                  }),
                }
              : {}),
            role,
            allowedVisibilities: allowedSessionVisibilities(currentCfg),
          },
          undefined,
        );
      });
    },
    "read",
  );
}

function createSessionMemberMutationHandler(
  action: "add" | "remove",
): GatewayRequestHandlers[string] {
  return defineManagedSessionHandler<SessionMemberAddParams>(
    `session.members.${action}`,
    action === "add" ? validateSessionMemberAddParams : validateSessionMemberRemoveParams,
    async ({ params: rawParams, respond, client, context }, access) => {
      const params = { ...rawParams, identityId: rawParams.identityId.trim() };
      const managed = access.target;
      let addActor: SharingActorFacts | undefined;
      let refused = false;
      let stopped: ReturnType<typeof stopWorkLosingSessionWrite> | undefined;
      if (action === "add") {
        const projection = requireSessionRowProjection(context);
        do {
          await projection.prepareSelection({ metadataOnly: true });
        } while (projection.needsSelectionPreparation({ metadataOnly: true }));
        access.assertCurrent();
        addActor = actorIdentity(client);
        const known = knownSessionIdentities({
          creators: projection.listCreatedActors(),
          actor: addActor,
          profiles: listResidentUserProfileDisplayFacts(),
        });
        const invitee = known.find((identity) => identity.id === params.identityId);
        if (!invitee) {
          respondError(respond, ErrorCodes.INVALID_REQUEST, "unknown identity");
          return;
        }
      }
      await runExclusiveSharingMutation(managed, access.lifecycleStorePath, async () => {
        const { target: current } = access.current();
        const scope = {
          agentId: current.agentId,
          sessionKey: current.storeKey,
          storePath: current.storePath,
        };
        let now: number;
        let actor: SharingActorFacts;
        let grantedAccess: SessionMemberAddParams["access"];
        if (addActor) {
          now = Date.now();
          actor = addActor;
          const grant = resolveSessionMemberInvitationAccess(
            params.identityId,
            params.access,
            context.getCommittedRuntimeConfig?.() ?? context.getRuntimeConfig(),
          );
          if (!grant.ok) {
            refused = true;
            respondError(respond, ErrorCodes.INVALID_REQUEST, grant.error);
            return;
          }
          const assertGrantCurrent = () => {
            access.assertCurrent();
          };
          const added = await addSessionMember(
            scope,
            {
              identityId: params.identityId,
              addedBy: sharingActorStorageRef(actor),
              addedAt: now,
              ...(grant.value ? { access: grant.value } : {}),
              expectedEntry: sharingExpectedEntry(current),
            },
            assertGrantCurrent,
          );
          if (!added.inserted) {
            return;
          }
          grantedAccess = grant.value;
        } else {
          // Removing a person removes every row granted to one of their merged profiles.
          const person = sessionMemberProfileId(params.identityId);
          await clearParticipantSessionToolGrants(current, person, access.assertCurrent);
          let removed: { access?: StoredSessionMember["access"] } | undefined;
          for (const member of (await readSessionMembersInWorker(scope)).members) {
            if (sessionMemberProfileId(member.identityId) !== person) {
              continue;
            }
            const row = await removeSessionMember(
              scope,
              member.identityId,
              undefined,
              current.entry.sessionId,
              access.assertCurrent,
              sharingExpectedEntry(current),
              person,
            );
            if (row) {
              removed = { access: higherSessionMemberAccess(removed?.access, row.access) };
            }
          }
          if (!removed) {
            return;
          }
          now = Date.now();
          actor = actorIdentity(client);
          publishSessionMemberAccessReduced({
            context,
            actor,
            target: current,
            identityId: person,
            ts: now,
          });
          stopped = stopWorkLosingSessionWrite(context, current, person, removed.access);
          return;
        }
        publishSharingChange({
          context,
          actor,
          event: {
            action: "member-added",
            ...(grantedAccess ? { access: grantedAccess } : {}),
            sessionKey: current.canonicalKey,
            agentId: current.agentId,
            identityId: params.identityId,
            ts: now,
          },
        });
      });
      if (refused) {
        return;
      }
      const workStop = (await stopped)?.status;
      respond(
        true,
        {
          ok: true,
          sessionKey: managed.canonicalKey,
          identityId: params.identityId,
          ...(workStop ? { workStop } : {}),
        },
        undefined,
      );
    },
  );
}

export const sessionSharingHandlers: GatewayRequestHandlers = {
  "session.publicShare.set": defineManagedSessionHandler(
    "session.publicShare.set",
    validateSessionPublicShareSetParams,
    async ({ params, respond, context }, access) => {
      const managed = access.target;
      if (managed.entry.incognito || isIncognitoSessionKey(managed.canonicalKey)) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          "Incognito sessions cannot be published.",
        );
        return;
      }
      if (managed.entry.sessionId !== params.expectedSessionId) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          "Session changed; reopen sharing before publishing.",
        );
        return;
      }
      let publicShareGrant: ReturnType<typeof resolveSessionPublicShare>;
      let tokenCodec: PublicSessionShareTokenCodec | undefined;
      await runExclusiveSharingMutation(managed, access.lifecycleStorePath, async () => {
        tokenCodec = params.enabled ? await loadPublicSessionShareTokenCodec() : undefined;
        const { target: current } = access.current();
        let changed = false;
        let inspected = false;
        await patchSessionEntryCore(
          {
            agentId: current.agentId,
            sessionKey: current.storeKey,
            storePath: current.storePath,
          },
          (entry) => {
            inspected = true;
            if (entry.sessionId !== params.expectedSessionId) {
              throw new Error("session changed before sharing mutation");
            }
            if (entry.incognito || isIncognitoSessionKey(current.canonicalKey)) {
              throw new Error("Incognito sessions cannot be published.");
            }
            access.assertEntryManageable(entry);
            const previous = resolveSessionPublicShare(entry);
            publicShareGrant = params.enabled
              ? prepareSessionPublicShareGrant(entry, current.canonicalKey)
              : undefined;
            if (publicShareGrant) {
              encodePublicSessionShareLocator({
                agentId: current.agentId,
                sessionKey: current.canonicalKey,
                sessionId: publicShareGrant.sessionId,
                shareId: publicShareGrant.id,
              });
            }
            changed = publicShareGrant?.id !== previous?.id;
            return changed ? { publicShare: publicShareGrant } : null;
          },
          {
            // Entry patches await preparation before committing. Recheck current
            // sharing authority on the synchronous commit edge, after that await.
            ...sessionEntryCommitGuardOptions(access.assertCurrent),
          },
        );
        if (!inspected) {
          throw new Error("session changed before sharing mutation");
        }
        if (changed) {
          access.current();
          emitSessionsChanged(context, {
            reason: "sharing",
            sessionKey: current.canonicalKey,
            agentId: current.agentId,
          });
        }
      });
      // Withhold the token unless authority holds and the committed grant is still this request's.
      const { target: published } = access.current();
      const committed = await readSessionMembersInWorker({
        agentId: published.agentId,
        sessionKey: published.storeKey,
        storePath: published.storePath,
      });
      if (resolveSessionPublicShare(committed.entry)?.id !== publicShareGrant?.id) {
        throw new Error("session publication changed before sharing response");
      }
      const publicShare =
        publicShareGrant && tokenCodec
          ? projectPublicSessionShare({
              agentId: published.agentId,
              sessionKey: published.canonicalKey,
              grant: publicShareGrant,
              codec: tokenCodec,
            })
          : undefined;
      respond(
        true,
        {
          ok: true,
          sessionKey: managed.canonicalKey,
          ...(publicShare ? { publicShare } : {}),
        },
        undefined,
      );
    },
  ),
  "session.visibility.set": defineManagedSessionHandler(
    "session.visibility.set",
    validateSessionVisibilitySetParams,
    async ({ params, respond, client, context }, access) => {
      const managed = access.target;
      const visibility = params.visibility;
      const assertVisibilityCurrent = () => {
        const { target } = access.current();
        if (resolveSessionVisibility(target.entry) !== visibility) {
          throw new Error("session visibility changed before sharing response");
        }
      };
      if (!isSessionVisibilityAllowed(context.getRuntimeConfig(), visibility)) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          `session visibility is disabled: ${visibility}`,
          {
            details: { code: "SESSION_VISIBILITY_DISABLED", visibility },
          },
        );
        return;
      }
      await runExclusiveSharingMutation(managed, access.lifecycleStorePath, async () => {
        const { target: current } = access.current();
        const scope = {
          agentId: current.agentId,
          sessionKey: current.canonicalKey,
          storePath: current.storePath,
        };
        // The lifecycle fence excludes canonical reset/recreate. Keep the exact
        // session-id check at the storage boundary so an out-of-band row
        // replacement still cannot inherit this visibility change.
        let inspected = false;
        let changed = false;
        const commitGuard = composeSessionSourceAssertion(
          [access.assertCurrent],
          (assertSources) => {
            assertSources();
            if (!isSessionVisibilityAllowed(context.getRuntimeConfig(), visibility)) {
              throw new Error(`session visibility is disabled: ${visibility}`);
            }
          },
        );
        await patchSessionEntryCore(
          scope,
          (entry) => {
            inspected = true;
            access.assertEntryManageable(entry);
            if (resolveSessionVisibility(entry) === visibility) {
              return null;
            }
            changed = true;
            return { visibility };
          },
          sessionEntryCommitGuardOptions(commitGuard),
        );
        if (!inspected) {
          throw new Error("session changed before sharing mutation");
        }
        if (!changed) {
          return;
        }
        const now = Date.now();
        const actor = actorIdentity(client);
        assertVisibilityCurrent();
        publishSharingChange({
          context,
          actor,
          event: {
            action: "visibility",
            sessionKey: current.canonicalKey,
            agentId: current.agentId,
            visibility,
            ts: now,
          },
        });
      });
      assertVisibilityCurrent();
      respond(true, { ok: true, sessionKey: managed.canonicalKey, visibility }, undefined);
    },
  ),

  "session.members.list": createSessionMembersListHandler("session.members.list"),
  "session.members.listEvidence": createSessionMembersListHandler("session.members.listEvidence"),

  "session.members.add": createSessionMemberMutationHandler("add"),
  "session.members.setAccess": defineManagedSessionHandler(
    "session.members.setAccess",
    validateSessionMemberSetAccessParams,
    async ({ params: rawParams, respond, client, context }, access) => {
      const params = { ...rawParams, identityId: rawParams.identityId.trim() };
      let refused = false;
      let stopped: ReturnType<typeof stopWorkLosingSessionWrite> | undefined;
      await runExclusiveSharingMutation(access.target, access.lifecycleStorePath, async () => {
        const { target } = access.current();
        const readGrant = () =>
          resolveSessionMemberInvitationAccess(
            params.identityId,
            params.access,
            context.getCommittedRuntimeConfig?.() ?? context.getRuntimeConfig(),
          );
        const grant = readGrant();
        if (!grant.ok) {
          refused = true;
          respondError(respond, ErrorCodes.INVALID_REQUEST, grant.error);
          return;
        }
        const scope = {
          agentId: target.agentId,
          sessionKey: target.storeKey,
          storePath: target.storePath,
        };
        // A person's access spans every row granted to one of their merged profiles.
        const person = sessionMemberProfileId(params.identityId);
        let changed:
          | { changed: boolean; previousAccess?: SessionMemberPermissionLevel }
          | undefined;
        if (params.access !== "send") {
          await clearParticipantSessionToolGrants(target, person, access.assertCurrent);
        }
        for (const member of (await readSessionMembersInWorker(scope)).members) {
          if (sessionMemberProfileId(member.identityId) !== person) {
            continue;
          }
          const row = await setSessionMemberAccess(
            scope,
            {
              identityId: member.identityId,
              revokedProfileId: person,
              access: params.access,
              expectedEntry: sharingExpectedEntry(target),
            },
            () => {
              access.assertCurrent();
            },
          );
          if (row) {
            const previousAccess = higherSessionMemberAccess(
              changed?.previousAccess,
              row.previousAccess,
            );
            changed = {
              changed: (changed?.changed ?? false) || row.changed,
              ...(previousAccess ? { previousAccess } : {}),
            };
          }
        }
        if (!changed) {
          refused = true;
          respondError(respond, ErrorCodes.INVALID_REQUEST, "identity is not a session member");
          return;
        }
        if (!changed.changed) {
          return;
        }
        const actor = actorIdentity(client);
        const levels = ["read", "suggest", "send"];
        const ts = Date.now();
        if (levels.indexOf(params.access) < levels.indexOf(changed.previousAccess ?? "read")) {
          publishSessionMemberAccessReduced({
            context,
            actor,
            target,
            identityId: person,
            access: params.access,
            ts,
          });
          // Start Stop in the commit continuation; join its I/O outside the mutation.
          stopped = stopWorkLosingSessionWrite(
            context,
            target,
            person,
            changed.previousAccess,
            params.access,
          );
        } else {
          publishSharingChange({
            context,
            actor,
            event: {
              action: "member-access-changed",
              sessionKey: target.canonicalKey,
              agentId: target.agentId,
              identityId: person,
              access: params.access,
              ts,
            },
          });
        }
      });
      const workStop = (await stopped)?.status;
      if (!refused) {
        respond(true, {
          ok: true,
          sessionKey: access.target.canonicalKey,
          identityId: params.identityId,
          ...(workStop ? { workStop } : {}),
        });
      }
    },
  ),
  "session.members.remove": createSessionMemberMutationHandler("remove"),
  "session.members.revokeToolGrant": defineManagedSessionHandler(
    "session.members.revokeToolGrant",
    validateSessionMemberToolGrantRevokeParams,
    async ({ params, respond, context }, access) => {
      const person = sessionMemberProfileId(params.identityId.trim());
      const tool = params.tool.trim();
      let revoked: Awaited<ReturnType<typeof revokeParticipantSessionToolGrant>> | undefined;
      await runExclusiveSharingMutation(access.target, access.lifecycleStorePath, async () => {
        const { target } = access.current();
        revoked = await revokeParticipantSessionToolGrant({
          context,
          target,
          person,
          tool,
          assertCurrent: access.assertCurrent,
        });
      });
      const workStop = (await revoked?.stop)?.status;
      respond(true, {
        ok: true,
        sessionKey: access.target.canonicalKey,
        identityId: person,
        tool,
        revoked: revoked?.changed ?? false,
        ...(workStop ? { workStop } : {}),
      });
    },
  ),
};
