import { resolveCommandConfigWithSecrets } from "../../cli/command-config-resolution.js";
import { getModelsCommandSecretTargetIds } from "../../cli/model-secret-targets.js";
import {
  captureRuntimeConfigAsyncReader,
  getRuntimeConfigSourceSnapshot,
  setRuntimeConfigSnapshot,
  type OpenClawConfig,
} from "../../config/config.js";
import type { RuntimeEnv } from "../../runtime.js";

export async function loadModelsConfig(params: {
  commandName: string;
  runtime?: RuntimeEnv;
  skipPluginValidation?: boolean;
}): Promise<OpenClawConfig> {
  const runtimeConfig = await captureRuntimeConfigAsyncReader({
    preserveSource: true,
    skipPluginValidation: params.skipPluginValidation,
  })();
  const pinnedSourceConfig = getRuntimeConfigSourceSnapshot();
  const sourceConfig = pinnedSourceConfig ?? runtimeConfig;
  const { resolvedConfig } = await resolveCommandConfigWithSecrets({
    config: runtimeConfig,
    commandName: params.commandName,
    targetIds: getModelsCommandSecretTargetIds(),
    runtime: params.runtime,
  });
  setRuntimeConfigSnapshot(resolvedConfig, sourceConfig);
  return resolvedConfig;
}
