import type { StreamFn } from "@openclaw/llm-core";
import { loadBundledPluginPublicSurfaceModuleSync } from "../plugin-sdk/facade-runtime.js";

export function createAnthropicVertexStreamFnForModel(
  model: { baseUrl?: string },
  env: NodeJS.ProcessEnv = process.env,
): StreamFn {
  return loadBundledPluginPublicSurfaceModuleSync<{
    createAnthropicVertexStreamFnForModel: (
      model: { baseUrl?: string },
      env?: NodeJS.ProcessEnv,
    ) => StreamFn;
  }>({
    dirName: "anthropic-vertex",
    artifactBasename: "api.js",
  }).createAnthropicVertexStreamFnForModel(model, env);
}
