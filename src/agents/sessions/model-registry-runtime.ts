import {
  createApiRegistry,
  createLlmRuntime,
  type ApiRegistry,
  type LlmRuntime,
} from "@openclaw/ai";
import { registerBuiltInApiProviders } from "@openclaw/ai/providers";
import { bindStreamLlmRuntime } from "../../llm/model-runtime-binding.js";
import { runPluginStreamConsumer } from "../../plugins/plugin-instance-scope.js";

type ModelRegistryRuntime = {
  apiRegistry: ApiRegistry;
  llmRuntime: LlmRuntime & { runStream: typeof runPluginStreamConsumer };
};

const modelRegistryRuntimes = new WeakMap<object, ModelRegistryRuntime>();

function resetApiRegistry(runtime: ModelRegistryRuntime): void {
  runtime.apiRegistry.clearApiProviders();
  registerBuiltInApiProviders(runtime.apiRegistry);
}

/** Creates the runtime facts owned by one model-registry lifecycle. */
export function initializeModelRegistryRuntime(owner: object): void {
  const apiRegistry = createApiRegistry();
  const llmRuntime = { ...createLlmRuntime(apiRegistry), runStream: runPluginStreamConsumer };
  const runtime = { apiRegistry, llmRuntime };
  bindStreamLlmRuntime(llmRuntime.streamSimple, llmRuntime);
  resetApiRegistry(runtime);
  modelRegistryRuntimes.set(owner, runtime);
}

/** Returns the prepared runtime facts for one model-registry lifecycle. */
export function getModelRegistryRuntime(owner: object): ModelRegistryRuntime {
  const runtime = modelRegistryRuntimes.get(owner);
  if (!runtime) {
    throw new Error("Model registry runtime is not initialized");
  }
  return runtime;
}

export function getRegisteredToolSchemaProfile(owner: object | undefined, api: string) {
  return (
    owner && modelRegistryRuntimes.get(owner)?.apiRegistry.getApiProvider(api)?.toolSchema?.profile
  );
}

export function resetModelRegistryRuntime(owner: object): void {
  resetApiRegistry(getModelRegistryRuntime(owner));
}
