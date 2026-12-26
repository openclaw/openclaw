import { Value } from "typebox/value";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import {
  SessionsProcessesListParamsSchema,
  SessionsProcessesStopParamsSchema,
  type SessionsProcessesListResult,
  type SessionsProcessesStopResult,
} from "../../../packages/gateway-protocol/src/schema/session-processes.js";
import { OPENCLAW_AGENT_RUNTIME_ID } from "../../agents/agent-runtime-id.js";
import {
  listAutomationRunScopeKeys,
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

async function observeProcesses(options: GatewayRequestHandlerOptions, stop: boolean) {
  const { params, context, client, respond } = options;
  const input = stop
    ? Value.Check(SessionsProcessesStopParamsSchema, params)
      ? { ...params }
      : undefined
    : Value.Check(SessionsProcessesListParamsSchema, params)
      ? { ...params }
      : undefined;
  if (!input) {
    respondError(respond, ErrorCodes.INVALID_REQUEST, "Invalid session process request");
    return;
  }
  const authority = readGatewayRequestMutationAuthority(options);
  const projection = requireSessionRowProjection(context);
  const queries = (cfg: ReturnType<typeof context.getRuntimeConfig>) => {
    const agent = resolveRequestedSessionAgentId(
      cfg,
      input.key,
      input.agentId,
      stop ? "write" : "read",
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
      "Session changed; refresh the process list before stopping a process.",
    );
    return;
  }
  const operation: WorkerProcessOperation =
    "processId" in input
      ? { action: "stop", processId: input.processId, instanceId: input.instanceId }
      : { action: "list" };
  const canonicalKey = resolveSessionStoreKey({
    cfg: context.getRuntimeConfig(),
    sessionKey: selected.key,
    storeAgentId: selected.agentId,
  });
  const runKeys = listAutomationRunScopeKeys(
    canonicalKey,
    operation.action === "stop" ? operation.processId : undefined,
  );
  const placement = await context.workerSessionPlacementService?.prepareRuntimeRefresh?.(sessionId);
  const assertCurrent = () => {
    select(projection, selected);
    placement?.assertCurrent();
  };
  const runQueries = (cfg: ReturnType<typeof context.getRuntimeConfig>) => [
    ...queries(cfg),
    ...runKeys.map((key) => ({ key, agentId: selected.agentId })),
  ];
  const readRuns = (read: SessionRowReadView) => {
    const presentation = prepareProjectedSessionPresentation(read, client);
    const runs = runKeys.map((key) => ({
      key,
      target: presentation.target({ key, agentId: selected.agentId }),
    }));
    return {
      readable: runs
        .filter(({ target }) => !target || presentation.sharing.canReadTarget(target))
        .map(({ key }) => key),
      recorded: new Set(runs.filter(({ target }) => target).map(({ key }) => key)),
    };
  };
  type StopAuthorization = Awaited<ReturnType<typeof resolveSessionMutationAuthorizationAsync>>;
  const stopAuthorizations = new Map<string, StopAuthorization>();
  const authorizeStop = async (key: string) => {
    const requestParams = { key, agentId: selected.agentId };
    const stopScope = authorizeOperatorScopesForMethod(
      "sessions.processes.stop",
      client?.connect.scopes ?? [],
      requestParams,
    );
    if (client && stopScope.allowed) {
      stopAuthorizations.set(
        key,
        await resolveSessionMutationAuthorizationAsync({
          client,
          method: "sessions.processes.stop",
          requestParams,
          context,
          sessionScope: stopScope.sessionScope,
          sessionRowRead: projection,
          assertInvocationCurrent: assertCurrent,
        }),
      );
    }
  };
  const canStop = (key: string) => {
    const authorization = stopAuthorizations.get(key);
    authorization?.authorization?.assertCurrent();
    return Boolean(authorization && !authorization.error);
  };
  try {
    const runs = runKeys.length
      ? await withReadySessionRows(projection, runQueries, readRuns)
      : readRuns(projection);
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
    const scopeWithRuns = (keys: readonly string[]) => ({
      scopeKeys: [canonicalKey, selected.key, sessionId, ...keys],
      agentId: selected.agentId,
    });
    if (
      owner &&
      owner.state !== "local" &&
      owner.state !== "reclaimed" &&
      (owner.state !== "active" ||
        owner.executionMode !== "remote-exec" ||
        (readBackgroundProcesses(scopeWithRuns(runs.readable)).processes.length === 0 &&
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
    const recordedRuns = runs.readable.filter((key) => runs.recorded.has(key));
    for (const key of [...(stop ? [] : [selected.key]), ...recordedRuns]) {
      await authorizeStop(key);
    }
    await withReadySessionRows(projection, runQueries, (read) => {
      assertCurrent();
      const { readable, recorded } = readRuns(read);
      const baseCanStop = stop || canStop(selected.key);
      const mayStop = (key: string) => baseCanStop && (!recorded.has(key) || canStop(key));
      const result: SessionsProcessesListResult | SessionsProcessesStopResult =
        operation.action === "list"
          ? {
              sessionId,
              ...readBackgroundProcesses(scopeWithRuns(readable), mayStop),
            }
          : stopBackgroundProcess(scopeWithRuns(readable.filter(mayStop)), operation);
      respond(true, result);
    });
  } finally {
    for (const { authorization } of stopAuthorizations.values()) {
      authorization?.release?.();
    }
    placement?.release();
  }
}

const handler = (stop: boolean) => async (options: GatewayRequestHandlerOptions) => {
  try {
    await observeProcesses(options, stop);
  } catch (error) {
    if (error instanceof SessionMutationAuthorizationChangedError) {
      throw error;
    }
    options.respond(
      false,
      undefined,
      errorShape(
        ErrorCodes.UNAVAILABLE,
        error instanceof Error ? error.message : "Process observation unavailable; retry shortly.",
      ),
    );
  }
};
export const sessionProcessHandlers: GatewayRequestHandlers = {
  "sessions.processes.list": handler(false),
  "sessions.processes.stop": handler(true),
};
