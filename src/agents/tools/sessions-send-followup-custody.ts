import path from "node:path";
import { getRuntimeConfig } from "../../config/config.js";
import { resolveGatewayOperatorRoleActor } from "../../gateway/operator-role-policy.js";
import { captureOperatorToolGatewayContinuationContext } from "../../gateway/server-plugin-in-process-dispatch.js";
import { resolveAdmittedTelegramParentRoute } from "../../gateway/session-channel-group.js";
import {
  authorizePreparedSessionMutation,
  wasSessionSendAdmitted,
  type SessionSharingTarget,
} from "../../gateway/session-sharing-policy.js";
import { prepareSessionMutationFacts } from "../../gateway/session-sharing-preparation.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { normalizeAccountId } from "../../routing/account-id.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { assertionSucceeds } from "../../shared/assertion.js";
import { prepareUserProfileRoleAuthority } from "../../state/user-channel-identity-operations.js";
import type { AdmittedRunOperatorAuthority } from "../admitted-run-operator-authority.types.js";
import type { FollowupRequest } from "../subagents/completion/session-followup-completion.types.js";
import { captureRequesterFollowupAuthority } from "../subagents/requester-cron-authority.js";
import { getGatewayToolCallerIdentity } from "./gateway-caller-context.js";

type GatewayToolCallerIdentity = NonNullable<ReturnType<typeof getGatewayToolCallerIdentity>>;

class FollowupAccessChangedError extends Error {}

/** Bind continuation custody to the active turn and its exact conversation. */
function captureFollowupRequester(caller: GatewayToolCallerIdentity) {
  const authority = caller.operatorAuthority;
  const instance = caller.operationalRunInstance;
  if (!caller.receiptAuthority || !authority?.source || !instance) {
    return undefined;
  }
  const run = getAgentRunContext(instance.runId);
  if (
    !run ||
    run.agentId !== caller.agentId ||
    run.sessionKey !== caller.sessionKey ||
    !run.sessionId
  ) {
    return undefined;
  }
  const sessionId = run.sessionId;
  const accountId = normalizeAccountId(caller.turnSourceAccountId);
  const peer = caller.turnSourceTo?.replace(/^telegram:(?:group:)?/u, "");
  const thread = String(caller.turnSourceThreadId ?? "");
  const matches = (
    target: SessionSharingTarget,
    retained: AdmittedRunOperatorAuthority | undefined,
  ) =>
    retained?.profileId === authority.profileId &&
    retained.source === authority.source &&
    target.agentId === caller.agentId &&
    target.canonicalKey === caller.sessionKey &&
    target.entry.sessionId === sessionId;
  return {
    matches,
    admitsReply(target: SessionSharingTarget, retained: AdmittedRunOperatorAuthority | undefined) {
      if (!matches(target, retained)) {
        return false;
      }
      if (wasSessionSendAdmitted(authority, target)) {
        return true;
      }
      const { entry } = target;
      // Native Telegram starts have no socket send marker. Their original host-issued
      // authority still names this group, account, and topic.
      if (
        caller.turnSourceChannel !== "telegram" ||
        caller.turnSourceLocal ||
        !authority.channelRecoverySource
      ) {
        return false;
      }
      const group = resolveAdmittedTelegramParentRoute(target.canonicalKey, entry, sessionId);
      return Boolean(
        group &&
        group.accountId === accountId &&
        entry.delivery?.kind === "external" &&
        (peer === group.groupId || peer === group.conversationId) &&
        (thread === String(entry.delivery.route.thread?.id ?? "") ||
          (!thread && peer === group.conversationId)),
      );
    },
  };
}

/** Prepare current facts through their worker owner; no stored identity becomes authority. */
export async function prepareSessionsSendFollowup(params: {
  runId: string;
  requesterTurnRunId?: string;
  withRequesterAuthority?: <T>(run: () => T) => T;
  requesterAgentId: string;
  requesterSessionKey: string;
  targetAgentId: string;
  targetSessionKey: string;
  admittedChild?: { sessionId: string; lifecycleRevision: string | undefined };
}): Promise<FollowupRequest | undefined> {
  const caller = getGatewayToolCallerIdentity();
  if (!caller) {
    return undefined;
  }
  if (
    caller.agentId !== params.requesterAgentId ||
    caller.sessionKey !== params.requesterSessionKey
  ) {
    throw new Error("Followup result requester differs from its admitted tool caller.");
  }
  const requester = captureFollowupRequester(caller);
  const captured = await captureOperatorToolGatewayContinuationContext(undefined, {
    retainRequester: true,
  });
  if (!captured) {
    throw new Error("Followup completion requires in-process caller custody.");
  }
  const facts: Awaited<ReturnType<typeof prepareSessionMutationFacts>>[] = [];
  const signal = captured.signal;
  let released = false;
  let observationReleased = false;
  let authorityReleased = true;
  let requesterAuthority: ReturnType<typeof captureRequesterFollowupAuthority>;
  let stopMembershipChanges: (() => void) | undefined;
  const releaseResources = () => {
    if (released || !observationReleased || !authorityReleased) {
      return;
    }
    released = true;
    stopMembershipChanges?.();
    for (const read of facts) {
      read.release();
    }
    captured.release();
  };
  const release = () => {
    if (observationReleased) {
      return;
    }
    observationReleased = true;
    requesterAuthority?.release();
    releaseResources();
  };
  try {
    const cfg = getRuntimeConfig();
    const client = captured.run(() => getPluginRuntimeGatewayRequestScope()?.client);
    const actor = resolveGatewayOperatorRoleActor(client ?? null);
    if (!client || !actor) {
      throw new Error("Followup has no retained original caller policy.");
    }
    const policyClient = {
      ...client,
      connect: { ...client.connect, scopes: [...(client.connect.scopes ?? [])] },
      internal: { ...client.internal, operatorRoleActor: { ...actor } },
    };
    const profile =
      actor.kind === "operator"
        ? await prepareUserProfileRoleAuthority(actor.profileId)
        : undefined;
    if (actor.kind === "operator" && (!profile || profile.profileId !== actor.profileId)) {
      throw new FollowupAccessChangedError("Followup requester profile is unavailable.");
    }
    const aliases = new Set(profile?.aliases ?? []);
    const identityId =
      client.authenticatedUserProfile?.profileId ??
      (actor.kind === "operator" ? actor.profileId : undefined);
    const memberIds = identityId ? [...new Set([identityId, ...aliases])] : [];
    const seenMembership = [false, false];
    const membershipTargets: Array<{
      agentId: string;
      sessionId: string;
      keys: ReadonlySet<string>;
      paths: ReadonlySet<string>;
    }> = [];
    let accessRevoked = false;
    for (const target of [
      {
        agentId: params.requesterAgentId,
        sessionKey: params.requesterSessionKey,
        followLifecycle: true,
      },
      { agentId: params.targetAgentId, sessionKey: params.targetSessionKey },
    ]) {
      facts.push(await prepareSessionMutationFacts({ cfg, ...target, sessionAccessOnly: true }));
      captured.assertCurrent();
    }
    const admitTargets = () => {
      let parentMatched = false;
      const currentConfig = getRuntimeConfig();
      const policy =
        actor.kind === "system"
          ? undefined
          : client.internal?.operatorRunAuthority?.readCurrentRoleFacts?.().policy;
      for (const [index, read] of facts.entries()) {
        const currentFacts = read.readCurrent(currentConfig);
        const target = currentFacts.target;
        if (!target?.entry || target.entry.archivedAt !== undefined) {
          accessRevoked = true;
          throw new FollowupAccessChangedError("Followup conversation changed.");
        }
        const { entry } = target;
        if (memberIds.length && !membershipTargets[index]) {
          const paths = [target.storePath, target.readSource?.path].filter(
            (value): value is string => value !== undefined,
          );
          membershipTargets[index] = {
            agentId: target.agentId,
            sessionId: entry.sessionId,
            keys: new Set([target.canonicalKey, target.storeKey, ...target.storeKeys]),
            paths: new Set(paths.map((value) => path.resolve(value))),
          };
        }
        if (memberIds.some((id) => currentFacts.membership.has(id))) {
          seenMembership[index] = true;
        }
        const matchesRequester =
          index === 0 && requester?.matches(target, captured.operatorAuthority);
        const sourceReply =
          actor.kind === "operator" &&
          matchesRequester &&
          requester?.admitsReply(target, captured.operatorAuthority) === true;
        const childReply =
          actor.kind === "operator" &&
          index === 1 &&
          parentMatched &&
          params.admittedChild?.sessionId === entry.sessionId &&
          params.admittedChild.lifecycleRevision === entry.lifecycleRevision &&
          entry.spawnedBy === params.requesterSessionKey &&
          (entry.parentSessionKey ?? entry.spawnedBy) === params.requesterSessionKey;
        const denied = authorizePreparedSessionMutation(
          {
            cfg: currentConfig,
            client: policyClient,
            sessionKey: read.storageTarget.canonicalKey,
            agentId: read.storageTarget.agentId,
          },
          currentFacts,
          {
            policy,
            aliases,
            retainedReply: seenMembership[index]
              ? undefined
              : sourceReply
                ? "admitted-source"
                : childReply
                  ? "owned-child"
                  : undefined,
          },
        );
        if (denied) {
          accessRevoked = true;
          throw new FollowupAccessChangedError("Followup session access was revoked.");
        }
        if (matchesRequester) {
          parentMatched = true;
        }
      }
    };
    const assertCurrent = () => {
      signal.throwIfAborted();
      if (released) {
        throw new Error("Followup completion custody was released.");
      }
      captured.assertCurrent();
      if (accessRevoked) {
        throw new FollowupAccessChangedError("Followup session access was revoked.");
      }
      if (profile && !profile.isCurrent()) {
        accessRevoked = true;
        throw new FollowupAccessChangedError("Followup requester profile is unavailable.");
      }
      admitTargets();
    };
    assertCurrent();
    if (memberIds.length) {
      stopMembershipChanges = sessionChanges.subscribeFacts((change) => {
        if (
          "all" in change ||
          !change.storePath ||
          change.facts?.kind !== "member" ||
          !memberIds.includes(change.facts.identityId)
        ) {
          return;
        }
        for (const [index, target] of membershipTargets.entries()) {
          if (
            (!change.agentId || change.agentId === target.agentId) &&
            change.facts.sessionId === target.sessionId &&
            target.keys.has(change.sessionKey) &&
            target.paths.has(path.resolve(change.storePath))
          ) {
            seenMembership[index] = true;
          }
        }
      });
    }
    const requesterSessionId = facts[0]!.readCurrent(getRuntimeConfig()).target.entry.sessionId;
    if (params.requesterTurnRunId && params.withRequesterAuthority) {
      const requesterTurnRunId = params.requesterTurnRunId;
      requesterAuthority = params.withRequesterAuthority(() =>
        captureRequesterFollowupAuthority({
          requesterTurnRunId,
          requesterAgentId: params.requesterAgentId,
          requesterSessionKey: params.requesterSessionKey,
          requesterSessionId,
          sourceSessionKey: params.targetSessionKey,
          release: () => {
            authorityReleased = true;
            releaseResources();
          },
          isCurrent: () => assertionSucceeds(assertCurrent),
        }),
      );
      authorityReleased = requesterAuthority === undefined;
    }
    return {
      runId: params.runId,
      requesterSessionKey: params.requesterSessionKey,
      requesterSessionId,
      requesterAuthority,
      requesterAgentId: params.requesterAgentId,
      targetSessionKey: params.targetSessionKey,
      targetAgentId: params.targetAgentId,
      custody: {
        signal,
        assertCurrent,
        release,
        run<T>(work: () => T): T {
          assertCurrent();
          return captured.run(work);
        },
        runWithRequester<T>(work: () => Promise<T>): Promise<T> {
          assertCurrent();
          return captured.requesterOrigin
            ? captured.runWithRequester(work, params.requesterAgentId)
            : captured.run(work);
        },
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}
