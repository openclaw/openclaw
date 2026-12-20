import { Value } from "typebox/value";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import {
  SessionsProcessesBackgroundParamsSchema,
  SessionsProcessesListParamsSchema,
  SessionsProcessesStopParamsSchema,
  type SessionsProcessesListResult,
  type SessionsProcessesStopResult,
} from "../../../packages/gateway-protocol/src/schema/session-processes.js";
import { OPENCLAW_AGENT_RUNTIME_ID } from "../../agents/agent-runtime-id.js";
import {
  readBackgroundProcesses,
  stopBackgroundProcess,
} from "../../agents/bash-process-observation.js";
import type { WorkerProcessOperation } from "../../worker/worker-process-observation.js";
import { authorizeOperatorScopesForMethod } from "../method-scopes.js";
import {
  SessionMutationAuthorizationChangedError,
  sessionMutationForbiddenError,
} from "../session-mutation-authorization-error.js";
import { resolveRequestedSessionAgentId } from "../session-request-agent.js";
import { withReadySessionRows, type SessionRowReadView } from "../session-row-prepared-read.js";
import { prepareProjectedSessionPresentation } from "../session-row-presentation.js";
import { requireSessionRowProjection } from "../session-row-projection-access.js";
import type { MaterializedRow } from "../session-row-projection-record.js";
import { resolveSessionMutationAuthorizationAsync } from "../session-sharing-authorization-async.js";
import { resolveSessionStoreKey } from "../session-store-key.js";
import { resolveWorkerPlacementSessionRuntimeAsync } from "../worker-environments/placement-session-runtime.js";
import { respondError } from "./response.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers } from "./types.js";

const requestSchemas = {
  list: SessionsProcessesListParamsSchema,
  stop: SessionsProcessesStopParamsSchema,
  background: SessionsProcessesBackgroundParamsSchema,
};

async function observeProcesses(
  options: GatewayRequestHandlerOptions,
  action: keyof typeof requestSchemas,
) {
  const { params, context, client, respond } = options;
  if (!Value.Check(requestSchemas[action], params)) {
    respondError(respond, ErrorCodes.INVALID_REQUEST, "Invalid session process request");
    return;
  }
  const input = { ...params };
  const authority = readGatewayRequestMutationAuthority(options);
  const projection = requireSessionRowProjection(context);
  const queries = (cfg: ReturnType<typeof context.getRuntimeConfig>) => {
    const agent = resolveRequestedSessionAgentId(
      cfg,
      input.key,
      input.agentId,
      action === "list" ? "read" : "write",
    );
    if (!agent.ok) {
      throw new SessionMutationAuthorizationChangedError(agent.error);
    }
    return [{ key: input.key, agentId: agent.agentId }];
  };
  const select = (read: SessionRowReadView, captured?: MaterializedRow) => {
    authority.assertCurrent();
    options.sessionMutationAuthorization?.assertCurrent();
    options.sessionAccessAuthority?.assertCurrent();
    const query = queries(read.state.cfg)[0]!;
    const presentation = prepareProjectedSessionPresentation(read, client);
    const denied = presentation.authorizeDescription(query);
    if (denied) {
      throw new SessionMutationAuthorizationChangedError(denied);
    }
    const row = read.describe(query, captured);
    if (
      !row ||
      !presentation.sharing.canReadTarget(presentation.target(query)!) ||
      (captured &&
        (row.entry.sessionId !== captured.entry.sessionId ||
          row.entry.lifecycleRevision !== captured.entry.lifecycleRevision ||
          row.key !== captured.key ||
          row.agentId !== captured.agentId ||
          row.storeTarget.storePath !== captured.storeTarget.storePath))
    ) {
      throw sessionMutationForbiddenError(
        "Session process access changed; refresh the conversation.",
      );
    }
    return row;
  };
  const selected = await withReadySessionRows(projection, queries, select);
  const sessionId = selected.entry.sessionId;
  if ("sessionId" in input && input.sessionId !== sessionId) {
    respondError(
      respond,
      ErrorCodes.INVALID_REQUEST,
      "The chat has changed. Refresh it and try again.",
    );
    return;
  }
  const operation: WorkerProcessOperation =
    "processId" in input
      ? { action: "stop", processId: input.processId, instanceId: input.instanceId }
      : { action: "list" };
  const placement = await context.workerSessionPlacementService?.prepareRuntimeRefresh?.(sessionId);
  const assertCurrent = () => {
    select(projection, selected);
    placement?.assertCurrent();
  };
  let releaseStopAuthorization: (() => void) | undefined;
  try {
    assertCurrent();
    const owner = placement?.placement;
    if (placement?.move) {
      throw new Error("Session execution is moving; retry after the move completes.");
    }
    // An active remote-exec turn keeps its workspace result pending while it runs; its
    // background processes live in the Gateway registry, so list and stop stay available.
    const gatewayOwnsProcesses = owner?.state === "active" && owner.executionMode === "remote-exec";
    if (placement?.pendingResult && !gatewayOwnsProcesses) {
      throw new Error(
        "The worker's workspace result is pending. Retry after it is saved or recovered.",
      );
    }
    const canonicalKey = resolveSessionStoreKey({
      cfg: context.getRuntimeConfig(),
      sessionKey: selected.key,
      storeAgentId: selected.agentId,
    });
    const scope = {
      scopeKeys: [canonicalKey, selected.key, sessionId],
      agentId: selected.agentId,
    };
    if (
      owner &&
      owner.state !== "local" &&
      owner.state !== "reclaimed" &&
      (owner.state !== "active" ||
        owner.executionMode !== "remote-exec" ||
        (action !== "background" &&
          readBackgroundProcesses(scope).processes.length === 0 &&
          (await resolveWorkerPlacementSessionRuntimeAsync({
            cfg: context.getRuntimeConfig(),
            entry: selected.entry,
            agentId: selected.agentId,
            sessionKey: selected.key,
            assertCurrent,
          })) !== OPENCLAW_AGENT_RUNTIME_ID))
    ) {
      throw new Error(
        "This session's remote process owner is unavailable. Reconnect its worker and retry.",
      );
    }
    if ("runId" in input) {
      const { backgroundBashChatCommand } = await import("../../auto-reply/reply/bash-command.js");
      assertCurrent();
      const requested = backgroundBashChatCommand({
        sessionKey: selected.key,
        agentId: selected.agentId,
        sessionId,
        runId: input.runId,
      });
      respond(true, { requested });
      return;
    }
    let result: SessionsProcessesListResult | SessionsProcessesStopResult =
      operation.action === "list"
        ? { sessionId, ...readBackgroundProcesses(scope) }
        : stopBackgroundProcess(scope, operation);
    const stopParams = { key: selected.key, agentId: selected.agentId };
    const stopScope = authorizeOperatorScopesForMethod(
      "sessions.processes.stop",
      client?.connect.scopes ?? [],
      stopParams,
    );
    const stopAuthorization =
      "processes" in result && client && stopScope.allowed
        ? await resolveSessionMutationAuthorizationAsync({
            client,
            method: "sessions.processes.stop",
            requestParams: stopParams,
            context,
            sessionScope: stopScope.sessionScope,
            sessionRowRead: projection,
            assertInvocationCurrent: assertCurrent,
          })
        : undefined;
    releaseStopAuthorization = stopAuthorization?.authorization?.release;
    await withReadySessionRows(projection, queries, () => {
      assertCurrent();
      if (
        "processes" in result !== (action === "list") ||
        ("sessionId" in result && result.sessionId !== sessionId)
      ) {
        throw new Error("Worker returned an invalid process observation; reconnect and retry.");
      }
      if ("processes" in result) {
        stopAuthorization?.authorization?.assertCurrent();
        const canStop = Boolean(stopAuthorization && !stopAuthorization.error);
        result = {
          ...result,
          processes: result.processes.map((row) => ({ ...row, canStop: row.canStop && canStop })),
        };
      }
      respond(true, result);
    });
  } finally {
    releaseStopAuthorization?.();
    placement?.release();
  }
}

const handler =
  (action: keyof typeof requestSchemas) => async (options: GatewayRequestHandlerOptions) => {
    try {
      await observeProcesses(options, action);
    } catch (error) {
      if (error instanceof SessionMutationAuthorizationChangedError) {
        throw error;
      }
      options.respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.UNAVAILABLE,
          error instanceof Error
            ? error.message
            : "Process observation unavailable; retry shortly.",
        ),
      );
    }
  };
export const sessionProcessHandlers: GatewayRequestHandlers = {
  "sessions.processes.list": handler("list"),
  "sessions.processes.stop": handler("stop"),
  "sessions.processes.background": handler("background"),
};
