import { captureRuntimeConfigAsyncReader } from "../config/io.runtime.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { ensureOpenClawModelsJsonWithInput as ensureModelsJson } from "./models-config.core.js";

export async function ensureOpenClawModelsJson(
  config?: OpenClawConfig,
  agentDirOverride?: string,
  options: Parameters<typeof ensureModelsJson>[2] = {},
): ReturnType<typeof ensureModelsJson> {
  return ensureModelsJson(
    config ?? captureRuntimeConfigAsyncReader({ capture: true }),
    agentDirOverride,
    options,
  );
}
