import { randomUUID } from "node:crypto";
import {
  GatewayProtocolRequestTimeoutError,
  retainGatewayResponsePayload,
} from "../../packages/gateway-client/src/protocol-request.js";
import { GatewayClientRequestError } from "../../packages/gateway-client/src/request-error.js";
import type { ErrorShape } from "../../packages/gateway-protocol/src/schema/frames.js";
import { raceWithTimeout } from "../../packages/retry/src/index.js";
import type { PreparedQuestionCallerRead } from "../agents/harness/host-private-capabilities.js";
import { createAbortError, racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { registerDiagnosticToolExecutionDeadline } from "../infra/diagnostic-tool-execution-liveness.js";
import type { PluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.types.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import { resolveSafeTimeoutDelayMs } from "../utils/timer-delay.js";
import type { GatewayMethodRegistry } from "./methods/registry.js";
import type { GatewayMethodDispatchResponse } from "./server-in-process-dispatch.types.js";
import { bindInProcessRequestMutationAuthority } from "./server-methods/session-mutation-guards.js";
import type { GatewayRequestOptions } from "./server-methods/types.js";

export type { GatewayMethodDispatchResponse } from "./server-in-process-dispatch.types.js";

type InProcessGatewayDispatchOptions = {
  sessionSendCompletionOwner?: PluginRuntimeGatewayRequestScope["sessionSendCompletionOwner"];
  parentHttpRequestAuthority?: PluginRuntimeGatewayRequestScope["parentHttpRequestAuthority"];
  client: GatewayRequestOptions["client"];
  context: GatewayRequestOptions["context"];
  expectFinal?: boolean;
  isWebchatConnect?: GatewayRequestOptions["isWebchatConnect"];
  methodRegistry?: GatewayMethodRegistry;
  onAccepted?: (payload: unknown) => void;
  /** Observes handler settlement separately from the non-cancelling response deadline. */
  onExecution?: (execution: Promise<void>) => void;
  onSignalAbort?: () => Promise<void> | void;
  requestIdPrefix?: string;
  prepareDispatchCurrent?: () => Promise<void>;
  assertPreparationCurrent?: () => void;
  questionCallerRead?: PreparedQuestionCallerRead;
  sessionMutationCommitGuard?: () => void;
  expectedSessionMutationTarget?: GatewayRequestOptions["expectedSessionMutationTarget"];
  assertCreatedInputSourceCurrent?: () => void;
  timeoutMs?: number;
  signal?: AbortSignal;
  hasCurrentClientAuthority?: GatewayRequestOptions["hasCurrentClientAuthority"];
};

export function unwrapGatewayMethodDispatchResponse(
  method: string,
  response: GatewayMethodDispatchResponse,
): unknown {
  if (!response.ok) {
    const requestError = new GatewayClientRequestError({
      code: response.error?.code,
      message: response.error?.message ?? `Gateway method "${method}" failed.`,
      details: response.error?.details,
      retryable: response.error?.retryable,
      retryAfterMs: response.error?.retryAfterMs,
    });
    retainGatewayResponsePayload(requestError, response.payload);
    const cause = (response.error as (ErrorShape & { cause?: unknown }) | undefined)?.cause;
    if (cause !== undefined) {
      Object.defineProperty(requestError, "cause", { value: cause });
    }
    throw requestError;
  }
  return response.payload;
}

type DispatchDeadline = {
  /** Wall-clock deadline for diagnostic liveness (consumed with Date.now()). */
  readonly diagnosticDeadlineMs: number;
  /** Monotonic deadline and clock for timeout computation (consumed by setTimeout). */
  readonly monotonicDeadlineMs: number;
};

function resolveDispatchDeadline(timeoutMs?: number): DispatchDeadline | undefined {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs)) {
    return undefined;
  }
  const safeTimeoutMs = resolveSafeTimeoutDelayMs(timeoutMs);
  return {
    diagnosticDeadlineMs: Date.now() + safeTimeoutMs,
    monotonicDeadlineMs: performance.now() + safeTimeoutMs,
  };
}

function resolveDispatchAbortError(method: string, signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : createAbortError(`gateway request aborted for ${method}`, { cause: signal.reason });
}

/** Reject before a cancelled in-process request can invoke method work. */
export function throwIfGatewayDispatchAborted(method: string, signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw resolveDispatchAbortError(method, signal);
  }
}

async function waitForDispatch<T>(
  method: string,
  promise: Promise<T>,
  deadline?: DispatchDeadline,
  signal?: AbortSignal,
  onSignalAbort?: () => Promise<void> | void,
  onTimeout?: () => void,
  requestTimeoutMs?: number,
): Promise<T> {
  let releaseDeadline: (() => void) | undefined;
  try {
    const remainingTimeoutMs =
      deadline === undefined
        ? undefined
        : resolveSafeTimeoutDelayMs(deadline.monotonicDeadlineMs - performance.now(), { minMs: 0 });
    if (remainingTimeoutMs === undefined && !signal) {
      return await promise;
    }
    releaseDeadline =
      deadline === undefined
        ? undefined
        : registerDiagnosticToolExecutionDeadline(deadline.diagnosticDeadlineMs);
    const abortError = (aborted: AbortSignal) => resolveDispatchAbortError(method, aborted);
    return await (remainingTimeoutMs === undefined || signal?.aborted
      ? racePromiseWithAbortSignal(promise, signal, abortError)
      : raceWithTimeout(
          promise,
          remainingTimeoutMs,
          () => {
            onTimeout?.();
            throw new GatewayProtocolRequestTimeoutError(
              {
                method,
                timeoutMs: requestTimeoutMs ?? remainingTimeoutMs,
                requestSent: true,
              },
              `gateway request timeout for ${method}`,
            );
          },
          {
            signal,
            onAbort: (aborted) => {
              throw abortError(aborted);
            },
          },
        ));
  } catch (error) {
    if (signal?.aborted && onSignalAbort) {
      await Promise.resolve()
        .then(onSignalAbort)
        .catch(() => {});
    }
    throw error;
  } finally {
    releaseDeadline?.();
  }
}

/** Applies the same non-cancelling deadline used by in-process Gateway dispatch. */
export async function waitForGatewayDispatch<T>(
  method: string,
  promise: Promise<T>,
  timeoutMs?: number,
  signal?: AbortSignal,
  onSignalAbort?: () => Promise<void> | void,
  onTimeout?: () => void,
): Promise<T> {
  return await waitForDispatch(
    method,
    promise,
    resolveDispatchDeadline(timeoutMs),
    signal,
    onSignalAbort,
    onTimeout,
    timeoutMs,
  );
}

/** Dispatches one request through the ordinary Gateway router without opening a transport. */
export async function dispatchGatewayRequestInProcessRaw(
  method: string,
  params: unknown,
  options: InProcessGatewayDispatchOptions,
): Promise<GatewayMethodDispatchResponse> {
  throwIfGatewayDispatchAborted(method, options.signal);
  let firstResponse: GatewayMethodDispatchResponse | undefined;
  let finalResponse: GatewayMethodDispatchResponse | undefined;
  const first = createDeferredCore<GatewayMethodDispatchResponse>();
  let final: Deferred<GatewayMethodDispatchResponse> | null = null;
  let postFirstResponseError: Error | undefined;
  const deadline = resolveDispatchDeadline(options.timeoutMs);
  const req = {
    type: "req" as const,
    id: `${options.requestIdPrefix ?? "in-process"}-${randomUUID()}`,
    method,
    params,
  };
  const entry = options.context.requestEntryLifetime?.enter({
    req,
    client: options.client,
    context: options.context,
  });
  try {
    const { handleGatewayRequest } = await import("./server-methods.js");
    entry?.assertOpen();
    const execution = options.context
      .trackExecution(() =>
        handleGatewayRequest(
          bindInProcessRequestMutationAuthority(
            {
              req,
              requestEntry: entry,
              client: options.client,
              parentHttpRequestAuthority: options.parentHttpRequestAuthority,
              sessionSendCompletionOwner: options.sessionSendCompletionOwner,
              isWebchatConnect: options.isWebchatConnect ?? (() => false),
              respond: (ok, payload, error, meta) => {
                const response = { ok, payload, error, ...(meta ? { meta } : {}) };
                if (!firstResponse) {
                  firstResponse = response;
                  first.resolve(response);
                  return;
                }
                if (!finalResponse) {
                  finalResponse = response;
                  final?.resolve(response);
                }
              },
              context: options.context,
              methodRegistry: options.methodRegistry,
              prepareDispatchCurrent: options.prepareDispatchCurrent,
              sessionMutationCommitGuard: options.sessionMutationCommitGuard,
              expectedSessionMutationTarget: options.expectedSessionMutationTarget,
              ...(options.hasCurrentClientAuthority
                ? { hasCurrentClientAuthority: options.hasCurrentClientAuthority }
                : {}),
              ...(options.signal ? { signal: options.signal } : {}),
            },
            options.assertCreatedInputSourceCurrent,
            options.assertPreparationCurrent,
            options.questionCallerRead,
          ),
        )
          .then(() => {
            if (!firstResponse) {
              first.reject(new Error(`Gateway method "${method}" completed without a response.`));
            }
          })
          .finally(() => entry?.release()),
      )
      .catch((err: unknown) => {
        const error = err instanceof Error ? err : new Error(String(err));
        if (!firstResponse) {
          first.reject(error);
          return;
        }
        postFirstResponseError = error;
        final?.reject(error);
      });
    options.onExecution?.(execution);
  } catch (error) {
    entry?.release();
    throw error;
  }

  const waitForResponse = (response: Promise<GatewayMethodDispatchResponse>) =>
    waitForDispatch(
      method,
      response,
      deadline,
      options.signal,
      options.onSignalAbort,
      undefined,
      options.timeoutMs,
    );
  firstResponse = await waitForResponse(first.promise);
  const firstPayload = firstResponse.payload as { status?: unknown } | undefined;
  if (!firstResponse.ok || options.expectFinal !== true || firstPayload?.status !== "accepted") {
    return firstResponse;
  }
  options.onAccepted?.(firstResponse.payload);
  if (postFirstResponseError) {
    throw postFirstResponseError;
  }
  if (finalResponse) {
    return finalResponse;
  }
  final = createDeferredCore<GatewayMethodDispatchResponse>();
  return await waitForResponse(final.promise);
}

export async function dispatchGatewayRequestInProcess<T>(
  method: string,
  params: unknown,
  options: InProcessGatewayDispatchOptions,
): Promise<T> {
  return unwrapGatewayMethodDispatchResponse(
    method,
    await dispatchGatewayRequestInProcessRaw(method, params, options),
  ) as T;
}
