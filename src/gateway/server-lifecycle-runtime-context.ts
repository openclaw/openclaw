import {
  GatewayClientRequestError,
  GatewayClientRequestTimeoutError,
} from "../../packages/gateway-client/src/request-error.js";
import { racePromiseWithAbortSignal, raceWithTimeout } from "../../packages/retry/src/index.js";
import {
  getCanonicalGatewayContextResolver,
  getGatewayContextLifetime,
  getPluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import type { callGateway } from "./call.js";
import type { GatewayLifecycleRuntime } from "./server-instance-runtime.types.js";
import type { GatewayContextResolver } from "./server-methods/shared-types.js";

let activeRuntime: { runtime: GatewayLifecycleRuntime } | undefined;

function lifecycleUnavailable(method: string): Error {
  const message = `Gateway instance lifecycle dispatch unavailable for ${method}`;
  return method === "agent.wait"
    ? new GatewayClientRequestError({ code: "UNAVAILABLE", message, retryable: true })
    : new Error(message);
}

export function registerGatewayLifecycleRuntime(runtime: GatewayLifecycleRuntime): () => void {
  const registration = { runtime };
  activeRuntime = registration;
  return () => {
    if (activeRuntime === registration) {
      activeRuntime = undefined;
    }
  };
}

export function getGatewayLifecycleRuntime(): GatewayLifecycleRuntime | undefined {
  return activeRuntime?.runtime;
}

export async function prepareGatewayLifecycleDispatch<T>(params: {
  method: string;
  timeoutMs: number | undefined;
  signal?: AbortSignal;
  prepare: () => Promise<T>;
}): Promise<{ value: Awaited<T>; timeoutMs: number | undefined }> {
  params.signal?.throwIfAborted();
  const startedAt = performance.now();
  const preparation = params.prepare();
  let timeoutMs = params.timeoutMs;
  let value: Awaited<T>;
  if (timeoutMs !== undefined && Number.isFinite(timeoutMs)) {
    const budgetMs = timeoutMs;
    const timedOut = () =>
      new GatewayClientRequestTimeoutError({
        method: params.method,
        timeoutMs: budgetMs,
        requestSent: false,
      });
    value = await raceWithTimeout(
      preparation,
      budgetMs,
      () => {
        throw timedOut();
      },
      {
        signal: params.signal,
        onAbort: (signal) => {
          throw signal.reason;
        },
      },
    );
    timeoutMs = budgetMs - (performance.now() - startedAt);
    if (timeoutMs <= 0) {
      throw timedOut();
    }
  } else {
    value = await racePromiseWithAbortSignal(preparation, params.signal, (signal) => signal.reason);
  }
  return { value, timeoutMs };
}

export function bindGatewayLifecycleRequest(
  explicitResolver?: GatewayContextResolver,
): typeof callGateway {
  const scope = getPluginRuntimeGatewayRequestScope();
  const resolver = explicitResolver ?? scope?.resolveGatewayContext;
  const context = resolver ? resolver() : scope?.context;
  const runtime = context?.lifecycleRuntime;
  const hosted = Boolean(resolver || context);
  return async <T>(request: Parameters<typeof callGateway>[0]): Promise<T> => {
    const assertCurrent = () => {
      if (hosted && (!runtime || (resolver && resolver() !== context))) {
        throw lifecycleUnavailable(request.method);
      }
      request.assertDispatchCurrent?.();
    };
    assertCurrent();
    if (!hosted || request.url?.trim() || request.token?.trim() || request.password?.trim()) {
      const { callGateway } = await import("./call.js");
      return await callGateway<T>(request);
    }
    if (!runtime) {
      throw lifecycleUnavailable(request.method);
    }
    let timeoutMs =
      request.timeoutMs === null
        ? undefined
        : (request.timeoutMs ??
          (request.config ?? context?.getRuntimeConfig?.())?.gateway?.callTimeoutMs ??
          10_000);
    if (request.prepareDispatchCurrent) {
      const owner = resolver && getCanonicalGatewayContextResolver(resolver);
      const lifetime = owner ? getGatewayContextLifetime(owner).signal : undefined;
      const signal =
        lifetime && request.signal
          ? AbortSignal.any([lifetime, request.signal])
          : (lifetime ?? request.signal);
      ({ timeoutMs } = await prepareGatewayLifecycleDispatch({
        method: request.method,
        timeoutMs,
        signal,
        prepare: request.prepareDispatchCurrent,
      }));
      assertCurrent();
    }
    request.signal?.throwIfAborted();
    let result: T;
    if (request.method === "agent.wait") {
      request.onDispatch?.();
      result = await runtime.waitForAgent<T>(
        // SAFETY: the instance-owned wait facade validates AgentWaitParams before execution.
        request.params as import("../../packages/gateway-protocol/src/index.js").AgentWaitParams,
        timeoutMs,
        request.signal,
      );
    } else if (
      request.method === "chat.history" ||
      request.method === "chat.abort" ||
      request.method === "sessions.delete"
    ) {
      result = await runtime.dispatchSessionMethod<T>(request.method, request.params, {
        timeoutMs,
        signal: request.signal,
        assertCurrent,
        onDispatch: request.onDispatch,
        ...(request.expectedSessionMutationTarget
          ? { expectedSessionMutationTarget: request.expectedSessionMutationTarget }
          : {}),
      });
    } else {
      throw new Error(`Gateway lifecycle principal cannot dispatch ${request.method}`);
    }
    assertCurrent();
    return result;
  };
}
