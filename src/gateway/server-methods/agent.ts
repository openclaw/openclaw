import {
  ErrorCodes,
  errorShape,
  validateAgentWaitParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { resolveSubagentChildAuthority } from "../../agents/subagents/registry/subagent-child-owner-match.js";
import { SUBAGENT_ENDED_REASON_GATEWAY_RESTART } from "../../agents/subagents/registry/subagent-lifecycle-events.js";
import { isSameSubagentRunOwner } from "../../agents/subagents/registry/subagent-run-generation.js";
import { isSameSessionOccurrence } from "../../config/sessions/session-archive-undo.js";
import { getAgentRunLifecycleGeneration } from "../../infra/agent-run-registry.js";
import { buildRunUserTurnIdempotencyKey } from "../../sessions/user-turn-transcript.metadata.js";
import { createLazyPromise } from "../../shared/lazy-promise.js";
import { captureAgentJobSession } from "../agent-turn/agent-job.js";
import { prepareExactAgentTurnWait } from "../agent-turn/agent-wait.js";
import type { AgentJobSession } from "../agent-turn/types.js";
import { resolvePluginSessionOwnershipError } from "../session-plugin-ownership.js";
import { getSessionRowProjection } from "../session-row-projection-access.js";
import {
  isGatewayAdmin,
  withSessionSharingTarget,
  type SessionSharingTarget,
} from "../session-sharing-policy.js";
import {
  prepareProjectedSessionSharing,
  prepareSessionSharingProfiles,
} from "../session-sharing-read.js";
import { createLazyCoreHandlers } from "./lazy-core-handlers.js";
import type { GatewayClient, GatewayRequestContext, GatewayRequestHandlers } from "./types.js";
import { assertValidParams } from "./validation.js";

export function createAgentWaitReadAccess(
  context: GatewayRequestContext,
  gatewayClient: GatewayClient | null,
  pluginOwnerId?: string,
) {
  let profiles: ReturnType<typeof prepareSessionSharingProfiles> | undefined;
  const readsRunSession = async (
    run: Readonly<AgentJobSession> | undefined,
    publish?: (target: SessionSharingTarget) => void,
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
          (pluginOwnerId &&
            resolvePluginSessionOwnershipError({
              action: "recover",
              key: run.sessionKey,
              entry: target.entry,
              pluginOwnerId,
            })) ||
          !currentSharing.canReadTarget(target)
        ) {
          return false;
        }
        publish?.(target);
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
  const readRestartError = async (runId: string, lifecycleGeneration: string) => {
    const { subagentRuns } =
      await import("../../agents/subagents/registry/subagent-registry-memory.js");
    const child = subagentRuns.get(runId.trim());
    if (
      !pluginOwnerId ||
      !child ||
      child.execution.startedByPluginId !== pluginOwnerId ||
      child.endedReason !== SUBAGENT_ENDED_REASON_GATEWAY_RESTART
    ) {
      return undefined;
    }
    const { status, startedAt, endedAt, outcome } = child.execution;
    const owner = resolveSubagentChildAuthority(child);
    if (
      status !== "terminal" ||
      outcome?.status !== "error" ||
      endedAt === undefined ||
      !Number.isFinite(endedAt) ||
      owner.status !== "verified"
    ) {
      return undefined;
    }
    const session = {
      lifecycleGeneration,
      sessionKey: child.childSessionKey,
      sessionId: owner.sessionIdentity.sessionId,
      agentId: owner.childAgentId,
    };
    let storePath: string | undefined;
    await readsRunSession(session, (target) => {
      if (isSameSessionOccurrence(target.entry, owner.sessionIdentity)) {
        storePath = target.storePath;
      }
    });
    if (!storePath) {
      return undefined;
    }
    const { hasRegisteredRunInput } =
      await import("../../config/sessions/session-pending-input-source.js");
    const launched = await hasRegisteredRunInput(
      { ...session, storePath },
      buildRunUserTurnIdempotencyKey(runId),
      {
        runId: child.runId,
        lifecycleRevision: owner.sessionIdentity.lifecycleRevision,
        createdAt: child.createdAt,
        endedAt,
      },
    );
    if (
      launched &&
      isSameSubagentRunOwner(subagentRuns.get(child.runId), child) &&
      lifecycleGeneration === getAgentRunLifecycleGeneration()
    ) {
      return { status: outcome.status, error: outcome.error, startedAt, endedAt, session };
    }
    return undefined;
  };
  return { readsRunSession, canReadRun, readRestartError };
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
  const { readsRunSession, canReadRun } = createAgentWaitReadAccess(context, gatewayClient);
  const observation = await prepared.wait((runId, lifecycleGeneration) =>
    getSessionRowProjection(context)
      ?.readRestoredCompletion(runId)
      ?.then(async (entry) => {
        const session = entry && captureAgentJobSession({ ...entry, lifecycleGeneration });
        if (!session || !(await canReadRun(session, { restored: true }))) {
          return undefined;
        }
        return {
          status: "ok" as const,
          startedAt: entry.startedAt,
          endedAt: entry.endedAt,
          session,
        };
      }),
  );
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
