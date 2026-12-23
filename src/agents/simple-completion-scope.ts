import { resolveModelAsync } from "./embedded-agent-runner/model.js";
import type { PreparedModelRuntimeSnapshot } from "./prepared-model-runtime.js";

export type SimpleCompletionModelResolver = (
  ...args: Parameters<typeof resolveModelAsync>
) => Promise<Omit<Awaited<ReturnType<typeof resolveModelAsync>>, "logicalRef">>;

export type PreparedSimpleCompletionResolverContext = Readonly<{
  modelResolver: SimpleCompletionModelResolver;
  preparedModelRuntime: PreparedModelRuntimeSnapshot;
  workspaceDir: string;
}>;

export function createPreparedSimpleCompletionResolverContext(params: {
  preparedModelRuntime: PreparedModelRuntimeSnapshot;
  workspaceDir: string;
  modelResolver?: SimpleCompletionModelResolver;
  agentRuntimeId?: string;
  selectedModelStores?: boolean;
}): PreparedSimpleCompletionResolverContext {
  const stores = params.selectedModelStores
    ? undefined
    : params.preparedModelRuntime.createStores();
  const modelResolver = params.modelResolver ?? resolveModelAsync;
  return {
    preparedModelRuntime: params.preparedModelRuntime,
    workspaceDir: params.workspaceDir,
    modelResolver: (provider, modelId, agentDir, cfg, options) =>
      modelResolver(provider, modelId, agentDir, cfg, {
        ...options,
        ...stores,
        selectedModelStores: params.selectedModelStores,
        preparedModelRuntime: params.preparedModelRuntime,
        workspaceDir: params.workspaceDir,
        ...(params.agentRuntimeId ? { agentRuntimeId: params.agentRuntimeId } : {}),
      }),
  };
}
