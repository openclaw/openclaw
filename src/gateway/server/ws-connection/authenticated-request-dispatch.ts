import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { GatewayClientRequestError } from "../../../../packages/gateway-client/src/request-error.js";
import {
  GATEWAY_CLIENT_CAPS,
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
  isNativeAppUiClient,
} from "../../../../packages/gateway-protocol/src/client-info.js";
import { gatewayOperatorAccessError } from "../../../../packages/gateway-protocol/src/connect-error-details.js";
import type {
  ConnectParams,
  ErrorShape,
  ResponseFrame,
} from "../../../../packages/gateway-protocol/src/index.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateRequestFrame,
} from "../../../../packages/gateway-protocol/src/index.js";
import { isLongOperationRequest } from "../../../../packages/gateway-protocol/src/long-operation-receipts.js";
import { isRetryableGatewayStartupUnavailableError } from "../../../../packages/gateway-protocol/src/startup-unavailable.js";
import { racePromiseWithAbortSignal } from "../../../infra/abort-signal.js";
import {
  createChildDiagnosticTraceContext,
  createDiagnosticTraceContext,
  parseDiagnosticTraceparent,
  runWithDiagnosticTraceContext,
} from "../../../infra/diagnostic-trace-context.js";
import { isOperatorAuthorityUnavailable } from "../../../infra/operator-authority-error.js";
import { runOutsideGatewayRootWorkAdmission } from "../../../process/gateway-work-admission.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { createLazyPromise } from "../../../shared/lazy-runtime.js";
import {
  captureGatewayAuthPolicy,
  isGatewayAuthGrantCurrent,
  isGatewayAuthPolicyCurrent,
} from "../../auth-policy.js";
import { captureGatewayDeviceRevocation } from "../../device-revocation.js";
import { errorShapeFromError } from "../../error-shape.js";
import { createExpectedProfileBinding } from "../../expected-profile.js";
import { hasCurrentRemoteControlUiIngress } from "../../ingress-attribution.js";
import {
  isOpenClawIdTunnelPrincipalCurrent,
  recordOpenClawIdTunnelActivity,
} from "../../openclaw-id/tunnel-principal.js";
import { hasCurrentGatewayOperatorAccess } from "../../operator-access-policy.js";
import { onOperatorRolePolicyChanged } from "../../operator-role-policy.js";
import { isPublicationTransportCurrent } from "../../publication-reader.js";
import type { GatewayRequestEntry } from "../../server-request-entry.js";
import { SharedGatewaySessionGenerationState } from "../../server-shared-auth-generation.js";
import {
  browserSessionQueueEffect,
  isAuthenticatedBrowserOperator,
  isBrowserSessionStop,
  isGitHubPublicationReadMethod,
} from "../../session-method-policy.js";
import { SessionMutationFactsUnavailableError } from "../../session-sharing-incognito.js";
import { classifyGatewayStaleInstall } from "../../stale-install.js";
import { workerCapacityErrorShape } from "../../worker-overload-error.js";
import {
  formatForLog,
  formatRequestHandlerErrorForLog,
  logWs,
  summarizeSessionListForWsLog,
} from "../../ws-log.js";
import type { GatewayFrameWriteObserver } from "../connection-transport.js";
import {
  hasCurrentGatewayPolicyClientSource,
  invalidateGatewayPolicyClient,
  onGatewayPolicyClientInvalidated,
  registerGatewayPolicyResponse,
} from "../ws-policy-close.js";
import type { GatewayWsClient } from "../ws-types.js";
import type { GatewayWsMessageHandlerParams } from "./message-handler-types.js";
import { createGatewayRpcDiagnostics } from "./request-diagnostics.js";
import {
  createBrowserStopOrder,
  GatewayRequestStartTimeoutError,
  scheduleGatewayRequestStart,
} from "./request-start.js";

const MAX_UNAUTHORIZED_ROLE_FAILURES = 10;

const loadGatewayServerMethods = createLazyPromise(
  () => import("./authenticated-request-dispatch.server-methods.runtime.js"),
);

const DEVICE_CREDENTIAL_INVALIDATING_METHODS = new Set([
  "device.pair.remove",
  "device.token.rotate",
  "device.token.revoke",
  "node.pair.remove",
]);

export function createGatewayAuthenticatedRequestDispatcher(params: {
  handler: GatewayWsMessageHandlerParams;
  isWebchatConnect: (params: ConnectParams | null | undefined) => boolean;
  waitForConnectWork?: (signal?: AbortSignal) => Promise<void>;
}) {
  const waitForConnectWork = params.waitForConnectWork;
  const {
    connId,
    clients,
    getRequiredSharedGatewaySessionGeneration,
    extraHandlers,
    getMethodRegistry,
    buildRequestContext,
    send,
    close,
    isClosed,
    setCloseCause,
    logGateway,
  } = params.handler;
  let orderBrowserStop: ReturnType<typeof createBrowserStopOrder> | undefined;
  let unauthorizedRoleFailures = 0;
  let deviceCredentialMutationBarrier: Promise<void> | undefined;

  const closeInvalidatedClient = (
    client: GatewayWsClient,
    method: string,
    isCommittedGrantCurrent: () => boolean,
  ): boolean => {
    const policyChanged = !isGatewayAuthPolicyCurrent(client.authPolicy);
    if (!client.invalidated && !policyChanged) {
      return false;
    }
    const reason =
      client.invalidatedReason ?? (policyChanged ? "gateway-policy-changed" : "invalidated");
    setCloseCause("client-invalidated", {
      reason,
      method,
    });
    invalidateGatewayPolicyClient(client, {
      reason,
      code: 4001,
      message: `client invalidated: ${reason}`,
      close: () => close(4001, `client invalidated: ${reason}`),
      revokeSource: policyChanged && !isCommittedGrantCurrent(),
    });
    return true;
  };

  const dispatch = async (
    parsed: unknown,
    client: GatewayWsClient,
    frameBytes: number,
    admission?: "continuation",
    sendResponse: (frame: ResponseFrame) => ReturnType<typeof send> = send,
  ): Promise<void> => {
    if (!validateRequestFrame(parsed)) {
      send({
        type: "res",
        id: (parsed as { id?: unknown })?.id ?? "invalid",
        ok: false,
        error: errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid request frame: ${formatValidationErrors(validateRequestFrame.errors)}`,
        ),
      });
      return;
    }
    const req = parsed;
    const context = buildRequestContext();
    const sourceContext = context.resolveGatewayContext?.() ?? context;
    let committedAuthPolicy = client.authPolicy;
    const isCommittedGrantCurrent = () => {
      const config =
        sourceContext.getCommittedRuntimeConfig?.() ?? sourceContext.getRuntimeConfig();
      if (!isGatewayAuthGrantCurrent(committedAuthPolicy, config)) {
        return false;
      }
      if (committedAuthPolicy && !committedAuthPolicy.browserOrigin?.remoteControlUiIngress) {
        committedAuthPolicy = captureGatewayAuthPolicy(config, committedAuthPolicy);
      }
      return true;
    };
    if (closeInvalidatedClient(client, req.method, isCommittedGrantCurrent)) {
      return;
    }
    const wireRequest = sendResponse === send;
    if (wireRequest && client.internal?.openclawIdPrincipal) {
      recordOpenClawIdTunnelActivity(client.internal.openclawIdPrincipal);
    }
    const upstreamTrace = parseDiagnosticTraceparent(req.traceparent);
    const requestTrace = upstreamTrace
      ? createChildDiagnosticTraceContext(upstreamTrace)
      : wireRequest
        ? undefined
        : createDiagnosticTraceContext();
    const createDiagnostics = () =>
      createGatewayRpcDiagnostics(req.method, getMethodRegistry, extraHandlers, {
        clientKind: client.connect.client.id,
        source: wireRequest ? "wire" : "internal",
        params: req.params,
      });
    const inRequestTrace = <T>(run: () => T): T =>
      requestTrace ? runWithDiagnosticTraceContext(requestTrace, run) : run();
    const diagnostics = inRequestTrace(createDiagnostics);
    logWs("in", "req", { connId, id: req.id, method: req.method });
    const generationState = SharedGatewaySessionGenerationState.fromReader(
      getRequiredSharedGatewaySessionGeneration,
    );
    const remoteIngress = client.remoteControlUiIngress;
    const hasCurrentIngress = () => {
      const principal = client.internal?.openclawIdPrincipal;
      if (principal && !isOpenClawIdTunnelPrincipalCurrent(principal)) {
        invalidateGatewayPolicyClient(client, {
          reason: "openclaw-id-authority-changed",
          code: 4001,
          message: "OpenClaw ID membership changed",
          close: () => close(4001, "OpenClaw ID membership changed"),
        });
        return false;
      }
      if (hasCurrentRemoteControlUiIngress(remoteIngress)) {
        return true;
      }
      invalidateGatewayPolicyClient(client, {
        reason: "remote-control-ui-ingress-closed",
        code: 4001,
        message: "remote web app ingress closed",
        close: () => close(4001, "remote web app ingress closed"),
      });
      return false;
    };
    const reconnectDevice =
      (client.internal?.authenticatedControlUi === true ||
        (client.internal?.authenticatedOperator === true &&
          isNativeAppUiClient(client.connect.client))) &&
      client.isDeviceTokenAuth === true
        ? client.internal.operatorDeviceTokenIdentity
        : undefined;
    const reconnectProfile = client.authenticatedUserProfile?.profileId;
    const hasCurrentPublicationTransport = () => {
      const reader = client.internal?.publicationTransport;
      if (!reader || isPublicationTransportCurrent(reader)) {
        return true;
      }
      invalidateGatewayPolicyClient(client, {
        reason: "publication-transport-authority-changed",
        code: 4001,
        message: "Publication transport credentials changed. Reconnect and try again.",
        close: () =>
          close(4001, "Publication transport credentials changed. Reconnect and try again."),
      });
      return false;
    };
    const clientAuthority = captureGatewayDeviceRevocation(
      context,
      { deviceId: client.connect.device?.id, role: client.connect.role },
      () => {
        if (!hasCurrentPublicationTransport() || !hasCurrentIngress()) {
          return false;
        }
        if (!hasCurrentGatewayOperatorAccess(client.internal?.operatorAccessAuthority)) {
          const denial = gatewayOperatorAccessError(
            client.internal?.operatorAccessAuthority?.failureCause ?? "policy-check-failed",
          );
          setCloseCause("operator-access-closed", { accessCause: denial.details.accessCause });
          invalidateGatewayPolicyClient(client, {
            reason: "operator-access-closed",
            code: 4001,
            message: denial.message,
            close: () => close(4001, denial.message),
          });
          return false;
        }
        if (closeInvalidatedClient(client, req.method, isCommittedGrantCurrent)) {
          return false;
        }
        const requiredGeneration = client.usesSharedGatewayAuth
          ? getRequiredSharedGatewaySessionGeneration?.()
          : undefined;
        if (
          requiredGeneration !== undefined &&
          client.sharedGatewaySessionGeneration !== requiredGeneration
        ) {
          setCloseCause("gateway-auth-rotated", { authGenerationStale: true, method: req.method });
          invalidateGatewayPolicyClient(client, {
            reason: "gateway-auth-changed",
            code: 4001,
            message: "gateway auth changed",
            close: () => close(4001, "gateway auth changed"),
            revokeSource: false,
          });
          return false;
        }
        return true;
      },
      client.connectionSignal,
      client.connect.role === "operator" && (!client.usesSharedGatewayAuth || generationState)
        ? {
            dependencies: {
              client,
              context: sourceContext,
              authPolicyGeneration: client.authPolicy?.grantGeneration,
              sharedGenerationOwner: client.usesSharedGatewayAuth ? generationState : undefined,
              sharedGeneration: client.usesSharedGatewayAuth
                ? client.sharedGatewaySessionGeneration
                : undefined,
              authorityOwner: remoteIngress,
              ...(reconnectDevice && reconnectProfile
                ? {
                    reconnect: {
                      device: reconnectDevice,
                      profileId: reconnectProfile,
                      role: client.connect.role,
                      scopes: JSON.stringify([...new Set(client.connect.scopes ?? [])].toSorted()),
                      clientId: client.connect.client.id,
                      clientMode: client.connect.client.mode,
                      pairedClientId: client.pairedClientId,
                      transportPolicyGeneration: client.authPolicy?.generation,
                      verifiedIdentity: client.authPolicy?.verifiedIdentity,
                      origin: client.browserOrigin?.origin,
                      requestHost: client.browserOrigin?.requestHost,
                      isLocalClient: client.browserOrigin?.isLocalClient,
                      accessOwner: client.internal?.operatorAccessAuthority,
                    },
                  }
                : {}),
            },
            isCurrent: () =>
              hasCurrentPublicationTransport() &&
              hasCurrentIngress() &&
              hasCurrentGatewayPolicyClientSource(client) &&
              isCommittedGrantCurrent(),
            subscribe: (onRevoked) => {
              const releaseSourceClient = clients.retainRequest(client);
              remoteIngress?.signal.addEventListener("abort", onRevoked, { once: true });
              if (remoteIngress?.signal.aborted) {
                onRevoked();
              }
              const releaseClient = onGatewayPolicyClientInvalidated(client, onRevoked);
              const releasePolicy = onOperatorRolePolicyChanged((change) => {
                if (
                  change.kind === "config" &&
                  change.context === sourceContext &&
                  !isCommittedGrantCurrent()
                ) {
                  onRevoked();
                }
              });
              const releaseGeneration = client.usesSharedGatewayAuth
                ? generationState?.onInvalidated(
                    client.sharedGatewaySessionGeneration,
                    onRevoked,
                    client.authPolicy,
                  )
                : undefined;
              return () => {
                remoteIngress?.signal.removeEventListener("abort", onRevoked);
                releaseClient();
                releasePolicy();
                releaseGeneration?.();
                releaseSourceClient();
              };
            },
          }
        : undefined,
    );
    const hasCurrentClientAuthority = clientAuthority.isCurrent;
    const releaseAuthority = clients.retainRequest(client);
    const credentialMutationBarrier = deviceCredentialMutationBarrier;
    const mutationCompletion = DEVICE_CREDENTIAL_INVALIDATING_METHODS.has(req.method)
      ? createDeferredCore()
      : undefined;
    if (mutationCompletion) {
      const barrier = Promise.allSettled([
        credentialMutationBarrier,
        mutationCompletion.promise,
      ]).then(() => {
        if (deviceCredentialMutationBarrier === barrier) {
          deviceCredentialMutationBarrier = undefined;
        }
      });
      deviceCredentialMutationBarrier = barrier;
    }
    const browserStart =
      client.connect.role === "operator" &&
      (isAuthenticatedBrowserOperator(client) ||
        browserSessionQueueEffect(req.method, asOptionalRecord(req.params)) === "messages")
        ? (orderBrowserStop ??= createBrowserStopOrder())(
            frameBytes,
            req,
            isBrowserSessionStop(req.method, req.params, client),
            context.getRuntimeConfig,
            context.resolveGatewayContext,
          )
        : undefined;
    let handlerStarted = false;
    const responseOutcome = (failure: ErrorShape) => {
      if (
        handlerStarted &&
        asOptionalRecord(failure.details)?.code === "OPERATOR_ACCESS_UNAVAILABLE"
      ) {
        failure.retryable = false;
        failure.message =
          "Gateway access policy is unavailable. The operation may have completed; check its status before retrying.";
      }
      return failure;
    };
    try {
      const expectedProfileId = req.expectedProfileId;
      const expectedProfileBinding =
        expectedProfileId === undefined
          ? undefined
          : await inRequestTrace(() => createExpectedProfileBinding(expectedProfileId, client));
      const isSessionUsage = req.method === "sessions.usage";
      let usageReplySent = false;
      const publishResponse = (
        initialOk: boolean,
        initialPayload?: unknown,
        initialError?: ErrorShape,
        meta?: Record<string, unknown>,
        observeWrite?: GatewayFrameWriteObserver,
      ) => {
        let ok = initialOk;
        let payload = initialPayload;
        let error = initialError;
        try {
          if (!policyResponse?.pending && !hasCurrentClientAuthority()) {
            diagnostics?.response("suppressed");
            return;
          }
        } catch (cause) {
          if (!isOperatorAuthorityUnavailable(cause)) {
            throw cause;
          }
          ok = false;
          payload = undefined;
          error = errorShapeFromError(ErrorCodes.UNAVAILABLE, cause);
        }
        if (error) {
          error = responseOutcome(error);
        }
        try {
          let responseOk = ok;
          let responseError = error;
          const frame: ResponseFrame = { type: "res", id: req.id, ok, payload, error };
          let sendResult =
            observeWrite && ok && wireRequest && clients.has(client)
              ? send(frame, observeWrite)
              : !observeWrite && ok && wireRequest && req.method === "sessions.messages.subscribe"
                ? send(frame, undefined, req.method)
                : sendResponse(frame);
          if (sendResult.kind === "serialization") {
            const detail = formatForLog(sendResult.error);
            logGateway.error(`response serialization failed method=${req.method}: ${detail}`);
            responseOk = false;
            responseError = errorShape(ErrorCodes.UNAVAILABLE, "response serialization failed");
            sendResult = sendResponse({
              type: "res",
              id: req.id,
              ok: responseOk,
              error: responseError,
            });
          }
          if (isSessionUsage && responseOk && sendResult.kind === "sent") {
            usageReplySent = true;
          }
          diagnostics?.response(
            sendResult.kind === "sent" ? (responseOk ? "ok" : "error") : "unavailable",
            sendResult.kind === "sent" ? sendResult.bytes : undefined,
            { payload, params: req.params, errorCode: responseError?.code },
          );
          let logMeta = meta;
          if (
            responseError?.code === ErrorCodes.INVALID_REQUEST &&
            typeof responseError.message === "string" &&
            responseError.message.startsWith("unauthorized role:")
          ) {
            unauthorizedRoleFailures += 1;
            if (unauthorizedRoleFailures === MAX_UNAUTHORIZED_ROLE_FAILURES + 1) {
              logMeta = {
                ...logMeta,
                suppressedUnauthorizedResponses: MAX_UNAUTHORIZED_ROLE_FAILURES - 1,
              };
            }
            if (
              unauthorizedRoleFailures > 1 &&
              unauthorizedRoleFailures <= MAX_UNAUTHORIZED_ROLE_FAILURES
            ) {
              return;
            }
            if (unauthorizedRoleFailures > MAX_UNAUTHORIZED_ROLE_FAILURES) {
              setCloseCause("repeated-unauthorized-requests", {
                unauthorizedCount: unauthorizedRoleFailures,
                method: req.method,
              });
              queueMicrotask(() => close(1008, "repeated unauthorized calls"));
            }
            logMeta = {
              ...logMeta,
              unauthorizedCount: unauthorizedRoleFailures,
            };
          } else {
            unauthorizedRoleFailures = 0;
          }
          logWs("out", "res", () => ({
            connId,
            id: req.id,
            ok: responseOk,
            method: req.method,
            errorCode: responseError?.code,
            errorMessage: responseError?.message,
            ...logMeta,
            ...(req.method === "sessions.list" ? summarizeSessionListForWsLog(req.params) : {}),
            bytes: sendResult.kind === "sent" ? sendResult.bytes : undefined,
          }));
        } finally {
          policyResponse?.finish();
          if (
            client.connect.role === "node" &&
            asOptionalRecord(error?.details)?.code === "PAIRING_CHANGED" &&
            context.nodeRegistry.get(client.connect.device?.id ?? client.connect.client.id)
              ?.connId !== client.connId
          ) {
            setCloseCause("node-pairing-changed", { method: req.method });
            close(4001, "node pairing changed; reconnect");
          }
        }
      };

      const respond = expectedProfileBinding?.guardResponse(publishResponse) ?? publishResponse;
      const policyResponse = registerGatewayPolicyResponse(req.method, client, respond);

      const executeRequest = async () => {
        diagnostics?.bindTrace();
        const settled = createDeferredCore();
        let entry: GatewayRequestEntry | undefined;
        const cancelOnDisconnect =
          req.method === "gateway.suspend.prepare" ||
          req.method === "sessions.companion.ask" ||
          isSessionUsage ||
          req.method === "sessions.usage.logs" ||
          req.method === "sessions.usage.timeseries" ||
          (req.method === "plugins.reload" &&
            asOptionalRecord(req.params)?.waitForDrain === true) ||
          (req.method === "node.invoke" &&
            client.connect.client.id === GATEWAY_CLIENT_IDS.CLI &&
            client.connect.client.mode === GATEWAY_CLIENT_MODES.CLI);
        const requestController = cancelOnDisconnect ? new AbortController() : undefined;
        const operatorAccessSignal = client.internal?.operatorAccessAuthority?.signal;
        const accessSignal = remoteIngress
          ? operatorAccessSignal
            ? AbortSignal.any([remoteIngress.signal, operatorAccessSignal])
            : remoteIngress.signal
          : operatorAccessSignal;
        const signal = requestController
          ? AbortSignal.any([
              requestController.signal,
              ...(accessSignal ? [accessSignal] : []),
              ...(client.connectionSignal && !isSessionUsage ? [client.connectionSignal] : []),
            ])
          : accessSignal;
        const cancelRequest = () => {
          if (!usageReplySent) {
            requestController?.abort();
          }
        };
        const usageConnection = isSessionUsage ? client.connectionSignal : undefined;
        if (requestController) {
          client.socket.once("close", cancelRequest);
          usageConnection?.addEventListener("abort", cancelRequest, { once: true });
          if (isClosed() || usageConnection?.aborted) {
            cancelRequest();
          }
        }
        let dispatchOutcome: "returned" | "threw" = "returned";
        try {
          entry = context.requestEntryLifetime?.enter({ req, client, context });
          if (credentialMutationBarrier) {
            await racePromiseWithAbortSignal(
              credentialMutationBarrier,
              context.requestEntryLifetime?.signal,
            ).catch(() => undefined);
            entry?.assertOpen();
            if (isClosed()) {
              return;
            }
          }
          if (!hasCurrentClientAuthority()) {
            return;
          }
          const { handleGatewayRequest } = await loadGatewayServerMethods();
          entry?.assertOpen();
          if (client.connect.role === "operator") {
            diagnostics?.startQueue();
            const start = scheduleGatewayRequestStart(
              frameBytes,
              req,
              connId,
              settled.promise,
              context.requestEntryLifetime?.signal,
              browserStart,
            );
            if (!start) {
              respond(
                false,
                undefined,
                errorShape(
                  ErrorCodes.UNAVAILABLE,
                  "The server is busy. Please try again in a moment.",
                  {
                    retryable: true,
                  },
                ),
              );
              return;
            }
            try {
              await start;
            } finally {
              diagnostics?.finishQueue();
            }
          }
          entry?.assertOpen();
          if (signal?.aborted || !hasCurrentClientAuthority()) {
            return;
          }
          await runOutsideGatewayRootWorkAdmission(() =>
            handleGatewayRequest(
              {
                req,
                respond,
                acceptsSerializedJson: true,
                acceptsDeflatedSegments: params.handler.socket.acceptsDeflatedSegments,
                client,
                isWebchatConnect: params.isWebchatConnect,
                hasCurrentClientAuthority,
                expectedProfileBinding,
                extraHandlers,
                methodRegistry: getMethodRegistry?.(),
                context,
                ...(admission ? { admission } : {}),
                requestEntry: entry,
                onSessionQueueClearApplied: browserStart?.onQueueClearApplied,
                onSessionLabelCommitted: browserStart?.onLabelCommitted,
                onSessionMessageSubscriptionApplied: browserStart?.onMessageSubscriptionApplied,
                takeSessionInterventionDecision: browserStart?.takeSessionInterventionDecision,
                preparationSignal: req.method === "chat.send" ? client.connectionSignal : undefined,
                prepareDispatchCurrent:
                  req.method === "gateway.suspend.prepare" && waitForConnectWork
                    ? () => {
                        const lifetimeSignal = context.requestEntryLifetime?.signal;
                        return waitForConnectWork(
                          signal && lifetimeSignal
                            ? AbortSignal.any([signal, lifetimeSignal])
                            : (signal ?? lifetimeSignal),
                        );
                      }
                    : undefined,
                onHandlerStart: () => {
                  handlerStarted = true;
                  if (
                    client.connect.caps?.includes(GATEWAY_CLIENT_CAPS.LONG_OPERATION_RECEIPTS) &&
                    isLongOperationRequest(req.method, req.params)
                  ) {
                    respond(true, { status: "accepted" });
                  }
                },
                ...(signal ? { signal } : {}),
              },
              diagnostics,
            ),
          );
        } catch (err) {
          const startTimedOut = err instanceof GatewayRequestStartTimeoutError;
          dispatchOutcome = startTimedOut ? "returned" : "threw";
          if (!startTimedOut && client.connectionSignal?.aborted) {
            logGateway.debug(
              `request handler failed after disconnect: ${formatRequestHandlerErrorForLog(err)}`,
            );
          } else if (!startTimedOut) {
            logGateway.error(`request handler failed: ${formatRequestHandlerErrorForLog(err)}`);
          }
          const staleInstall = classifyGatewayStaleInstall(err);
          respond(
            false,
            undefined,
            staleInstall?.error ??
              workerCapacityErrorShape(err, req.method) ??
              errorShapeFromError(ErrorCodes.UNAVAILABLE, err, {
                message: formatForLog(err),
                ...(err instanceof GatewayClientRequestError
                  ? {
                      retryable: err.retryable,
                      retryAfterMs: err.retryAfterMs,
                      details: isRetryableGatewayStartupUnavailableError(err)
                        ? { ...asOptionalRecord(err.details), method: req.method }
                        : err.details,
                    }
                  : startTimedOut
                    ? { retryable: true, details: { reason: "request-start-timeout" } }
                    : err instanceof SessionMutationFactsUnavailableError &&
                        isGitHubPublicationReadMethod(req.method)
                      ? { retryable: err.retryable }
                      : undefined),
              }),
          );
        } finally {
          settled.resolve();
          policyResponse?.finish();
          diagnostics?.finish(signal?.aborted ? "cancelled" : dispatchOutcome);
          entry?.release();
          if (requestController) {
            client.socket.off("close", cancelRequest);
            usageConnection?.removeEventListener("abort", cancelRequest);
            if (isSessionUsage && !usageReplySent) {
              requestController.abort();
            }
          }
        }
      };
      const dispatchRequest = () => inRequestTrace(executeRequest);
      const requestDispatch =
        client.connect.role === "node"
          ? params.handler.nodeLifecycleDispatch.dispatch(req.method, dispatchRequest)
          : dispatchRequest();
      await requestDispatch;
    } catch (error) {
      if (!isOperatorAuthorityUnavailable(error)) {
        throw error;
      }
      sendResponse({
        type: "res",
        id: req.id,
        ok: false,
        error: responseOutcome(errorShapeFromError(ErrorCodes.UNAVAILABLE, error)),
      });
    } finally {
      try {
        releaseAuthority();
      } finally {
        try {
          clientAuthority.release();
        } finally {
          browserStart?.release?.();
          mutationCompletion?.resolve();
        }
      }
    }
  };

  return { dispatch };
}
