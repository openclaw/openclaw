import type { OpenClawConfig } from "../../config/config.js";
import { runWithAsyncWorkResources } from "../../shared/async-work-resources.js";
import { createLazyRuntimeMethod, createLazyRuntimeSurface } from "../../shared/lazy-runtime.js";
import { createLlmOperatorAuthorizationError } from "./runtime-llm-error.js";
import { captureRuntimeLlmInvocationSource } from "./runtime-llm-invocation-source.js";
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
      const captured = action.captureOperator().catch((cause: unknown) => {
        throw createLlmOperatorAuthorizationError(cause);
      });
      return runWithAsyncWorkResources(async (onAcquired) => {
        const { release, ...operator } = await captured;
        onAcquired({ release: () => release?.() });
        return (await loadLlm()).complete(params, { ...source, action: { ...action, operator } });
      });
    },
  };
}
