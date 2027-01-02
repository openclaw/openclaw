import { AsyncLocalStorage } from "node:async_hooks";
import { bindGroupThreadToolReply } from "../../auto-reply/group-thread-context.js";
import {
  captureExternalSessionCommitGuard,
  composePreparedOnlySessionSource,
  composeSessionSourceAssertion,
  type SessionSourceAssertion,
} from "../../config/sessions/session-source-authority.js";
import {
  readScheduledRequesterCeiling,
  readScheduledRequesterProfileId,
} from "../../cron/execution-context-registry.js";
import { createCronMutationCompletion } from "../../cron/mutation-completion.js";
import type { AgentRuntimeIdentity } from "../../gateway/agent-runtime-identity-token.js";
import type { CallGatewayOptions } from "../../gateway/call.js";
import { withInProcessAgentRuntimeIdentity } from "../../gateway/in-process-agent-runtime-identity.js";
import { readInProcessSessionDeliveryGeneration } from "../../gateway/in-process-session-delivery.js";
import {
  bindInProcessSubagentResume,
  readInProcessSubagentResume,
} from "../../gateway/in-process-subagent-resume.js";
import { retainInternalApprovalCommitGuard } from "../../gateway/internal-approval-authority.js";
import { resolveLeastPrivilegeOperatorScopesForMethod } from "../../gateway/method-scopes.js";
import { readOperatorToolGatewayAuthority } from "../../gateway/operator-tool-gateway-authority.js";
import type {
  GatewayAgentRunTaskOwner,
  GatewayContextResolver,
  GatewayRequestContext,
  TrustedAgentToolCaller,
} from "../../gateway/server-methods/types.js";
import {
  captureOperatorToolGatewayContinuationContext,
  dispatchGatewayMethodInProcess,
  getInProcessGatewayRequestContext,
  runWithOperatorToolGatewayCleanupContext,
  runWithOperatorToolGatewayContinuationContext,
} from "../../gateway/server-plugin-in-process-dispatch.js";
import type { TrustedSessionCreation } from "../../gateway/session-creation-provenance.js";
import { bindSessionSendDeliveryContext } from "../../gateway/session-send-delivery.js";
import {
  isGatewayWorkerApprovalMethod,
  isHostPluginApprovalMethod,
} from "../../infra/approval-gateway-runtime-methods.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayContextResolver,
} from "../../plugins/runtime/gateway-request-scope.js";
import { readQuestionDispatchCapability } from "../harness/host-private-capabilities.js";
import type { ReplyExpectation } from "../reply-completion.js";
import { requesterCreatorProfileId } from "../requester-origin.js";
import {
  getGatewayToolCallerIdentity,
  resolveGatewayToolOperatorSelection,
  withoutGatewayToolCallerIdentity,
} from "./gateway-caller-context.js";
import { runWithGatewaySessionSpawnContext } from "./gateway-session-spawn-context.js";
import { callGatewayTool } from "./gateway.js";

type InProcessGatewayCallOptions = {
  scopes?: CallGatewayOptions["scopes"];
  onExecution?: (execution: Promise<void>) => void;
  resolveGatewayContext?: GatewayContextResolver;
  sessionMutationCommitGuard?: () => void;
  signal?: AbortSignal;
  timeoutMs?: number | null;
  requesterCommitGuard?: () => void;
};

export type InProcessGatewayCaller = <T = Record<string, unknown>>(
  method: string,
  params: Record<string, unknown>,
  options?: InProcessGatewayCallOptions,
) => Promise<T>;

type AgentToolGatewayRequest = Pick<
  CallGatewayOptions,
  | "assertDispatchCurrent"
  | "prepareDispatchCurrent"
  | "config"
  | "expectFinal"
  | "method"
  | "onAccepted"
  | "onSignalAbort"
  | "params"
  | "sharedStateMode"
  | "signal"
  | "scopes"
  | "timeoutMs"
> & {
  replyExpectation?: ReplyExpectation;
  agentRunTracking?: GatewayAgentRunTaskOwner;
  agentToolCaller?: TrustedAgentToolCaller;
  sessionCreation?: TrustedSessionCreation;
  exactReload?: string;
  sessionMutationCommitGuard?: () => void;
};

const agentToolGatewayRuntimeIdentities = new WeakMap<object, AgentRuntimeIdentity>();

export function withAgentToolGatewayRuntimeIdentity<T extends object>(
  request: T,
  identity: AgentRuntimeIdentity | undefined,
): T {
  if (!identity) {
    return request;
  }
  const carried = { ...request };
  agentToolGatewayRuntimeIdentities.set(carried, identity);
  return bindInProcessSubagentResume(carried, readInProcessSubagentResume(request));
}

export type AgentToolGatewayRequestCaller = <T = Record<string, unknown>>(
  request: AgentToolGatewayRequest,
) => Promise<T>;

const DEFAULT_IN_PROCESS_GATEWAY_REQUEST_TIMEOUT_MS = 10_000;

function callerGatewayContextResolver(
  explicit?: GatewayContextResolver,
): GatewayContextResolver | undefined {
  return explicit ?? getGatewayToolCallerIdentity()?.gatewayContextResolver;
}

export function runWithGatewayToolCleanupContext<T>(
  run: () => T,
  explicitResolver?: GatewayContextResolver,
): T {
  const resolveGatewayContext = callerGatewayContextResolver(explicitResolver);
  return withoutGatewayToolCallerIdentity(() =>
    runWithOperatorToolGatewayCleanupContext(() =>
      resolveGatewayContext
        ? withPluginRuntimeGatewayContextResolver(resolveGatewayContext, run)
        : run(),
    ),
  );
}

export async function runWithGatewayToolContinuationContext<T>(
  run: () => Promise<T>,
  options?: { retainRequester?: true; agentId?: string },
): Promise<T> {
  const resolveGatewayContext = callerGatewayContextResolver();
  if (options?.retainRequester) {
    const preparation = captureOperatorToolGatewayContinuationContext(undefined, {
      retainRequester: true,
    });
    if (preparation) {
      const captured = await preparation;
      try {
        return await captured.runWithRequester(run, options.agentId);
      } finally {
        captured.release();
      }
    }
  }
  return runWithOperatorToolGatewayContinuationContext(
    () =>
      withoutGatewayToolCallerIdentity(() =>
        resolveGatewayContext
          ? withPluginRuntimeGatewayContextResolver(resolveGatewayContext, run)
          : run(),
      ),
    options?.agentId,
  );
}

function bindInProcessGatewayContext(
  method: string,
  resolveGatewayContext: GatewayContextResolver,
): { assertCurrent: () => void; resolve: GatewayContextResolver } {
  const admittedContext = resolveGatewayContext();
  if (!admittedContext) {
    throw new Error(`Gateway instance unavailable for ${method}`);
  }
  const assertCurrent = () => {
    if (resolveGatewayContext() !== admittedContext) {
      throw new Error(`Gateway instance unavailable for ${method}`);
    }
  };
  return {
    assertCurrent,
    resolve: () => {
      assertCurrent();
      return admittedContext;
    },
  };
}

async function runBoundInProcessGatewayCall<T>(
  boundGateway: ReturnType<typeof bindInProcessGatewayContext> | undefined,
  run: (resolveGatewayContext?: GatewayContextResolver) => Promise<T>,
  assertCallerCurrent?: () => void,
): Promise<T> {
  boundGateway?.assertCurrent();
  assertCallerCurrent?.();
  return await run(boundGateway?.resolve);
}

export function hasInProcessGatewayToolContext(): boolean {
  return Boolean(getInProcessGatewayRequestContext(callerGatewayContextResolver()));
}

export function hasGatewayToolRoutingContext(): boolean {
  const resolver =
    callerGatewayContextResolver() ?? getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext;
  const context = getInProcessGatewayRequestContext(resolver);
  return context?.localEmbedded !== true && Boolean(resolver || context);
}

export function getInProcessGatewayToolContext(
  explicitResolver?: GatewayContextResolver,
): GatewayRequestContext | undefined {
  return getInProcessGatewayRequestContext(callerGatewayContextResolver(explicitResolver));
}

async function callAgentToolGatewayRequestBound<T>(
  request: AgentToolGatewayRequest,
  resolveGatewayContext: GatewayContextResolver | undefined,
  runtimeIdentity: AgentRuntimeIdentity | undefined,
  callerSource: SessionSourceAssertion | undefined,
  forceTransport = false,
  forwardAbortSignal = true,
  positional?: {
    sessionCreation?: TrustedSessionCreation;
    onExecution?: (execution: Promise<void>) => void;
    fallback: (
      scopes: ReturnType<typeof resolveLeastPrivilegeOperatorScopesForMethod>,
    ) => Promise<T>;
  },
): Promise<T> {
  const method = request.method;
  const sessionCreation = request.sessionCreation ?? positional?.sessionCreation;
  const assertDispatchCurrent = request.assertDispatchCurrent;
  const completion = positional ? undefined : createCronMutationCompletion(method);
  const assertCurrent =
    callerSource || assertDispatchCurrent || ((!forwardAbortSignal || completion) && request.signal)
      ? composeSessionSourceAssertion([callerSource, assertDispatchCurrent], (assertSources) => {
          assertSources();
          if (!forwardAbortSignal || completion) {
            request.signal?.throwIfAborted();
          }
        })
      : undefined;
  assertCurrent?.();
  const boundGateway = resolveGatewayContext
    ? bindInProcessGatewayContext(method, resolveGatewayContext)
    : undefined;
  const scopes =
    request.scopes ?? resolveLeastPrivilegeOperatorScopesForMethod(method, request.params);
  if (forceTransport || !getInProcessGatewayRequestContext(boundGateway?.resolve)) {
    if (request.agentToolCaller?.requesterOrigin) {
      throw new Error("Requester provenance requires trusted in-process Gateway dispatch.");
    }
    if (boundGateway && !forceTransport) {
      throw new Error(`Gateway instance unavailable for ${method}`);
    }
    if (getGatewayToolCallerIdentity()?.operatorAuthority || readOperatorToolGatewayAuthority()) {
      throw new Error("operator run authority requires its admitted Gateway");
    }
    if (request.sessionCreation) {
      throw new Error("Trusted session creation requires its admitted in-process Gateway.");
    }
    if (positional) {
      return await runBoundInProcessGatewayCall(
        boundGateway,
        () => positional.fallback(scopes),
        assertCurrent,
      );
    }
    if (request.sessionMutationCommitGuard || request.exactReload) {
      throw new Error("Guarded session control requires its admitted in-process Gateway.");
    }
    if (readInProcessSessionDeliveryGeneration(request.params)) {
      throw new Error("Session-bound delivery requires its admitted in-process Gateway.");
    }
    if (readInProcessSubagentResume(request)) {
      throw new Error("Task resume requires trusted in-process Gateway dispatch.");
    }
    if (runtimeIdentity) {
      throw new Error("trusted agent runtime identity requires in-process Gateway dispatch");
    }
    const { callGateway } = await import("../../gateway/call.js");
    const {
      agentRunTracking: _agentRunTracking,
      agentToolCaller: _agentToolCaller,
      sessionCreation: _sessionCreation,
      sessionMutationCommitGuard: _sessionMutationCommitGuard,
      replyExpectation: _replyExpectation,
      ...wireRequest
    } = request;
    return await runBoundInProcessGatewayCall(
      boundGateway,
      async () => {
        try {
          return await callGateway<T>({
            ...wireRequest,
            method,
            assertDispatchCurrent:
              readQuestionDispatchCapability(request.assertDispatchCurrent)
                ?.assertCompatibilityCurrent ?? request.assertDispatchCurrent,
          });
        } finally {
          if (completion && forwardAbortSignal) {
            request.signal?.throwIfAborted();
          }
        }
      },
      assertCurrent,
    );
  }
  const syntheticScopeMode: "minimum" | "exact" =
    request.scopes === undefined ? "minimum" : "exact";
  const timeoutMs =
    request.timeoutMs === null
      ? undefined
      : (request.timeoutMs ?? DEFAULT_IN_PROCESS_GATEWAY_REQUEST_TIMEOUT_MS);
  const transfersCreatedInput =
    method === "sessions.create" &&
    (sessionCreation?.via === "spawn" ||
      (sessionCreation?.via === "operator" &&
        sessionCreation.requesterSessionKey === request.agentToolCaller?.sessionKey)) &&
    request.agentToolCaller !== undefined;
  let assertMutationCurrent =
    assertCurrent && !transfersCreatedInput
      ? composeSessionSourceAssertion([
          assertCurrent,
          captureExternalSessionCommitGuard(request.sessionMutationCommitGuard),
        ])
      : captureExternalSessionCommitGuard(request.sessionMutationCommitGuard);
  if (
    isGatewayWorkerApprovalMethod(method) &&
    !request.sessionMutationCommitGuard &&
    !assertDispatchCurrent
  ) {
    assertMutationCurrent = retainInternalApprovalCommitGuard(
      composeSessionSourceAssertion([assertMutationCurrent]),
    );
  }
  const dispatchOptions = {
    prepareDispatchCurrent: request.prepareDispatchCurrent,
    ...(request.replyExpectation ? { replyExpectation: request.replyExpectation } : {}),
    forceSyntheticClient: true,
    operatorRoleActor: { kind: "system" as const },
    ...(isHostPluginApprovalMethod(method) && runtimeIdentity?.approvalOwnerPluginId
      ? { allowHostPluginApprovalRequest: true }
      : {}),
    ...(request.agentRunTracking ? { agentRunTracking: request.agentRunTracking } : {}),
    ...(request.agentToolCaller ? { agentToolCaller: request.agentToolCaller } : {}),
    ...(sessionCreation ? { sessionCreation } : {}),
    ...(positional?.onExecution ? { onExecution: positional.onExecution } : {}),
    syntheticScopes: scopes,
    syntheticScopeMode,
    ...(request.expectFinal !== undefined ? { expectFinal: request.expectFinal } : {}),
    ...(request.onAccepted ? { onAccepted: request.onAccepted } : {}),
    ...(request.onSignalAbort
      ? {
          onSignalAbort: () =>
            runWithGatewayToolCleanupContext(
              () =>
                request.onSignalAbort?.((cleanupMethod, params, options) =>
                  callAgentToolGatewayRequestBound(
                    { method: cleanupMethod, params, ...options },
                    boundGateway?.resolve ?? resolveGatewayContext,
                    undefined,
                    undefined,
                  ),
                ),
              boundGateway?.resolve ?? resolveGatewayContext,
            ),
        }
      : {}),
    ...(request.signal && forwardAbortSignal && !completion ? { signal: request.signal } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(boundGateway ? { resolveGatewayContext: boundGateway.resolve } : {}),
    ...(request.exactReload ? { exactReload: request.exactReload } : {}),
    ...(assertMutationCurrent ? { sessionMutationCommitGuard: assertMutationCurrent } : {}),
  };
  return await runBoundInProcessGatewayCall(
    boundGateway,
    async () => {
      const dispatch = () =>
        dispatchGatewayMethodInProcess<T>(
          method,
          (request.params ?? {}) as Record<string, unknown>,
          bindInProcessSubagentResume(
            withInProcessAgentRuntimeIdentity(dispatchOptions, runtimeIdentity),
            readInProcessSubagentResume(request),
          ),
        );
      if (!completion) {
        return await dispatch();
      }
      try {
        return await completion.run(dispatch);
      } finally {
        if (!completion.isCommitted()) {
          request.signal?.throwIfAborted();
        }
      }
    },
    assertCurrent,
  );
}

export function bindAgentToolGatewayRequest(options?: {
  resolveGatewayContext?: GatewayContextResolver;
  hostedOnly?: boolean;
  forwardAbortSignal?: boolean;
}): AgentToolGatewayRequestCaller {
  const scope = getPluginRuntimeGatewayRequestScope();
  const resolver =
    callerGatewayContextResolver(options?.resolveGatewayContext) ?? scope?.resolveGatewayContext;
  const admitted = getInProcessGatewayRequestContext(resolver);
  const resolveGatewayContext = resolver
    ? () => (resolver() === admitted ? admitted : undefined)
    : admitted
      ? () => admitted
      : undefined;
  const assertCallerCurrent = composePreparedOnlySessionSource(getGatewayToolCallerIdentity());
  const runInCallerContext = AsyncLocalStorage.snapshot();
  return async <T>(request: AgentToolGatewayRequest): Promise<T> =>
    await runInCallerContext(
      bindSessionSendDeliveryContext(
        bindGroupThreadToolReply(() =>
          callAgentToolGatewayRequestBound<T>(
            request,
            resolveGatewayContext,
            agentToolGatewayRuntimeIdentities.get(request),
            assertCallerCurrent,
            (!resolver && !admitted) ||
              (options?.hostedOnly === true && admitted?.localEmbedded === true),
            options?.forwardAbortSignal,
          ),
        ),
      ),
    );
}

export const callAgentToolGatewayRequest: AgentToolGatewayRequestCaller = async <T>(
  request: AgentToolGatewayRequest,
): Promise<T> => await bindAgentToolGatewayRequest()<T>(request);

async function callInProcessGatewayToolBound<T>(
  method: string,
  params: Record<string, unknown>,
  options: InProcessGatewayCallOptions & {
    sessionCreation?: TrustedSessionCreation;
  },
): Promise<T> {
  const caller = getGatewayToolCallerIdentity();
  const assertCallerCurrent = composePreparedOnlySessionSource(caller);
  const agentToolCaller =
    (options.sessionCreation?.via === "spawn" || options.sessionCreation?.via === "operator") &&
    caller &&
    assertCallerCurrent
      ? {
          agentId: caller.agentId,
          sessionKey: caller.sessionKey,
          executionIdentityToken: caller.executionIdentityToken,
          requesterOrigin: resolveGatewayToolOperatorSelection({ requireRequesterOrigin: true })
            .requesterOrigin,
          assertCurrent: options.requesterCommitGuard
            ? () => {
                assertCallerCurrent();
                options.requesterCommitGuard?.();
              }
            : assertCallerCurrent,
        }
      : undefined;
  return await callAgentToolGatewayRequestBound<T>(
    {
      method,
      params,
      scopes: options.scopes,
      agentToolCaller,
      sessionMutationCommitGuard: options.sessionMutationCommitGuard,
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? null,
    },
    callerGatewayContextResolver(options.resolveGatewayContext),
    undefined,
    assertCallerCurrent,
    false,
    true,
    {
      sessionCreation: options.sessionCreation,
      onExecution: options.onExecution,
      fallback: async (scopes) => {
        const creation = options.sessionCreation;
        if (creation?.via === "operator") {
          throw new Error("Creating sessions as the user requires the live in-process Gateway.");
        }
        if (creation?.childSessionPublication) {
          throw new Error("Automatic public work sessions require the live in-process Gateway.");
        }
        const gatewayOptions = options.timeoutMs == null ? {} : { timeoutMs: options.timeoutMs };
        const dispatch = (requireAgentRuntimeIdentity?: true) =>
          callGatewayTool<T>(method, gatewayOptions, params, {
            scopes,
            ...(requireAgentRuntimeIdentity ? { requireAgentRuntimeIdentity } : {}),
            ...(options.signal ? { signal: options.signal } : {}),
          });
        if (creation?.via !== "spawn" || !creation.inheritedToolPolicy) {
          return await dispatch();
        }
        return await runWithGatewaySessionSpawnContext(
          {
            ...(creation.requesterProfileId
              ? { requesterProfileId: creation.requesterProfileId }
              : {}),
            ...(creation.gitContributorProfileId
              ? { gitContributorProfileId: creation.gitContributorProfileId }
              : {}),
            ...(creation.completionOwnerSessionKey
              ? { completionOwnerSessionKey: creation.completionOwnerSessionKey }
              : {}),
            ...(creation.createdIndependently ? { createdIndependently: true } : {}),
            requesterSenderIsOwner: creation.requesterSenderIsOwner,
            inheritedToolPolicy: creation.inheritedToolPolicy,
            ...(creation.inheritedPermissionMode
              ? { inheritedPermissionMode: creation.inheritedPermissionMode }
              : {}),
            ...(creation.resolvedModel ? { resolvedModel: creation.resolvedModel } : {}),
            ...(creation.spawnModelAutoSelection
              ? { spawnModelAutoSelection: creation.spawnModelAutoSelection }
              : {}),
          },
          () => dispatch(true),
        );
      },
    },
  );
}

export const callInProcessGatewayTool: InProcessGatewayCaller = async <T>(
  method: string,
  params: Record<string, unknown>,
  options: InProcessGatewayCallOptions = {},
): Promise<T> => await callInProcessGatewayToolBound(method, params, options);

export async function callInProcessGatewayToolWithCreation<T = Record<string, unknown>>(
  method: string,
  params: Record<string, unknown>,
  creation: TrustedSessionCreation,
  options: Omit<InProcessGatewayCallOptions, "onExecution"> = {},
): Promise<T> {
  const caller = getGatewayToolCallerIdentity();
  const operatorProfileId = resolveGatewayToolOperatorSelection().operatorAuthority?.profileId;
  const scheduledProfileId = operatorProfileId
    ? undefined
    : readScheduledRequesterProfileId(caller);
  const scopeLimit = scheduledProfileId && readScheduledRequesterCeiling(caller)?.scopes;
  const requesterProfileId =
    operatorProfileId ??
    scheduledProfileId ??
    creation.requesterProfileId ??
    requesterCreatorProfileId(caller?.requesterOrigin);
  const trustedCreation =
    creation.via === "spawn" && requesterProfileId
      ? {
          ...creation,
          requesterProfileId,
          ...(scheduledProfileId ? { startedByAutomation: true as const } : {}),
          ...(scopeLimit ? { scopeLimit } : {}),
        }
      : creation;
  return await callInProcessGatewayToolBound(method, params, {
    ...options,
    sessionCreation: trustedCreation,
  });
}
