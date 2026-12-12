import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/users.js";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import type { GitHubCredentialReader } from "../agents/github-credential-reader.js";
import {
  intersectParticipationCeilings,
  participationAllowsTool,
  resolveParticipationTools,
} from "../agents/participation-ceiling.js";
import {
  getGatewayToolCallerIdentity,
  resolveGatewayToolOperatorSelection,
} from "../agents/tools/gateway-caller-context.js";
import { captureSessionEntryView } from "../config/sessions/session-entry-view.js";
import {
  captureSessionParticipationSource,
  captureSessionParticipationTarget,
  matchesSessionParticipationSource,
  matchesSessionParticipationTarget,
} from "../config/sessions/session-participation-source.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { intersectOperatorScopes, roleScopesAllow } from "../shared/operator-scope-compat.js";
import {
  decodeGitHubPublicationRequester,
  immutableGitHubPublicationParticipation,
  type GitHubPublicationOrigin,
  type GitHubPublicationRequesterSnapshot,
} from "../state/github-publication-requester.js";
import type { GitHubPublicationSourceSelector } from "../state/github-publication-source.types.js";
import { UserProfileMutationUnsettledError } from "../state/user-profile-events.js";
import { prepareUserProfileIdentity } from "../state/user-profile-list.js";
import {
  GitHubPublicationRecoveryPendingError,
  GitHubPublicationRequesterUnavailableError,
} from "./github-publication-failure.js";
import {
  prepareGitHubPublicationSource,
  type GitHubPublicationSourceCapability,
} from "./github-publication-source.js";
import { openClawIdRecoveryPrincipalSchema } from "./openclaw-id/tunnel-principal-schema.js";
import {
  isOpenClawIdTunnelPrincipalCurrent,
  OpenClawIdPrincipalChangedError,
  openclawIdSubjectRolePolicy,
  prepareOpenClawIdTunnelPrincipal,
} from "./openclaw-id/tunnel-principal.js";
import {
  GatewayOperatorAccessDeniedError,
  resolveGatewayOperatorAccessAuthority,
} from "./operator-access-policy.js";
import { OperatorRefusalError } from "./operator-refusal.js";
import { operatorRoleSubject } from "./operator-role-enforcement.js";
import {
  resolveGatewayOperatorRoleActor,
  resolveOperatorRolePolicyForAssignment,
} from "./operator-role-policy.js";
import { prepareGatewayOperatorRunAuthority } from "./operator-run-authority.js";
import { repositoryDispatchCredentialReader } from "./repository-dispatch.js";
import type { GatewayRequestHandlerOptions } from "./server-methods/types.js";
import { createSyntheticPluginRuntimeClient } from "./server-plugin-runtime-client.js";
import { prepareSessionCreatorProfile } from "./session-creator.js";
import { resolveSessionMemberAccess } from "./session-member-access.js";
import { readSessionMemberFacts } from "./session-member-profile.js";
import {
  authorizeIncognitoSessionTarget,
  authorizePreparedSessionMutation,
  authorizeSessionAgentRun,
  resolveSessionVisibility,
} from "./session-sharing-policy.js";
import { prepareSessionMutationFacts } from "./session-sharing-preparation.js";

type PublicationSession = { sessionKey: string; agentId: string };
type PreparedPublicationSession = Awaited<ReturnType<typeof prepareSessionMutationFacts>>;
type PreparedProfileIdentity = Awaited<ReturnType<typeof prepareUserProfileIdentity>>;

/** A host-admitted requester. Plugins receive it from the host; they cannot build one. */
export type GitHubPublicationRequesterV2 = Readonly<{
  version: 2;
  snapshot: GitHubPublicationRequesterSnapshot;
  /** Aborts when the requester is released, the request is cancelled or its run ends. */
  signal: AbortSignal;
  /**
   * Cancellation and the session-incarnation fence only. Authority was checked at admission:
   * revocation applies to the next request, and a started request may finish.
   */
  assertCurrent: () => void;
  /** Cancellation only. Public SDK contract; internal callers use assertCurrent. */
  assertInvocationCurrent: () => void;
  /** Live requests only; a stored requester cannot recreate repository admission. */
  prepareDispatchCredential?(input: {
    sessionId: string;
    requestDigest: string;
    assertCurrent: () => void;
  }): GitHubCredentialReader | undefined;
  prepareSource(
    selector: GitHubPublicationSourceSelector,
  ): Promise<GitHubPublicationSourceCapability>;
}>;
/** Public SDK shapes: projections of the one requester, unchanged from their published form. */
export type GitHubPublicationRequesterPolicyV2 = Omit<
  GitHubPublicationRequesterV2,
  "assertInvocationCurrent"
>;
/** @deprecated Use GitHubPublicationRequesterPolicyV2; final compatibility day: 2026-12-31; removal in the first January 2027 stable release. */
export type GitHubPublicationRequesterPolicy = Pick<
  GitHubPublicationRequesterV2,
  "snapshot" | "assertCurrent"
>;
/** @deprecated Use GitHubPublicationRequesterV2; final compatibility day: 2026-12-31; removal in the first January 2027 stable release. */
export type GitHubPublicationRequester = Pick<
  GitHubPublicationRequesterV2,
  "snapshot" | "assertCurrent" | "assertInvocationCurrent"
>;

export type GitHubPublicationRequestOptions = Parameters<
  typeof prepareGatewayOperatorRunAuthority
>[0] &
  Pick<GatewayRequestHandlerOptions, "signal" | "sessionMutationAuthorization">;

/** Where the requester's authority comes from. Each basis is admitted when its work starts. */
export type GitHubPublicationRequesterBasis =
  /** A direct request or tool call: the tool turn's grant, or this request's admitted authority. */
  | { request: GitHubPublicationRequestOptions }
  /** A task session in the same request: the original requester, admitted for the task session. */
  | {
      transfer: GitHubPublicationRequesterV2;
      origin: GitHubPublicationOrigin;
      getCommittedRuntimeConfig: () => OpenClawConfig;
    }
  /** Queued, retried or recovered work: the stored requester, admitted again now. */
  | { stored: string | null | undefined; getCommittedRuntimeConfig: () => OpenClawConfig };

/** PR rights are the tool caller's turn grant, or the direct request's admitted scopes. */
export function captureGitHubPublicationActionAuthority(requester: GitHubPublicationRequesterV2) {
  // A tool turn without an operator principal reaches here as System and holds no PR rights.
  const scopes =
    getGatewayToolCallerIdentity() && requester.snapshot.actor.kind === "system"
      ? []
      : requester.snapshot.scopes;
  // Participation never lends operator write over other people's PRs.
  const operatorWrite =
    !requester.snapshot.participation &&
    roleScopesAllow({
      role: "operator",
      requestedScopes: ["operator.write"],
      allowedScopes: scopes,
    });
  requester.assertCurrent();
  return {
    scopes,
    operatorWrite,
    assertCurrent: requester.assertCurrent,
    assertOperatorWrite: () => {
      requester.assertCurrent();
      if (!operatorWrite) {
        throw new OperatorRefusalError("role-denies", { action: "work on another person's PR" });
      }
    },
  };
}

const admittedRequesters = resolveGlobalSingleton(
  Symbol.for("openclaw.githubPublicationWorkerRequesters"),
  () => new WeakMap<GitHubPublicationRequesterV2, PublicationSession>(),
);

/** Only requesters admitted here are accepted; an object built elsewhere never is. */
export function isGitHubPublicationRequesterV2(
  requester: GitHubPublicationRequesterV2,
): requester is GitHubPublicationRequesterV2 {
  return admittedRequesters.has(requester);
}

/** Checked before any session read, so an unreachable incognito session is refused, not retried. */
function assertIncognitoAccess(
  actor: GitHubPublicationRequesterSnapshot["actor"],
  scopes: readonly string[],
  sessionKeys: ReadonlyArray<string | undefined>,
) {
  if (actor.kind !== "operator") {
    return;
  }
  const client = createSyntheticPluginRuntimeClient({
    operatorRoleActor: actor,
    scopes: [...scopes],
  });
  for (const sessionKey of sessionKeys) {
    if (sessionKey && authorizeIncognitoSessionTarget({ client, sessionKey, target: null })) {
      throw new GitHubPublicationRequesterUnavailableError();
    }
  }
}

function sessionStorageUnavailable(cause: unknown) {
  return new GitHubPublicationRecoveryPendingError(
    "GitHub publication session authorization is unavailable; retry after session storage is ready.",
    { cause },
  );
}

/**
 * Admit a GitHub publication requester once, before any write. Every basis runs the same rules;
 * the admitted requester then checks only cancellation and the session-incarnation fence.
 */
export async function admitGitHubPublicationRequester(
  session: PublicationSession,
  basis: GitHubPublicationRequesterBasis,
): Promise<{
  requester: GitHubPublicationRequesterV2;
  release: () => void;
  authority: AdmittedRunOperatorAuthority | undefined;
}> {
  const options = "request" in basis ? basis.request : undefined;
  const getConfig =
    "request" in basis
      ? (basis.request.context.getCommittedRuntimeConfig ?? basis.request.context.getRuntimeConfig)
      : basis.getCommittedRuntimeConfig;
  const lifetime = new AbortController();
  const releases: Array<() => void> = [
    () => lifetime.abort(new GitHubPublicationRequesterUnavailableError()),
  ];
  const release = () => {
    for (const stop of releases.splice(0)) {
      stop();
    }
  };
  const preparedSessions = new Map<string, Promise<PreparedPublicationSession>>();
  const readSession = async (target: PublicationSession) => {
    const key = `${target.agentId}\0${target.sessionKey}`;
    let pending = preparedSessions.get(key);
    if (!pending) {
      pending = (async () => {
        let prepared;
        try {
          prepared = await prepareSessionMutationFacts({ cfg: getConfig(), ...target });
        } catch (cause) {
          preparedSessions.delete(key);
          throw sessionStorageUnavailable(cause);
        }
        if (lifetime.signal.aborted) {
          prepared.release();
          throw new GitHubPublicationRequesterUnavailableError();
        }
        releases.push(prepared.release);
        return prepared;
      })();
      preparedSessions.set(key, pending);
    }
    const prepared = await pending;
    try {
      return { prepared, facts: prepared.readCurrent(getConfig()) };
    } catch (cause) {
      throw sessionStorageUnavailable(cause);
    }
  };
  try {
    const signals = [lifetime.signal];
    let snapshot: GitHubPublicationRequesterSnapshot;
    let authority: AdmittedRunOperatorAuthority | undefined;
    let identity: PreparedProfileIdentity | undefined;
    if ("request" in basis) {
      const request = basis.request;
      request.signal?.throwIfAborted();
      // A tool call acts with its turn's grant; a direct request is admitted here. An in-process
      // tool call without a turn grant reaches here as the System client and holds no authority.
      const caller = getGatewayToolCallerIdentity();
      const turn = caller ? resolveGatewayToolOperatorSelection().operatorAuthority : undefined;
      const source = turn
        ? { authority: turn, release: () => {} }
        : await prepareGatewayOperatorRunAuthority(request);
      if (source) {
        releases.push(source.release);
      }
      authority = source?.authority;
      const inherited = authority?.participationCeiling;
      const ceiling = intersectParticipationCeilings(
        request.sessionMutationAuthorization?.participationCeiling,
        inherited,
      );
      // The request's host-resolved ceiling only narrows the admitted grant; it never replaces it.
      const participantCaller =
        request.client?.internal?.agentToolCaller ??
        request.client?.internal?.agentRuntimeIdentity ??
        caller;
      if (
        ceiling &&
        (!authority ||
          authority.profileId !== ceiling.profileId ||
          (inherited && !participantCaller) ||
          (participantCaller &&
            (participantCaller.agentId !== session.agentId ||
              participantCaller.sessionKey !== session.sessionKey)))
      ) {
        throw new GitHubPublicationRequesterUnavailableError();
      }
      const actor = authority
        ? { kind: "operator" as const, profileId: authority.profileId }
        : resolveGatewayOperatorRoleActor(request.client);
      const system =
        actor?.kind === "system" ||
        request.client?.authenticatedUserProfile?.profileId === GATEWAY_OWNER_PROFILE_ID;
      if (
        (!authority && !system) ||
        request.client?.connect.role !== "operator" ||
        (authority && authority.gatewayAccessGrant === undefined)
      ) {
        throw new GitHubPublicationRequesterUnavailableError();
      }
      let grant: GitHubPublicationRequesterSnapshot["grant"] = null;
      let participation: GitHubPublicationRequesterSnapshot["participation"];
      if (authority) {
        assertIncognitoAccess(
          { kind: "operator", profileId: authority.profileId },
          authority.scopes,
          [session.sessionKey, ceiling?.sessionKey],
        );
        identity = await prepareUserProfileIdentity(authority.profileId);
        releases.push(identity.release);
        if (authority.gatewayAccessGrant) {
          grant = { ...authority.gatewayAccessGrant, aliasBindingIds: identity.emailBindingIds };
        }
        if (ceiling) {
          // The original invitation is distinct from the exact session selected for publication.
          const { facts } = await readSession(session);
          let invitation = ceiling.source;
          if (!invitation) {
            try {
              invitation = captureSessionParticipationSource(
                ceiling.sessionKey,
                facts.target,
                resolveAgentWorkspaceDir(getConfig(), facts.target.agentId),
              );
            } catch {
              throw new GitHubPublicationRequesterUnavailableError();
            }
          }
          if (!invitation.creatorProfileId) {
            throw new GitHubPublicationRequesterUnavailableError();
          }
          participation = immutableGitHubPublicationParticipation({
            ceiling: { ...ceiling, source: invitation },
            target: captureSessionParticipationTarget(facts.target),
          });
        }
      }
      const principal =
        authority?.openclawIdPrincipal?.kind === "member" ||
        authority?.openclawIdPrincipal?.kind === "owner"
          ? openClawIdRecoveryPrincipalSchema.parse(authority.openclawIdPrincipal)
          : undefined;
      snapshot = {
        version: 1,
        authenticationSource: principal?.kind === "member" ? "openclaw-id-member" : "non-member",
        actor: authority
          ? { kind: "operator", profileId: authority.profileId }
          : { kind: "system" },
        scopes: [...(authority?.scopes ?? request.client.connect.scopes ?? [])],
        ...(principal
          ? {
              openclawIdPrincipal: Object.freeze({
                ...principal,
                authority: Object.freeze(principal.authority),
              }),
            }
          : {}),
        grant: grant && Object.freeze(grant),
        ...(participation ? { participation } : {}),
      };
      signals.push(
        ...(request.signal ? [request.signal] : []),
        ...(authority?.signal ? [authority.signal] : []),
      );
    } else if ("transfer" in basis) {
      // Host-owned task custody keeps the initiating conversation's admitted requester.
      const { transfer: original, origin } = basis;
      original.assertCurrent();
      const bound = admittedRequesters.get(original);
      if (
        !bound ||
        bound.agentId !== origin.agentId ||
        bound.sessionKey !== origin.sessionKey ||
        session.agentId !== origin.agentId
      ) {
        throw new GitHubPublicationRequesterUnavailableError();
      }
      const participation = original.snapshot.participation;
      assertIncognitoAccess(original.snapshot.actor, original.snapshot.scopes, [
        session.sessionKey,
        origin.sessionKey,
        participation?.ceiling.sessionKey,
      ]);
      const { facts } = await readSession(session);
      if (
        facts.target.entry.archivedAt !== undefined ||
        (participation && !matchesSessionParticipationTarget(participation.target, origin))
      ) {
        throw new GitHubPublicationRequesterUnavailableError();
      }
      snapshot = {
        ...original.snapshot,
        origin,
        ...(participation
          ? {
              participation: immutableGitHubPublicationParticipation({
                ...participation,
                target: captureSessionParticipationTarget(facts.target),
              }),
            }
          : {}),
      };
      signals.push(original.signal);
    } else {
      const decoded = decodeGitHubPublicationRequester(basis.stored);
      if (!decoded) {
        throw new GitHubPublicationRequesterUnavailableError();
      }
      assertIncognitoAccess(decoded.actor, decoded.scopes, [
        session.sessionKey,
        decoded.origin?.sessionKey,
        decoded.participation?.ceiling.sessionKey,
      ]);
      if (decoded.openclawIdPrincipal) {
        try {
          await prepareOpenClawIdTunnelPrincipal(decoded.openclawIdPrincipal);
        } catch (error) {
          if (error instanceof OpenClawIdPrincipalChangedError) {
            throw new GitHubPublicationRequesterUnavailableError();
          }
          throw new GitHubPublicationRecoveryPendingError(
            "GitHub publication membership is unavailable; retry recovery after membership storage is ready.",
            { cause: error },
          );
        }
      }
      snapshot = decoded;
    }

    // Admission: every rule runs here, once per basis, before the requester can write.
    const config = getConfig();
    const { actor, participation, origin } = snapshot;
    let current: ReturnType<PreparedProfileIdentity["readCurrentFacts"]> | undefined;
    if (actor.kind === "operator") {
      if (!identity) {
        try {
          identity = await prepareUserProfileIdentity(actor.profileId);
        } catch (cause) {
          throw new GitHubPublicationRecoveryPendingError(
            "GitHub publication requester identity is unavailable; retry recovery after profile storage is ready.",
            { cause },
          );
        }
        releases.push(identity.release);
      }
      try {
        current = identity.readCurrentFacts(snapshot.grant?.aliasBindingIds);
      } catch (error) {
        if (error instanceof UserProfileMutationUnsettledError) {
          throw new GitHubPublicationRecoveryPendingError(
            "GitHub publication identity authorization is unavailable; retry after the profile mutation settles.",
            { cause: error },
          );
        }
        throw new GitHubPublicationRequesterUnavailableError();
      }
      // Legacy records cannot recover authentication facts they never retained.
      if (
        !snapshot.authenticationSource &&
        !snapshot.openclawIdPrincipal &&
        current.profile.hasOpenClawIdIdentity
      ) {
        throw new GitHubPublicationRequesterUnavailableError();
      }
    }
    // A transfer carries a requester this request already admitted; only task rules apply to it.
    const transfer = "transfer" in basis;
    const principal = snapshot.openclawIdPrincipal;
    if (!transfer && principal && !isOpenClawIdTunnelPrincipalCurrent(principal)) {
      throw new GitHubPublicationRequesterUnavailableError();
    }
    const role = openclawIdSubjectRolePolicy(principal, () =>
      current
        ? resolveOperatorRolePolicyForAssignment(
            current.profile.profileId,
            current.profile.assignedRole,
            config,
            current.profile.githubLogin ?? null,
            operatorRoleSubject(current.profile),
          )
        : undefined,
    );
    const scopes =
      role && !transfer ? intersectOperatorScopes(snapshot.scopes, role.scopes) : snapshot.scopes;
    if (
      !transfer &&
      !roleScopesAllow({
        role: "operator",
        requestedScopes: [participation ? "operator.sessions.read" : "operator.sessions.write"],
        allowedScopes: scopes,
      })
    ) {
      throw new GitHubPublicationRequesterUnavailableError();
    }
    if (current && !transfer) {
      try {
        resolveGatewayOperatorAccessAuthority(current.profile.profileId, config, {
          requireLivePolicySet: true,
          openclawIdPrincipal: principal,
          grant: snapshot.grant,
        })?.assertCurrent();
      } catch (error) {
        if (error instanceof GatewayOperatorAccessDeniedError) {
          if (error.accessCause === "policy-unavailable") {
            throw new GatewayOperatorAccessUnavailableError();
          }
          throw new GitHubPublicationRequesterUnavailableError();
        }
        throw error;
      }
    }
    if (
      !transfer &&
      role?.accessPolicyPlugin &&
      role.accessPolicyPlugin !== snapshot.grant?.pluginId
    ) {
      throw new GitHubPublicationRequesterUnavailableError();
    }
    const client = createSyntheticPluginRuntimeClient({
      operatorRoleActor: actor,
      openclawIdPrincipal: principal,
      scopes: [...scopes],
    });
    if (participation && !transfer) {
      // The invitation: send access, github_publish allowed, same source, not archived, may run.
      const { ceiling, target } = participation;
      const { facts } = await readSession({
        agentId: ceiling.source.agentId,
        sessionKey: ceiling.sessionKey,
      });
      const access = resolveSessionMemberAccess({
        policy: role,
        scopes: snapshot.scopes,
        creator: false,
        admin: false,
        member: readSessionMemberFacts(ceiling.profileId, facts),
        visibility: resolveSessionVisibility(facts.target.entry),
        incognito: facts.target.entry.incognito,
      });
      if (
        !current ||
        actor.kind !== "operator" ||
        actor.profileId !== ceiling.profileId ||
        target.agentId !== session.agentId ||
        target.sessionKey !== session.sessionKey ||
        facts.target.canonicalKey !== ceiling.sessionKey ||
        facts.target.agentId !== session.agentId ||
        !matchesSessionParticipationSource(
          ceiling,
          facts.target,
          resolveAgentWorkspaceDir(config, facts.target.agentId),
        ) ||
        facts.target.entry.archivedAt !== undefined ||
        access.access !== "send" ||
        access.invitedAccessCeiling !== "send" ||
        !ceiling.tools ||
        !participationAllowsTool(ceiling, "github_publish") ||
        !participationAllowsTool(
          {
            ...ceiling,
            tools: resolveParticipationTools(role?.sessions),
            toolConstraints: undefined,
          },
          "github_publish",
        ) ||
        authorizeSessionAgentRun(
          { cfg: config, client, target: facts.target, invitedSession: true },
          { policy: role },
        )
      ) {
        throw new GitHubPublicationRequesterUnavailableError();
      }
    }
    // The selected session and a task's originating conversation are fenced by incarnation
    // only: a reset or replacement stops the work. Ownership is not read again.
    const fences: Array<{
      prepared: PreparedPublicationSession;
      view: ReturnType<typeof captureSessionEntryView>;
    }> = [];
    for (const target of [
      ...(current ? [{ session, origin: undefined }] : []),
      ...(origin ? [{ session: origin, origin }] : []),
    ]) {
      const { prepared, facts } = await readSession(target.session);
      if (
        !target.origin &&
        participation &&
        (!matchesSessionParticipationTarget(
          participation.target,
          captureSessionParticipationTarget(facts.target),
        ) ||
          facts.target.entry.archivedAt !== undefined)
      ) {
        throw new GitHubPublicationRequesterUnavailableError();
      }
      // The session creator, or operator.write, may publish; the session's own policy also applies.
      // A transfer passed that policy on its conversation; another requester's task fails here.
      if (
        current &&
        !participation &&
        ((actor.kind === "operator" &&
          !roleScopesAllow({
            role: "operator",
            requestedScopes: ["operator.write"],
            allowedScopes: scopes,
          }) &&
          !prepareSessionCreatorProfile(
            actor.profileId,
            current.aliases,
          )(facts.target.entry.createdActor)) ||
          (!transfer &&
            authorizePreparedSessionMutation(
              {
                cfg: config,
                client,
                agentId: target.session.agentId,
                sessionKey: target.session.sessionKey,
              },
              facts,
              { policy: role, aliases: current.aliases, authorizesAgentRun: false },
            )))
      ) {
        throw new GitHubPublicationRequesterUnavailableError();
      }
      fences.push({
        prepared,
        view: captureSessionEntryView(
          {
            ...facts.target.entry,
            ...(target.origin
              ? {
                  sessionId: target.origin.sessionId,
                  lifecycleRevision: target.origin.lifecycleRevision,
                }
              : {}),
          },
          ["sessionId", "lifecycleRevision"],
        ),
      });
    }

    const signal = AbortSignal.any(signals);
    const assertInvocationCurrent = () => {
      if (signal.aborted) {
        throw new GitHubPublicationRequesterUnavailableError();
      }
    };
    const assertCurrent = () => {
      assertInvocationCurrent();
      for (const fence of fences) {
        let entry;
        try {
          entry = fence.prepared.readCurrent(getConfig()).target.entry;
        } catch (cause) {
          throw sessionStorageUnavailable(cause);
        }
        if (!fence.view.matches(entry)) {
          throw new GitHubPublicationRequesterUnavailableError();
        }
      }
    };
    assertCurrent();
    const requester: GitHubPublicationRequesterV2 = Object.freeze({
      version: 2 as const,
      snapshot: Object.freeze({
        ...snapshot,
        actor: Object.freeze({ ...actor }),
        scopes: Object.freeze([...scopes]),
      }),
      signal,
      assertCurrent,
      assertInvocationCurrent,
      ...(options
        ? {
            prepareDispatchCredential: (input: {
              sessionId: string;
              requestDigest: string;
              assertCurrent: () => void;
            }) =>
              repositoryDispatchCredentialReader({
                client: options.client,
                agentId: session.agentId,
                sessionKey: session.sessionKey,
                sessionId: input.sessionId,
                requestDigest: input.requestDigest,
                hasCurrentClientAuthority: options.hasCurrentClientAuthority,
                assertCurrent: () => {
                  assertCurrent();
                  input.assertCurrent();
                },
              }),
          }
        : {}),
      async prepareSource(selector: GitHubPublicationSourceSelector) {
        assertCurrent();
        if (selector.agentId !== session.agentId || selector.sessionKey !== session.sessionKey) {
          throw new GitHubPublicationRequesterUnavailableError();
        }
        const { facts } = await readSession(session);
        assertCurrent();
        if (!facts.sourcePath) {
          throw new GitHubPublicationRecoveryPendingError(
            "GitHub publication source is unavailable; retry after session storage is ready.",
          );
        }
        return await prepareGitHubPublicationSource({
          sourcePath: facts.sourcePath,
          selector: {
            ...selector,
            ...(actor.kind === "operator"
              ? { profileId: actor.profileId, aliasBindingIds: snapshot.grant?.aliasBindingIds }
              : {}),
          },
          signal,
          assertCurrent,
        });
      },
    });
    admittedRequesters.set(requester, Object.freeze({ ...session }));
    return { requester, release, authority };
  } catch (error) {
    release();
    throw error;
  }
}
