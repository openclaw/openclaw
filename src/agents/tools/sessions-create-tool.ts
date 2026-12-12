import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readAdmittedUnlinkedChannelRequester } from "../../auto-reply/requester-profile.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import { operatorRefusalText } from "../../gateway/operator-refusal.js";
import type { GatewayRequestContext } from "../../gateway/server-methods/types.js";
import { hasSteeredReplyInput } from "../../sessions/session-controller.original-reply.js";
import { getRpcSourceForGateway } from "../../sessions/session-controller.rpc-sources.js";
import { captureSessionTarget } from "../../sessions/session-controller.target.js";
import { runWithAgentToolSourceExecutionScope } from "../agent-tool-source-execution-guard.js";
import {
  jsonResult,
  readToolStringParam,
  ToolAuthorizationError,
  ToolInputError,
  type AnyAgentTool,
} from "./common.js";
import { getGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import {
  callInProcessGatewayToolWithCreation,
  getInProcessGatewayToolContext,
} from "./in-process-gateway.js";
import {
  OrchestratorSessionsCreateToolSchema,
  SessionsCreateToolSchema,
} from "./sessions-create-tool-schema.js";
import type { SessionsSpawnToolOptions } from "./sessions-spawn-options.js";
import { createSessionsSpawnTool } from "./sessions-spawn-tool.js";
import { summarizeVisibleSessionSpawnError } from "./sessions-spawn-visible-cleanup.js";

const asUserRefusal = operatorRefusalText("session-owner-required", "start a session as you");

function sessionCreated(sessionKey: unknown, created: Record<string, unknown>) {
  return jsonResult({
    sessionKey,
    sessionId: created.sessionId,
    runStarted: created.runStarted,
    ...(created.runId ? { runId: created.runId } : {}),
    ...(created.runError ? { runError: summarizeVisibleSessionSpawnError(created.runError) } : {}),
  });
}

function captureSessionCreationGrant(
  opts: SessionsSpawnToolOptions,
  gateway: GatewayRequestContext,
) {
  const agentId = opts.requesterAgentIdOverride;
  const sessionKey = opts.agentSessionKey;
  if (
    !agentId ||
    !sessionKey ||
    !opts.requesterTurnRunId ||
    !opts.expectedParentSessionId ||
    opts.sandboxed ||
    opts.requesterIsSubagent
  ) {
    return undefined;
  }
  const config = opts.config ?? gateway.getRuntimeConfig();
  const target = captureSessionTarget({
    agentId,
    sessionKey,
    storeScope: resolveSessionStorePathCore(config.session?.store, { agentId }),
  });
  const sourceForRun = (runId: string) =>
    getRpcSourceForGateway(runId, gateway.resolveGatewayContext, target);
  const source = sourceForRun(opts.requesterTurnRunId);
  const grant = source?.adapter.createSessionsAsUser;
  const operatorSource = source?.adapter.admittedOperatorAuthority?.source;
  if (!source || !grant || !operatorSource) {
    return undefined;
  }
  const isOriginalInput = () => {
    const claim = source.input.claim;
    return Boolean(
      claim?.inputs.length === 1 && claim.operation && !hasSteeredReplyInput(claim.operation),
    );
  };
  return {
    agentId,
    isOriginalInput,
    profileId: grant.profileId,
    operatorSource,
    commitGuard: (runId: string, signal?: AbortSignal) =>
      composeSessionSourceAssertion([grant.assertCurrent, opts.assertActive], (check) => {
        signal?.throwIfAborted();
        opts.signal?.throwIfAborted();
        check();
        if (
          gateway.resolveGatewayContext?.() !== gateway ||
          !gateway.isSessionOrchestrator?.(agentId) ||
          sourceForRun(runId) !== source ||
          !isOriginalInput()
        ) {
          throw new ToolAuthorizationError(asUserRefusal);
        }
      }),
  };
}

export function createSessionsCreateTool(opts?: SessionsSpawnToolOptions): AnyAgentTool {
  const spawn = createSessionsSpawnTool({ ...opts, independent: true });
  const agentId = opts?.requesterAgentIdOverride;
  const gateway = agentId ? getInProcessGatewayToolContext() : undefined;
  const orchestrator = agentId && gateway?.isSessionOrchestrator?.(agentId);
  const grant =
    orchestrator && gateway && opts ? captureSessionCreationGrant(opts, gateway) : undefined;
  return {
    label: "New session",
    name: "sessions_create",
    description: orchestrator
      ? "On a direct request from the owner in their own chat, start a top-level session as that owner by default. The worker uses its own permissions. Otherwise this chat's limits apply. Supply message to start work or omit it for an idle session. Use the returned sessionKey for follow-ups."
      : "Create a persistent visible session only for user-requested independent sessions, tasks, or standalone recurring automations. Ordinary helper delegation and unrequested follow-ups do not authorize creation. For standalone recurring automation, create an idle named session, then schedule against its returned sessionKey. Omit message for idle; supply it to start work. Inherits this conversation's sandbox, tool, and permission limits; not a supervised child or transcript fork. Returns sessionKey, sessionId, runStarted and, when available, runId or runError. Startup failure leaves the session available. No child completion event or yield expectation.",
    parameters: orchestrator ? OrchestratorSessionsCreateToolSchema : SessionsCreateToolSchema,
    prepareArguments(args) {
      if (!grant && asOptionalRecord(args)?.asUser === true) {
        throw new ToolAuthorizationError(asUserRefusal);
      }
      return args;
    },
    execute: async (toolCallId, rawArgs, signal) => {
      const params = asOptionalRecord(rawArgs);
      if (!params) {
        throw new ToolInputError("sessions_create requires an object");
      }
      const unknown = Object.keys(params).filter(
        (key) => !Object.hasOwn(OrchestratorSessionsCreateToolSchema.properties, key),
      );
      if (unknown.length) {
        throw new ToolInputError("sessions_create does not accept: " + unknown.join(", "));
      }
      // Spawn treats non-string destination values as absent; reject them like sessions.create.
      for (const key of ["label", "agentId", "cwd", "group", "model"]) {
        if (params[key] !== undefined) {
          readToolStringParam(params, key, { required: true });
        }
      }
      const { message: _message, asUser, ...destination } = params;
      if (asUser !== undefined && typeof asUser !== "boolean") {
        throw new ToolInputError("asUser must be a boolean");
      }
      const message =
        params.message === undefined
          ? undefined
          : readToolStringParam(params, "message", { required: true, trim: false });
      if (message !== undefined && !message.trim()) {
        throw new ToolInputError("message must not be blank");
      }
      const caller = getGatewayToolCallerIdentity();
      if (asUser ?? (params.user === undefined && grant?.isOriginalInput())) {
        const run = caller?.operationalRunInstance;
        if (
          !grant ||
          !opts ||
          !run ||
          caller?.agentId !== grant.agentId ||
          caller.sessionKey !== opts.agentSessionKey ||
          !caller.operatorAuthority?.grant.owner ||
          caller.operatorAuthority.source !== grant.operatorSource ||
          caller.operatorAuthority.profileId !== grant.profileId ||
          caller.operatorAuthority.participationCeiling ||
          caller.personalToolUser !== undefined ||
          params.user !== undefined
        ) {
          return jsonResult({ status: "forbidden", error: asUserRefusal });
        }
        const assertActive = grant.commitGuard(run.runId, signal);
        const created = await runWithAgentToolSourceExecutionScope(assertActive, () =>
          callInProcessGatewayToolWithCreation(
            "sessions.create",
            {
              idempotencyKey: sha256Hex(JSON.stringify([run.instanceId, toolCallId])),
              agentId: params.agentId ?? caller.agentId,
              ...(params.label ? { label: params.label } : {}),
              ...(params.group ? { category: params.group } : {}),
              ...(params.model ? { model: params.model } : {}),
              ...(params.cwd ? { cwd: params.cwd } : {}),
              ...(message ? { message } : {}),
            },
            {
              via: "operator",
              actor: { type: "human", source: "profile", id: grant.profileId },
              requesterSessionKey: caller.sessionKey,
            },
            { requesterCommitGuard: assertActive },
          ),
        );
        return sessionCreated(created.key, created);
      }
      // An unlinked source has no person to select. Ignore only this stray model selector,
      // never a linked participant refusal or a missing/revoked requester context.
      const unlinkedRequester = readAdmittedUnlinkedChannelRequester(
        caller?.operationalRunInstance,
      );
      if (
        readToolStringParam(params, "user") !== undefined &&
        !caller?.operatorAuthority &&
        unlinkedRequester
      ) {
        unlinkedRequester();
        delete destination.user;
      }
      const result = await spawn.execute(
        toolCallId,
        { ...destination, visible: true, ...(message !== undefined ? { task: message } : {}) },
        signal,
      );
      const created = asOptionalRecord(result.details);
      if (created?.status !== "created") {
        return result;
      }
      return sessionCreated(created.childSessionKey, created);
    },
  };
}
