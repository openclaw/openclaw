import {
  ErrorCodes,
  errorShape,
  validateAgentWaitParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { getAgentRunLifecycleGeneration } from "../../infra/agent-run-registry.js";
import { createLazyPromise } from "../../shared/lazy-promise.js";
import { prepareExactAgentTurnWait } from "../agent-turn/agent-wait.js";
import type { AgentJobSession } from "../agent-turn/types.js";
import { isGatewayAdmin, withSessionSharingTarget } from "../session-sharing-policy.js";
import {
  prepareProjectedSessionSharing,
  prepareSessionSharingProfiles,
} from "../session-sharing-read.js";
import { createLazyCoreHandlers } from "./lazy-core-handlers.js";
import type { GatewayClient, GatewayRequestContext, GatewayRequestHandlers } from "./types.js";
import { assertValidParams } from "./validation.js";

export function createAgentWaitSessionAccess(
  context: GatewayRequestContext,
  gatewayClient: GatewayClient | null,
) {
  let profiles: ReturnType<typeof prepareSessionSharingProfiles> | undefined;
  // The caller can read the run's session as it was when the run ended: the same session row
  // (not a replacement at the same key) and the session read check that history uses.
  const readsRunSession = async (
    run: Readonly<AgentJobSession> | undefined,
    publish?: () => void,
    owner?: { pluginId: string; lifecycleRevision?: string },
  ) => {
    if (!run?.sessionKey) {
      return false;
    }
    const preparedProfiles = await (profiles ??= prepareSessionSharingProfiles(gatewayClient));
    return withSessionSharingTarget(
      { cfg: context.getRuntimeConfig(), sessionKey: run.sessionKey, agentId: run.agentId },
      ({ target, members, assertCurrent }) => {
        assertCurrent();
        const currentSharing = prepareProjectedSessionSharing({
          cfg: context.getRuntimeConfig(),
          client: gatewayClient,
          profiles: preparedProfiles,
          isMember: (_target, id) => members.some((member) => member.identityId === id),
        });
        if (
          !target ||
          run.lifecycleGeneration !== getAgentRunLifecycleGeneration() ||
          (run.sessionId !== undefined && target.entry.sessionId !== run.sessionId) ||
          // A live launch also has an exact execution owner in an ordinary session.
          (owner &&
            (target.entry.pluginOwnerId !== undefined || !run.subagentRunOwner) &&
            target.entry.pluginOwnerId !== owner.pluginId) ||
          (owner?.lifecycleRevision &&
            target.entry.lifecycleRevision !== owner.lifecycleRevision) ||
          !currentSharing.canReadTarget(target)
        ) {
          return false;
        }
        publish?.();
        return true;
      },
    );
  };
  const canReadRun = async (
    run: Readonly<AgentJobSession> | undefined,
    options: { restored?: boolean; publish?: () => void },
  ) => {
    if (!gatewayClient?.authenticatedUserProfile || isGatewayAdmin(gatewayClient)) {
      options.publish?.();
      return true;
    }
    const preparedProfiles = await (profiles ??= prepareSessionSharingProfiles(gatewayClient));
    const sharing = prepareProjectedSessionSharing({
      client: gatewayClient,
      cfg: context.getRuntimeConfig(),
      profiles: preparedProfiles,
      isMember: () => false,
    });
    if (!options.restored && sharing.sessionCap !== "none" && sharing.sessionCap !== "invited") {
      options.publish?.();
      return true;
    }
    return readsRunSession(run, options.publish);
  };
  return { readsRunSession, canReadRun };
}

export const agentWaitHandler: GatewayRequestHandlers["agent.wait"] = async ({
  params,
  respond,
  context,
  client,
}) => {
  if (!assertValidParams(params, validateAgentWaitParams, "agent.wait", respond)) {
    return;
  }
  const gatewayClient = client ?? null;
  const prepared = prepareExactAgentTurnWait(context, params);
  const { readsRunSession, canReadRun } = createAgentWaitSessionAccess(context, gatewayClient);
  const observation = await prepared.wait((session) => canReadRun(session, { restored: true }));
  const full = observation.result;
  // A completed run's `payloads` are session content. Callers admitted above by run id keep the
  // status and the capped reply preview; the payloads need the session read. An omitted
  // (undefined) field is absent on the wire.
  const result =
    !("payloads" in full) ||
    full.payloads === undefined ||
    !gatewayClient ||
    (await readsRunSession(observation.session))
      ? full
      : { ...full, payloads: undefined };
  if (!(await canReadRun(observation.session, { publish: () => respond(true, result) }))) {
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "agent run was not found"));
  }
};

export const agentHandlers: GatewayRequestHandlers = {
  // Resolve the actual run handler before dispatch rechecks caller authority.
  ...createLazyCoreHandlers({
    methods: ["agent"],
    loadHandlers: createLazyPromise(
      async () => ({
        agent: (await import("./agent-run-handler.js")).agentRunHandler,
      }),
      { cacheRejections: true },
    ),
  }),
  "agent.wait": agentWaitHandler,
};
