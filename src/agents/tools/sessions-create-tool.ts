import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readAdmittedUnlinkedChannelRequester } from "../../auto-reply/requester-profile.js";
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
import { asUserRefusal, captureOrchestratorGrant } from "./session-orchestrator-grant.js";
import {
  OrchestratorSessionsCreateToolSchema,
  SessionsCreateToolSchema,
} from "./sessions-create-tool-schema.js";
import type { SessionsSpawnToolOptions } from "./sessions-spawn-options.js";
import { createSessionsSpawnTool } from "./sessions-spawn-tool.js";
import { summarizeVisibleSessionSpawnError } from "./sessions-spawn-visible-cleanup.js";

function sessionCreated(sessionKey: unknown, created: Record<string, unknown>) {
  return jsonResult({
    sessionKey,
    sessionId: created.sessionId,
    runStarted: created.runStarted,
    ...(created.runId ? { runId: created.runId } : {}),
    ...(created.runError ? { runError: summarizeVisibleSessionSpawnError(created.runError) } : {}),
  });
}

export function createSessionsCreateTool(opts?: SessionsSpawnToolOptions): AnyAgentTool {
  const spawn = createSessionsSpawnTool({ ...opts, independent: true });
  const agentId = opts?.requesterAgentIdOverride;
  const gateway = agentId ? getInProcessGatewayToolContext() : undefined;
  const orchestrator = agentId && gateway?.isSessionOrchestrator?.(agentId);
  const grant =
    orchestrator && gateway && opts ? captureOrchestratorGrant(opts, gateway) : undefined;
  return {
    label: "New session",
    name: "sessions_create",
    description: orchestrator
      ? `${spawn.description} When the owner asks directly from a top-level chat they created themselves and you omit user, the worker starts at the top level with its own permissions instead of inheriting yours. Set asUser to false to give it your own limits instead.`
      : spawn.description,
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
      if (asUser ?? (params.user === undefined && grant?.isEligibleInput())) {
        const run = caller?.operationalRunInstance;
        if (!grant || !opts || !run || !grant.matchesCaller(caller) || params.user !== undefined) {
          return jsonResult({ status: "forbidden", error: asUserRefusal });
        }
        const assertActive = grant.commitGuard(run.runId, signal);
        const created = await runWithAgentToolSourceExecutionScope(assertActive, () =>
          callInProcessGatewayToolWithCreation(
            "sessions.create",
            {
              idempotencyKey: sha256Hex(JSON.stringify([run.instanceId, toolCallId])),
              agentId: params.agentId ?? grant.agentId,
              ...(params.label ? { label: params.label } : {}),
              ...(params.group ? { category: params.group } : {}),
              ...(params.model ? { model: params.model } : {}),
              ...(params.cwd ? { cwd: params.cwd } : {}),
              ...(message ? { message } : {}),
            },
            {
              via: "operator",
              actor: { type: "human", source: "profile", id: grant.profileId },
              requesterSessionKey: opts.agentSessionKey,
              ...(message && { workerSource: grant.workerSource }),
              applyAgentPermissionDefault: true,
            },
            { requesterCommitGuard: assertActive },
          ),
        );
        return sessionCreated(created.key, created);
      }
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
