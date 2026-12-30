import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveSessionAuthProfilePreference } from "../auth-profiles/selection-preference.js";
import { resolveCliBackendConfig } from "../cli-backends.js";
import { resolveExecConfigState } from "../exec-defaults.js";
import { resolveIsolatedCompletionRuntime } from "../isolated-completion-route.js";
import type { ModelRef } from "../model-ref-shared.js";
import { resolveSessionRuntimeOverrideForProvider } from "../session-runtime-compat.js";
import { resolveCliNativeWebSearchEnabled } from "./bundle-mcp.js";
import { canUseHostCliTools } from "./prepare-tool-policy.js";

export async function resolveCliWebSearch(
  config: OpenClawConfig,
  agentId: string,
  entry: SessionEntry,
  model: ModelRef,
) {
  const exec = resolveExecConfigState({ cfg: config, agentId, sessionEntry: entry });
  if (!canUseHostCliTools(exec.host, entry)) {
    return undefined;
  }
  const backend = resolveCliBackendConfig("claude-cli", config, { agentId });
  if (
    !backend ||
    !resolveCliNativeWebSearchEnabled({ config, toolOverrides: entry.toolOverrides }, backend) ||
    !backend.resolveManagedNativeTools?.({ config, agentId }).includes("WebSearch")
  ) {
    return undefined;
  }
  const selection = {
    config,
    agentId,
    ...model,
    authProfileId: resolveSessionAuthProfilePreference({
      cfg: config,
      agentId,
      provider: model.provider,
      modelId: model.model,
      sessionProfileId: entry.authProfileOverride,
      sessionProfileSource: entry.authProfileOverrideSource,
    })?.profileId,
    agentHarnessRuntimeOverride: resolveSessionRuntimeOverrideForProvider({
      cfg: config,
      provider: model.provider,
      entry,
    }),
  };
  const runtime = await resolveIsolatedCompletionRuntime(selection);
  return runtime?.kind === "cli" && runtime.id === backend.id
    ? { ...selection, agentHarnessRuntimeOverride: runtime.id }
    : undefined;
}
