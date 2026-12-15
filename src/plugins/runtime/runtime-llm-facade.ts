import type { OpenClawConfig } from "../../config/config.js";
import {
  bindExecRequestSessionTarget,
  captureExecRequestOwners,
  execRequestAbortSignal,
  retainExecRequestProcess,
  withExecRequestTurn,
} from "../../infra/exec-request-context.js";
import { runWithAsyncWorkResources } from "../../shared/async-work-resources.js";
import {
  AsyncWorkScope,
  AsyncWorkScopeClosedError,
  trackAsyncWork,
} from "../../shared/async-work-scope.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { createLazyRuntimeMethod, createLazyRuntimeSurface } from "../../shared/lazy-runtime.js";
import {
  createLlmCompleteError,
  createLlmCompletionAbortedError,
  createLlmOperatorAuthorizationError,
} from "./runtime-llm-error.js";
import {
  captureRuntimeLlmInvocationSource,
  resolveRuntimeLlmActionTarget,
} from "./runtime-llm-invocation-source.js";
import type { PluginRuntime } from "./types.js";

export function createRuntimeLlmFacade(getConfig: () => OpenClawConfig): PluginRuntime["llm"] {
  const loadAcquireLocalService = createLazyRuntimeMethod(
    () => import("../../agents/provider-local-service.js"),
    (runtime) => runtime.createConfiguredProviderLocalServiceAcquirer(getConfig),
  );
  const loadLlm = createLazyRuntimeSurface(
    () => import("./runtime-llm.runtime.js"),
    (m) =>
      m.createRuntimeLlm({
        getConfig,
        authority: {
          allowComplete: true,
        },
      }),
  );
  return {
    acquireLocalService: loadAcquireLocalService,
    complete: async (input) => {
      const params = { ...input };
      const source = captureRuntimeLlmInvocationSource();
      const action = source.action;
      if (!action?.active) {
        return (await loadLlm()).complete(params, source);
      }
      return runWithAsyncWorkResources(async (onAcquired) => {
        const selected = resolveRuntimeLlmActionTarget(action, params.agentId);
        const identity = selected && {
          ...selected,
          preparingSession: true as const,
          ownerConnId: action.ownerConnId,
        };
        const resources = new DisposableStack();
        onAcquired({ release: () => resources.dispose() });
        const assertNotAborted = (signal: AbortSignal | undefined) => {
          if (signal?.aborted && params.execution?.mode === "isolated-agent-runtime") {
            throw createLlmCompletionAbortedError(signal.reason);
          }
          signal?.throwIfAborted();
        };
        const complete = async (signal: AbortSignal | undefined) => {
          let operator;
          let stopTarget;
          try {
            using admission = new DisposableStack();
            if (selected && action.retainSession) {
              admission.defer(action.retainSession());
            }
            const { release, ...captured } = await action.captureOperator();
            if (release) {
              resources.defer(release);
            }
            operator = captured;
            stopTarget = selected && action.resolveStopTarget?.(selected);
          } catch (cause) {
            throw createLlmOperatorAuthorizationError(cause);
          }
          assertNotAborted(signal);
          if (identity && stopTarget) {
            bindExecRequestSessionTarget({
              ...("prepare" in stopTarget ? identity : stopTarget),
              initiatingPersonalOperator: operator.authority,
            });
            if ("prepare" in stopTarget) {
              const target = await stopTarget.prepare().catch(async (error: unknown) => {
                if (params.execution?.mode !== "isolated-agent-runtime") {
                  throw error;
                }
                const { mapLlmPreparationError } = await import("./runtime-llm-lifecycle-error.js");
                throw mapLlmPreparationError(error, signal);
              });
              assertNotAborted(signal);
              bindExecRequestSessionTarget(target);
            }
          }
          const llm = await loadLlm();
          assertNotAborted(signal);
          return llm.complete(
            { ...params, signal },
            { ...source, action: { ...action, operator } },
          );
        };
        if (!identity) {
          return complete(params.signal);
        }
        const result = createDeferredCore<Awaited<ReturnType<typeof complete>>>();
        void trackAsyncWork(() =>
          withExecRequestTurn({ identity }, async () => {
            const owners = captureExecRequestOwners(identity);
            const signal = execRequestAbortSignal(owners, params.signal);
            const work = new AsyncWorkScope();
            const stop = () => work.beginClose(signal?.reason);
            signal?.addEventListener("abort", stop, { once: true });
            if (signal?.aborted) {
              stop();
            }
            const running = work.track(() => complete(signal));
            void running.then(result.resolve, result.reject);
            const settlement = AsyncWorkScope.runWhenAllIdle(
              () => [work],
              async () => {
                await work.drain();
                resources.dispose();
              },
            );
            retainExecRequestProcess(owners, settlement);
            try {
              await settlement;
            } finally {
              signal?.removeEventListener("abort", stop);
            }
          }),
        ).catch(result.reject);
        return result.promise;
      }).catch((error: unknown) => {
        throw error instanceof AsyncWorkScopeClosedError
          ? createLlmCompleteError("LLM_RUNTIME_LIFECYCLE", error.message, error)
          : error;
      });
    },
  };
}
