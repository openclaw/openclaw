import { readFileWithinRoot } from "openclaw/plugin-sdk/file-access-runtime";
import {
  resolveCodexAppServerHomeDir,
  resolveCodexAppServerLocalHomeDir,
} from "./auth-start-options.js";
import { CODEX_MODEL_CACHE_TTL_MS } from "./models.js";
import { isJsonObject } from "./protocol.js";
import type { CodexAttemptRuntime } from "./run-attempt-runtime.js";

export async function canDiscoverHostManagedCodexTools(
  runtime: CodexAttemptRuntime,
  options: { hasPreparedChatgptAuth: boolean },
): Promise<boolean> {
  const { connection, runtimeParams } = runtime;
  const { appServer, params, pluginConfig, sandbox } = connection;
  if (
    runtime.nativeToolSurfaceEnabled ||
    !runtime.hostedWebSearchSurfaceEnabled ||
    !appServer.codeModeOnly ||
    pluginConfig.codexDynamicToolsLoading !== "searchable" ||
    runtimeParams.hostCapabilities.preparedEnvironment?.().hostExecutionRequired !== true ||
    sandbox?.enabled ||
    params.exactToolGrant ||
    runtime.authenticatedScheduledMode
  ) {
    return false;
  }

  const route = runtimeParams.runtimePlan?.auth.modelRoute;
  if (
    !options.hasPreparedChatgptAuth ||
    runtimeParams.provider !== "openai" ||
    route?.api !== "openai-chatgpt-responses" ||
    route.baseUrl !== "https://chatgpt.com/backend-api/codex" ||
    route.requestTransportOverrides !== "none" ||
    connection.usesSupervisionConnection ||
    appServer.start.transport !== "stdio" ||
    appServer.start.homeScope === "user" ||
    appServer.connectionClass === "remote" ||
    appServer.remoteWorkspaceRoot ||
    pluginConfig.appServer?.directToolEndpoints?.length
  ) {
    return false;
  }

  const home = resolveCodexAppServerLocalHomeDir(appServer.start, connection.agentDir);
  return (
    home === resolveCodexAppServerHomeDir(connection.agentDir) &&
    hasCachedCodexCodeModeOnlyModel(home, runtime.effectiveRuntimeModelId)
  );
}

async function hasCachedCodexCodeModeOnlyModel(
  codexHome: string,
  modelId: string,
): Promise<boolean> {
  try {
    const { buffer } = await readFileWithinRoot({
      rootDir: codexHome,
      relativePath: "models_cache.json",
      nonBlockingRead: true,
      maxBytes: 4 * 1024 * 1024,
    });
    const cache: unknown = JSON.parse(buffer.toString("utf8"));
    if (
      !isJsonObject(cache) ||
      typeof cache.fetched_at !== "string" ||
      !Array.isArray(cache.models)
    ) {
      return false;
    }
    const age = Date.now() - Date.parse(cache.fetched_at);
    if (!(age >= 0 && age < CODEX_MODEL_CACHE_TTL_MS)) {
      return false;
    }
    const matches = cache.models.filter(
      (entry: unknown) => isJsonObject(entry) && entry.slug === modelId,
    );
    const model: unknown = matches[0];
    return (
      matches.length === 1 &&
      isJsonObject(model) &&
      model.tool_mode === "code_mode_only" &&
      model.supports_search_tool === true
    );
  } catch {
    return false;
  }
}
