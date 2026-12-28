import { setTimeout as delay } from "node:timers/promises";
import { finiteSecondsToTimerSafeMilliseconds } from "@openclaw/normalization-core/number-coercion";
import {
  asOptionalObjectRecord,
  asOptionalRecord,
} from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  isGatewayProtocolResponseError,
  GatewayProtocolRequestTimeoutError,
} from "../../../../packages/gateway-client/src/protocol-request.js";
import { composeSessionSourceAssertion } from "../../../config/sessions/session-source-authority.js";
import type { AgentRuntimeIdentity } from "../../../gateway/agent-runtime-identity-token.js";
import { isSubagentLaunchRefusal } from "../../../gateway/agent-turn/agent-admission-refusal.js";
import { withInProcessAgentRuntimeIdentity } from "../../../gateway/in-process-agent-runtime-identity.js";
import {
  bindInProcessSessionRun,
  type PreparedSessionRun,
} from "../../../gateway/in-process-session-run.js";
import { runWithOperatorToolGatewayAuthority } from "../../../gateway/operator-tool-gateway-authority.js";
import type { GatewayContextResolver } from "../../../gateway/server-methods/types.js";
import {
  isGatewayRpcUnavailableError,
  isGatewayTransportError,
} from "../../../gateway/transport-error.js";
import type { WorkerTurnExecutionIdentity } from "../../../gateway/worker-environments/placement-turn-claim-events.js";
import { getActiveAgentRunDelegatedAuthority } from "../../../infra/agent-run-registry.js";
import { getPluginRuntimeGatewayRequestScope } from "../../../plugins/runtime/gateway-request-scope.js";
import { monotonicNow } from "../../../shared/monotonic-time.js";
import { captureRequesterOrigin, requesterCreatorProfileId } from "../../requester-origin.js";
import {
  getGatewayToolCallerIdentity,
  resolveGatewayToolOperatorSelection,
  withGatewayToolOperatorContinuation,
} from "../../tools/gateway-caller-context.js";
import { runWithGatewaySessionSpawnContext } from "../../tools/gateway-session-spawn-context.js";
import { runWithGatewaySessionSpawnParentExecutionIdentity } from "../../tools/gateway-session-spawn-execution-identity.js";
import { callGatewayTool } from "../../tools/gateway.js";
import type { SubagentLaunchAuthorization } from "./subagent-launch-authorization.js";
import { applySubagentLaunchAuthorization } from "./subagent-launch-authorization.js";
import { readSubagentGatewayExecutionIdentity } from "./subagent-spawn-execution-identity.js";
import {
  ADMIN_SCOPE,
  callGateway,
  dispatchGatewayMethodInProcess,
  hasInProcessGatewayContext,
  resolveLeastPrivilegeOperatorScopesForMethod,
} from "./subagent-spawn.runtime.js";

const DEFAULT_SUBAGENT_AGENT_GATEWAY_TIMEOUT_MS = 60_000;
const MAX_SUBAGENT_AGENT_GATEWAY_TIMEOUT_MS = 300_000;
const SUBAGENT_AGENT_RECONCILE_INTERVAL_MS = 800;
const SUBAGENT_AGENT_RECONCILE_TIMEOUT_MS = 6_400;

type SubagentGatewayResponse = Awaited<ReturnType<typeof callGateway>>;
export type SubagentGatewayRequest = Parameters<typeof callGateway>[0] & {
  params: Record<string, unknown>;
};

export function captureSubagentSpawnGatewayContext() {
  const gatewayCaller = getGatewayToolCallerIdentity();
  const gatewayScope = getPluginRuntimeGatewayRequestScope();
  const gatewayContextResolver =
    gatewayCaller?.gatewayContextResolver ??
    gatewayScope?.resolveGatewayContext ??
    gatewayScope?.context?.resolveGatewayContext;
  const selection = resolveGatewayToolOperatorSelection({ requireRequesterOrigin: true });
  const operatorAuthority =
    selection.operatorAuthority ?? gatewayScope?.client?.internal?.operatorRunAuthority;
  const requesterOrigin = selection.requesterOrigin
    ? captureRequesterOrigin({ requesterOrigin: selection.requesterOrigin })
    : undefined;
  const requester =
    gatewayCaller && requesterOrigin
      ? Object.freeze({
          agentId: gatewayCaller.agentId,
          sessionKey: gatewayCaller.sessionKey,
          requesterOrigin,
        })
      : undefined;
  return {
    gatewayContextResolver,
    operatorAuthority,
    requester,
    creatorProfileId: requesterCreatorProfileId(gatewayCaller?.requesterOrigin),
  };
}

export function bindSubagentSpawnOperatorAuthority({
  operatorAuthority,
  requester,
}: ReturnType<typeof captureSubagentSpawnGatewayContext>) {
  return <T>(run: () => T): T =>
    operatorAuthority?.participationCeiling
      ? runWithOperatorToolGatewayAuthority(
          {
            operatorRunAuthority: operatorAuthority,
            scopes: operatorAuthority.scopes,
            signal: operatorAuthority.signal ?? AbortSignal.any([]),
            assertCurrent: () => operatorAuthority.signal?.throwIfAborted(),
          },
          () =>
            withGatewayToolOperatorContinuation(
              { operatorAuthority, requesterOrigin: requester?.requesterOrigin },
              run,
            ),
        )
      : run();
}

async function dispatchSubagentGateway(
  params: SubagentGatewayRequest,
  authorization?: SubagentLaunchAuthorization,
  options?: {
    agentRunTracking?: "native_subagent";
    onDispatch?: () => () => void;
    gatewayContextResolver?: GatewayContextResolver;
    preparedLaunch?: PreparedSessionRun;
    requester?: ReturnType<typeof captureSubagentSpawnGatewayContext>["requester"];
  },
): Promise<{ response: SubagentGatewayResponse; registrationRequired: boolean }> {
  const { sessionSpawnContext, parentExecutionIdentityToken } =
    readSubagentGatewayExecutionIdentity(params) ?? {};
  const submit = <T>(send: () => Promise<T>) =>
    options?.onDispatch ? trackLaunchAttempt(options.onDispatch, send) : send();
  const authorizedParams = applySubagentLaunchAuthorization(params.params, authorization);
  const leastPrivilegeScopes = resolveLeastPrivilegeOperatorScopesForMethod(
    params.method,
    authorizedParams,
  );
  const allowModelOverride = authorization !== undefined;
  const gatewayCaller = getGatewayToolCallerIdentity();
  const gatewayContextResolver =
    options?.gatewayContextResolver ??
    gatewayCaller?.gatewayContextResolver ??
    getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext;
  const hasInProcessGateway = gatewayContextResolver !== undefined || hasInProcessGatewayContext();
  const needsOutOfProcessModelOverrideAuth = allowModelOverride && !hasInProcessGateway;
  const scopes =
    params.scopes ??
    (leastPrivilegeScopes.includes(ADMIN_SCOPE) || needsOutOfProcessModelOverrideAuth
      ? [ADMIN_SCOPE]
      : undefined);
  const request = {
    ...params,
    params: authorizedParams,
    ...(scopes != null ? { scopes } : {}),
  };
  if (hasInProcessGateway) {
    const requestParams =
      request.method === "agent" && options?.preparedLaunch
        ? bindInProcessSessionRun(request.params, options.preparedLaunch)
        : request.params;
    const isChildRunLaunch = request.method === "agent";
    const forceSyntheticClient = isChildRunLaunch || scopes != null;
    const dispatch = async (workerIdentity?: WorkerTurnExecutionIdentity) => {
      const assertDispatchCurrent = workerIdentity
        ? composeSessionSourceAssertion([
            request.assertDispatchCurrent,
            workerIdentity.receiptAuthority,
          ])
        : request.assertDispatchCurrent;
      assertDispatchCurrent?.();
      const operationalRunInstance = gatewayCaller?.workerTurnClaim
        ? workerIdentity?.operationalRunInstance
        : gatewayCaller?.operationalRunInstance;
      const activeAuthority = operationalRunInstance
        ? (workerIdentity?.delegatedAuthority ??
          getActiveAgentRunDelegatedAuthority(operationalRunInstance))
        : undefined;
      const participantLaunch =
        isChildRunLaunch && gatewayCaller?.operatorAuthority?.participationCeiling;
      const agentRuntimeIdentity: AgentRuntimeIdentity | undefined =
        (sessionSpawnContext || participantLaunch) &&
        gatewayCaller &&
        operationalRunInstance &&
        activeAuthority
          ? {
              kind: "agentRuntime",
              agentId: workerIdentity?.agentId ?? gatewayCaller.agentId,
              sessionKey: workerIdentity?.sessionKey ?? gatewayCaller.sessionKey,
              operationalRunInstance,
              delegatedAuthority: workerIdentity
                ? { kind: "worker", ...activeAuthority, turnClaim: workerIdentity.turnClaim }
                : { kind: "local", ...activeAuthority },
              ...(parentExecutionIdentityToken
                ? { executionIdentity: parentExecutionIdentityToken }
                : {}),
              sessionSpawnContext,
            }
          : undefined;
      const requester = workerIdentity
        ? workerIdentity.requesterOrigin
          ? {
              agentId: workerIdentity.agentId,
              sessionKey: workerIdentity.sessionKey,
              requesterOrigin: workerIdentity.requesterOrigin,
            }
          : undefined
        : options?.requester;
      return await submit(() =>
        dispatchGatewayMethodInProcess(
          request.method,
          requestParams,
          withInProcessAgentRuntimeIdentity(
            {
              expectFinal: request.expectFinal,
              sessionMutationCommitGuard: assertDispatchCurrent,
              ...(isChildRunLaunch && requester
                ? { agentToolCaller: { ...requester, assertCurrent: assertDispatchCurrent } }
                : {}),
              ...(allowModelOverride ? { allowSyntheticModelOverride: true } : {}),
              ...(options?.agentRunTracking ? { agentRunTracking: options.agentRunTracking } : {}),
              ...(gatewayContextResolver ? { resolveGatewayContext: gatewayContextResolver } : {}),
              ...(forceSyntheticClient ? { forceSyntheticClient: true } : {}),
              ...(typeof request.timeoutMs === "number" ? { timeoutMs: request.timeoutMs } : {}),
              ...(scopes != null ? { syntheticScopes: scopes } : {}),
            },
            agentRuntimeIdentity,
          ),
        ),
      );
    };
    const workerCapability = gatewayCaller?.workerTurnExecutionIdentityCapability;
    const response = workerCapability
      ? await workerCapability.run(async (identity) => {
          if (
            gatewayCaller.agentId !== identity.agentId ||
            gatewayCaller.sessionKey !== identity.sessionKey ||
            gatewayCaller.operationalRunInstance !== identity.operationalRunInstance ||
            gatewayCaller.executionIdentityToken !== identity.executionIdentityToken ||
            gatewayCaller.workerTurnClaim !== identity.turnClaim ||
            (isChildRunLaunch && parentExecutionIdentityToken !== identity.executionIdentityToken)
          ) {
            throw new Error("worker child admission identity changed");
          }
          return await dispatch(identity);
        })
      : await dispatch();
    return { response, registrationRequired: true };
  }
  if (request.method === "agent" && options?.requester) {
    throw new Error("Requester provenance requires trusted in-process Gateway dispatch.");
  }
  const dispatchAgentRequest = (timeoutMs?: number | null) => {
    request.assertDispatchCurrent?.();
    return submit(() =>
      sessionSpawnContext && gatewayCaller?.operationalRunInstance
        ? runWithGatewaySessionSpawnContext(sessionSpawnContext, () =>
            runWithGatewaySessionSpawnParentExecutionIdentity(parentExecutionIdentityToken, () =>
              callGatewayTool(
                request.method,
                typeof timeoutMs === "number" ? { timeoutMs } : {},
                request.params,
                {
                  expectFinal: request.expectFinal,
                  scopes,
                  requireAgentRuntimeIdentity: true,
                  ...(request.assertDispatchCurrent
                    ? {
                        dispatchAuthority: {
                          version: 2,
                          kind: "source-bound",
                          assertCurrent: request.assertDispatchCurrent,
                        },
                      }
                    : {}),
                },
              ),
            ),
          )
        : callGateway(typeof timeoutMs === "number" ? { ...request, timeoutMs } : request),
    );
  };
  const response =
    request.method === "agent"
      ? await reconcileSubagentAgentDispatch(dispatchAgentRequest, request.timeoutMs)
      : await dispatchAgentRequest(request.timeoutMs);
  return { response, registrationRequired: false };
}

async function reconcileSubagentAgentDispatch(
  dispatch: (timeoutMs?: number | null) => Promise<SubagentGatewayResponse>,
  timeoutMs?: number | null,
): Promise<SubagentGatewayResponse> {
  try {
    return await dispatch(timeoutMs);
  } catch (error) {
    if (!isGatewayRpcUnavailableError(error)) {
      throw error;
    }
    const deadline = monotonicNow() + SUBAGENT_AGENT_RECONCILE_TIMEOUT_MS;
    while (true) {
      const remainingMs = deadline - monotonicNow();
      if (remainingMs <= 0) {
        throw error;
      }
      const response = await dispatch(Math.min(SUBAGENT_AGENT_RECONCILE_INTERVAL_MS, remainingMs));
      const replay = asOptionalRecord(response);
      if (
        replay?.admissionPending !== true &&
        (replay?.status === "accepted" || replay?.status === "in_flight") &&
        readGatewayRunId(response)
      ) {
        return response;
      }
      if (replay?.admissionPending !== true) {
        throw new Error(
          `Gateway found no active subagent run (status: ${String(replay?.status)}). Retry the spawn.`,
          { cause: error },
        );
      }
      await delay(
        Math.min(SUBAGENT_AGENT_RECONCILE_INTERVAL_MS, Math.max(0, deadline - monotonicNow())),
      );
    }
  }
}

export async function callSubagentGateway(
  params: SubagentGatewayRequest,
  authorization?: SubagentLaunchAuthorization,
): Promise<SubagentGatewayResponse> {
  return (
    await dispatchSubagentGateway(params, authorization, captureSubagentSpawnGatewayContext())
  ).response;
}

export async function trackLaunchAttempt<T>(
  onDispatch: () => () => void,
  send: () => Promise<T>,
): Promise<T> {
  const restorePriorAttempt = onDispatch();
  try {
    return await send();
  } catch (error) {
    if (confirmedSubagentNonStart(error)) {
      restorePriorAttempt();
    }
    throw error;
  }
}

export function confirmedSubagentNonStart(error: unknown) {
  if (isGatewayTransportError(error)) {
    return error.requestDispatched === false;
  }
  if (error instanceof GatewayProtocolRequestTimeoutError) {
    return !error.requestSent;
  }
  return (
    isGatewayProtocolResponseError(error) &&
    error.responsePayload == null &&
    (error.gatewayCode === "FORBIDDEN" ||
      error.gatewayCode === "INVALID_REQUEST" ||
      isSubagentLaunchRefusal(error))
  );
}

export async function callNativeSubagentGateway(
  params: SubagentGatewayRequest,
  options?: {
    onDispatch?: () => () => void;
    authorization?: SubagentLaunchAuthorization;
    gatewayContextResolver?: GatewayContextResolver;
    preparedLaunch?: PreparedSessionRun;
    requester?: ReturnType<typeof captureSubagentSpawnGatewayContext>["requester"];
  },
) {
  return await dispatchSubagentGateway(params, options?.authorization, {
    ...options,
    agentRunTracking: "native_subagent",
    requester: options?.requester,
  });
}

export function readGatewayRunId(
  response: Awaited<ReturnType<typeof callGateway>>,
): string | undefined {
  return normalizeOptionalString(asOptionalObjectRecord(response)?.runId);
}

export function resolveSubagentAgentGatewayTimeoutMs(runTimeoutSeconds: number): number {
  const runTimeoutMs =
    finiteSecondsToTimerSafeMilliseconds(runTimeoutSeconds, { floorSeconds: true }) ?? 0;
  if (runTimeoutMs <= 0) {
    return DEFAULT_SUBAGENT_AGENT_GATEWAY_TIMEOUT_MS;
  }
  return Math.min(
    MAX_SUBAGENT_AGENT_GATEWAY_TIMEOUT_MS,
    Math.max(DEFAULT_SUBAGENT_AGENT_GATEWAY_TIMEOUT_MS, runTimeoutMs + 5_000),
  );
}
