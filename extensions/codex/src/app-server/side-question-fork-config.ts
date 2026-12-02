import type { CodexAppServerRuntimeOptions } from "./config-contracts.js";
import { mergeCodexThreadConfigs } from "./plugin-thread-config.js";
import type { JsonObject } from "./protocol.js";
import { isCodexModelListedForCodeMode } from "./provider-capabilities.js";
import type { CodexAppServerScopedRequest } from "./request.js";
import {
  buildCodexRuntimeThreadConfig,
  CODEX_UNLISTED_MODEL_THREAD_CONFIG,
} from "./thread-requests.js";

/** Native config for a side fork, which inherits the parent's dynamic tool declarations. */
export async function buildCodexSideForkThreadConfig(params: {
  webSearchThreadConfig: JsonObject;
  nativeToolSurfaceEnabled: boolean;
  parentHasDeferredTools: boolean;
  appServer: Pick<CodexAppServerRuntimeOptions, "codeModeOnly" | "networkProxy">;
  model: string;
  request: CodexAppServerScopedRequest;
  nativeHookRelayConfig: JsonObject | undefined;
  pluginAppsConfigPatch: JsonObject | undefined;
}): Promise<JsonObject> {
  const runtimeThreadConfig = buildCodexRuntimeThreadConfig(params.webSearchThreadConfig, {
    nativeCodeModeEnabled: params.nativeToolSurfaceEnabled,
    nativeCodeModeOnlyEnabled: params.appServer.codeModeOnly,
  });
  // Forks cannot replace inherited deferred declarations; those still need code mode.
  const codeModeAvailable =
    !params.nativeToolSurfaceEnabled ||
    params.appServer.codeModeOnly ||
    params.parentHasDeferredTools ||
    (await isCodexModelListedForCodeMode({ model: params.model, request: params.request }));
  // Fork reloads native config; refresh ask overrides before replaying the
  // bound app policy, including when /btw is the first run after restart.
  return (
    mergeCodexThreadConfigs(
      params.nativeHookRelayConfig,
      runtimeThreadConfig,
      codeModeAvailable ? undefined : CODEX_UNLISTED_MODEL_THREAD_CONFIG,
      params.pluginAppsConfigPatch,
      params.appServer.networkProxy?.configPatch,
    ) ?? runtimeThreadConfig
  );
}
