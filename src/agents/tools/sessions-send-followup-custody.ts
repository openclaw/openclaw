import { getRuntimeConfig } from "../../config/config.js";
import { resolveGatewayOperatorRoleActor } from "../../gateway/operator-role-policy.js";
import { captureOperatorToolGatewayContinuationContext } from "../../gateway/server-plugin-in-process-dispatch.js";
import { authorizePreparedSessionMutation } from "../../gateway/session-sharing-policy.js";
import { prepareSessionMutationFacts } from "../../gateway/session-sharing-preparation.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { prepareUserProfileRoleAuthority } from "../../state/user-channel-identity-operations.js";
import { getGatewayToolCallerIdentity } from "./gateway-caller-context.js";

class FollowupAccessChangedError extends Error {}

export async function prepareSessionsSendFollowup(params: {
  requesterAgentId: string;
  requesterSessionKey: string;
  targetAgentId: string;
  targetSessionKey: string;
}) {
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
  const captured = await captureOperatorToolGatewayContinuationContext(undefined, {
    retainRequester: true,
  });
  if (!captured) {
    throw new Error("Followup completion requires in-process caller custody.");
  }
  const facts: Awaited<ReturnType<typeof prepareSessionMutationFacts>>[] = [];
  const signal = captured.signal;
  let released = false;
  const release = () => {
    if (released) {
      return;
    }
    released = true;
    for (const read of facts) {
      read.release();
    }
    captured.release();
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
    const assertCurrent = () => {
      signal.throwIfAborted();
      if (released) {
        throw new Error("Followup completion custody was released.");
      }
      captured.assertCurrent();
      for (const read of facts) {
        const current = read.readCurrent(getRuntimeConfig()).target;
        if (!current?.entry || current.entry.archivedAt !== undefined) {
          throw new FollowupAccessChangedError("Followup conversation changed.");
        }
      }
    };
    const admitTargets = () => {
      const currentConfig = getRuntimeConfig();
      for (const read of facts) {
        const currentFacts = read.readCurrent(currentConfig);
        const denied = authorizePreparedSessionMutation(
          {
            cfg: currentConfig,
            client: policyClient,
            sessionKey: read.storageTarget.canonicalKey,
            agentId: read.storageTarget.agentId,
          },
          currentFacts,
          {
            policy:
              actor.kind === "system"
                ? undefined
                : client.internal?.operatorRunAuthority?.readCurrentRoleFacts?.().policy,
            aliases: new Set(profile?.aliases ?? []),
          },
        );
        if (denied) {
          throw new FollowupAccessChangedError("Followup session access was revoked.");
        }
      }
    };
    admitTargets();
    assertCurrent();
    return {
      assertCurrent,
      assertStillAllowed: () => {
        assertCurrent();
        admitTargets();
      },
      release,
      runWithRequester<T>(work: () => Promise<T>): Promise<T> {
        assertCurrent();
        return captured.requesterOrigin
          ? captured.runWithRequester(work, params.requesterAgentId)
          : captured.run(work);
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}
