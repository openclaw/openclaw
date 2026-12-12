import type { CodexThreadConfigurationContext } from "./thread-requests.js";

export function buildCodexRunFeatureOverrides(
  params: Pick<
    CodexThreadConfigurationContext,
    "pluginHarnessToolPolicySafeDeniedTools" | "privateSession" | "memoryAudience"
  >,
): Record<string, false> | undefined {
  const overrides: Record<string, false> = {};
  if (params.pluginHarnessToolPolicySafeDeniedTools?.includes("image_generate")) {
    overrides["features.image_generation"] = false;
  }
  if (params.privateSession || params.memoryAudience?.privateSession) {
    overrides["features.memories"] = false;
    overrides["memories.generate_memories"] = false;
  }
  return Object.keys(overrides).length > 0 ? overrides : undefined;
}
