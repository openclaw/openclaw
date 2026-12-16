import { setTimeout as delay } from "node:timers/promises";
import { finiteSecondsToTimerSafeMilliseconds } from "@openclaw/normalization-core/number-coercion";
import {
  asOptionalObjectRecord,
  asOptionalRecord,
} from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { composeSessionSourceAssertion } from "../../../config/sessions/session-source-authority.js";
import type { AgentRuntimeIdentity } from "../../../gateway/agent-runtime-identity-token.js";
import { withInProcessAgentRuntimeIdentity } from "../../../gateway/in-process-agent-runtime-identity.js";
import {
  bindInProcessSessionRun,
  type PreparedSessionRun,
} from "../../../gateway/in-process-session-run.js";
import { runWithOperatorToolGatewayAuthority } from "../../../gateway/operator-tool-gateway-authority.js";
import type { GatewayContextResolver } from "../../../gateway/server-methods/types.js";
import { isGatewayRpcUnavailableError } from "../../../gateway/transport-error.js";
import type { WorkerTurnExecutionIdentity } from "../../../gateway/worker-environments/placement-turn-claim-events.js";
import { getActiveAgentRunDelegatedAuthority } from "../../../infra/agent-run-registry.js";
import { getPluginRuntimeGatewayRequestScope } from "../../../plugins/runtime/gateway-request-scope.js";
import { monotonicNow } from "../../../shared/monotonic-time.js";
import {
  claimActiveContinuationEffect,
  completeActiveContinuationEffect,
  recordActiveContinuationTimeoutBarrier,
} from "../../../state/continuation-turn-context.js";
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

/** Captures the request's Gateway binding and operator owner before spawn preparation awaits. */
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
    // Personal-tool selection changes authority, not who caused this delegation.
    creatorProfileId: requesterCreatorProfileId(gatewayCaller?.requesterOrigin),
  };
}

/** Keep the derived source on initial registration and delayed child dispatch alike. */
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
    gatewayContextResolver?: GatewayContextResolver;
    preparedLaunch?: PreparedSessionRun;
    requester?: ReturnType<typeof captureSubagentSpawnGatewayContext>["requester"];
  },
): Promise<{ response: SubagentGatewayResponse; registrationRequired: boolean }> {
  const { sessionSpawnContext, parentExecutionIdentityToken } =
    readSubagentGatewayExecutionIdentity(params) ?? {};
  // Subagent lifecycle requires methods spanning multiple scope tiers
  // (sessions.delete → admin, agent → write). When each call
  // independently negotiates least-privilege scopes the first connection pairs
  // at a lower tier and every subsequent higher-tier call triggers a
  // scope-upgrade handshake that headless gateway-client connections cannot
  // complete interactively, causing close(1008) "pairing required".
  //
  // Only admin-requiring calls are pinned to ADMIN_SCOPE; other methods (e.g.
  // "agent" -> write) keep their least-privilege scope. Apply the trusted
  // launch authorization before resolving the request's required scope.
  const authorizedParams = applySubagentLaunchAuthorization(params.params, authorization);
  const leastPrivilegeScopes = resolveLeastPrivilegeOperatorScopesForMethod(
    params.method,
    authorizedParams,
  );
  const allowModelOverride = authorization !== undefined;
  const gatewayCaller = getGatewayToolCallerIdentity();
  const continuationClaim =
    params.method === "agent"
      ? claimActiveContinuationEffect({
          effectKind: "child_spawn",
          conflictScopeKey: `subagent:${typeof params.params.sessionKey === "string" ? params.params.sessionKey : ""}`,
          payload: {
            method: params.method,
            sessionKey: params.params.sessionKey,
            idempotencyKey: params.params.idempotencyKey,
          },
          routeHint: {
            agentId: options?.requester?.agentId ?? gatewayCaller?.agentId,
            sessionKey: options?.requester?.sessionKey ?? gatewayCaller?.sessionKey,
          },
        })
      : undefined;
  try {
    return await dispatchSubagentGatewayAdmitted({
      params,
      authorization,
      options,
      sessionSpawnContext,
      parentExecutionIdentityToken,
      authorizedParams,
      leastPrivilegeScopes,
      allowModelOverride,
      gatewayCaller,
    }).then((result) => {
      completeActiveContinuationEffect(continuationClaim, "confirmed_succeeded");
      return result;
    });
  } catch (err) {
    recordActiveContinuationTimeoutBarrier(continuationClaim);
    throw err;
  }
}

async function dispatchSubagentGatewayAdmitted({
  params,
  authorization: _authorization,
  options,
  sessionSpawnContext,
  parentExecutionIdentityToken,
  authorizedParams,
  leastPrivilegeScopes,
  allowModelOverride,
  gatewayCaller,
}: {
  params: SubagentGatewayRequest;
  authorization?: SubagentLaunchAuthorization;
  options?: {
    agentRunTracking?: "native_subagent";
    gatewayContextResolver?: GatewayContextResolver;
    preparedLaunch?: PreparedSessionRun;
    requester?: ReturnType<typeof captureSubagentSpawnGatewayContext>["requester"];
  };
  sessionSpawnContext: ReturnType<typeof readSubagentGatewayExecutionIdentity> extends infer R
    ? R extends { sessionSpawnContext?: infer S }
      ? S
      : undefined
    : undefined;
  parentExecutionIdentityToken: ReturnType<
    typeof readSubagentGatewayExecutionIdentity
  > extends infer R
    ? R extends { parentExecutionIdentityToken?: infer P }
      ? P
      : undefined
    : undefined;
  authorizedParams: Record<string, unknown>;
  leastPrivilegeScopes: ReturnType<typeof resolveLeastPrivilegeOperatorScopesForMethod>;
  allowModelOverride: boolean;
  gatewayCaller: ReturnType<typeof getGatewayToolCallerIdentity>;
}): Promise<{ response: SubagentGatewayResponse; registrationRequired: boolean }> {
  const gatewayContextResolver =
    options?.gatewayContextResolver ??
    gatewayCaller?.gatewayContextResolver ??
    getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext;
  // A closed owner still requires in-process rejection, never a new socket route.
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
    // Spawn is already running in the gateway process for channel/tool calls.
    // Direct dispatch avoids self-connecting over WS while the same event loop is busy.
    // Agent launches are host-owned even when the parent request came from CLI/HTTP.
    // Reusing that external identity makes collector preflight treat the launch as spoofed.
    const isChildRunLaunch = request.method === "agent";
    const forceSyntheticClient = isChildRunLaunch || scopes != null;
    const dispatch = async (workerIdentity?: WorkerTurnExecutionIdentity) => {
      // Cleanup can lose its worker claim while awaiting a session lifecycle drain.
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
      // A participant child needs its verified parent run even when audit lineage is disabled.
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
      return await dispatchGatewayMethodInProcess(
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
    return sessionSpawnContext && gatewayCaller?.operationalRunInstance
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
      : callGateway(typeof timeoutMs === "number" ? { ...request, timeoutMs } : request);
  };
  // Only agent launches have an idempotency key backed by authoritative Gateway state.
  // Other methods must not repeat after a transport-ambiguous failure.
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
    // The reconcile budget is in-process only (never serialized or reported across
    // processes), so anchor it to the monotonic clock. A wall-clock step (NTP sync)
    // between iterations must not stretch the Gateway RPC timeout or the delay, nor
    // prematurely kill a healthy reconciliation by shrinking remainingMs below zero.
    const deadline = monotonicNow() + SUBAGENT_AGENT_RECONCILE_TIMEOUT_MS;
    while (true) {
      const remainingMs = deadline - monotonicNow();
      if (remainingMs <= 0) {
        throw error;
      }
      // Only an explicit provisional replay gets another attempt. Transport failures
      // and Gateway rejections remain terminal, so an unreachable Gateway pays at
      // most one short reconciliation call instead of a second launch timeout.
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

export async function callNativeSubagentGateway(
  params: SubagentGatewayRequest,
  options?: {
    authorization?: SubagentLaunchAuthorization;
    gatewayContextResolver?: GatewayContextResolver;
    preparedLaunch?: PreparedSessionRun;
    requester?: ReturnType<typeof captureSubagentSpawnGatewayContext>["requester"];
  },
) {
  // Only direct dispatch carries host facts. Standalone calls without those facts
  // retain the Gateway CLI's best-effort run tracking.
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
