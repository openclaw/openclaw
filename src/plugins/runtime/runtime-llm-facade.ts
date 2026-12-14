import type { OpenClawConfig } from "../../config/config.js";
import {
  captureExecRequestOwners,
  execRequestAbortSignal,
  retainExecRequestProcess,
  withExecRequestTurn,
} from "../../infra/exec-request-context.js";
import { runWithAsyncWorkResources } from "../../shared/async-work-resources.js";
import { AsyncWorkScopeClosedError } from "../../shared/async-work-scope.js";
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
        const { release, ...operator } = await action.captureOperator().catch((cause: unknown) => {
          throw createLlmOperatorAuthorizationError(cause);
        });
        onAcquired({ release: () => release?.() });
        const complete = async (signal: AbortSignal | undefined) => {
          const llm = await loadLlm();
          if (signal?.aborted && params.execution?.mode === "isolated-agent-runtime") {
            throw createLlmCompletionAbortedError(signal.reason);
          }
          signal?.throwIfAborted();
          return llm.complete(
            { ...params, signal },
            { ...source, action: { ...action, operator } },
          );
        };
        const selected = resolveRuntimeLlmActionTarget(action, params.agentId);
        if (!selected?.storePath) {
          return complete(params.signal);
        }
        const identity = { ...selected, initiatingPersonalOperator: operator.authority };
        return withExecRequestTurn({ identity }, async () => {
          const owners = captureExecRequestOwners(identity);
          const running = complete(execRequestAbortSignal(owners, params.signal));
          retainExecRequestProcess(
            owners,
            running.then(
              () => undefined,
              () => undefined,
            ),
          );
          return await running;
        });
      }).catch((error: unknown) => {
        throw error instanceof AsyncWorkScopeClosedError
          ? createLlmCompleteError("LLM_RUNTIME_LIFECYCLE", error.message, error)
          : error;
      });
    },
  };
}
