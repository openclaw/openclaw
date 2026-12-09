import type { CodexPreparedInferenceAuthKind } from "./auth-types.js";
import type { CodexAppServerRuntimeOptions } from "./config-contracts.js";
import { mergeCodexThreadConfigs } from "./plugin-thread-config.js";
import type { JsonObject } from "./protocol.js";
import { usesCodexDirectToolEndpoint } from "./provider-capabilities.js";
import type { CodexAppServerScopedRequest } from "./request.js";
import {
  buildCodexRuntimeThreadConfig,
  CODEX_DIRECT_TOOL_ENDPOINT_THREAD_CONFIG,
} from "./thread-requests.js";

/** Native config for a side fork, which inherits the parent's dynamic tool declarations. */
export async function buildCodexSideForkThreadConfig(params: {
  webSearchThreadConfig: JsonObject;
  nativeToolSurfaceEnabled: boolean;
  parentHasDeferredTools: boolean | undefined;
  appServer: Pick<CodexAppServerRuntimeOptions, "codeModeOnly" | "networkProxy">;
  directToolEndpoints: readonly string[] | undefined;
  modelProvider: string | undefined;
  preparedAuthKind?: CodexPreparedInferenceAuthKind;
  cwd: string;
  request: CodexAppServerScopedRequest;
  nativeHookRelayConfig: JsonObject | undefined;
  pluginAppsConfigPatch: JsonObject | undefined;
}): Promise<JsonObject> {
  const runtimeThreadConfig = buildCodexRuntimeThreadConfig(params.webSearchThreadConfig, {
    nativeCodeModeEnabled: params.nativeToolSurfaceEnabled,
    nativeCodeModeOnlyEnabled: params.appServer.codeModeOnly,
  });
  // Older bindings may not describe their catalog. Disable code mode only for known direct tools.
  const useDirectTools =
    params.nativeToolSurfaceEnabled &&
    !params.appServer.codeModeOnly &&
    params.parentHasDeferredTools === false &&
    (await usesCodexDirectToolEndpoint({
      endpoints: params.directToolEndpoints,
      modelProvider: params.modelProvider,
      preparedAuthKind: params.preparedAuthKind,
      cwd: params.cwd,
      request: params.request,
    }));
  // Fork reloads native config; refresh ask overrides before replaying the
  // bound app policy, including when /btw is the first run after restart.
  return (
    mergeCodexThreadConfigs(
      params.nativeHookRelayConfig,
      runtimeThreadConfig,
      useDirectTools ? CODEX_DIRECT_TOOL_ENDPOINT_THREAD_CONFIG : undefined,
      params.pluginAppsConfigPatch,
      params.appServer.networkProxy?.configPatch,
    ) ?? runtimeThreadConfig
  );
}
