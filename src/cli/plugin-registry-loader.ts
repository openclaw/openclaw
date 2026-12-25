import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { LocalAgentPluginScopeOptions } from "../plugins/local-agent-plugin-ids.js";
import { createLazyImportLoader } from "../shared/lazy-promise.js";
import type { CliPluginRegistryScope } from "./command-catalog-types.js";
import { measureCliCommandStartup } from "./command-startup-timing.js";
import { withConsoleLogsRoutedToStderr } from "./json-output-mode.js";
import { retainCliRootPluginRegistry } from "./runtime-cleanup-scope.js";

const pluginRegistryModuleLoader = createLazyImportLoader(
  () => import("../plugins/runtime/runtime-registry-loader.js"),
);
const sandboxRegistryModuleLoader = createLazyImportLoader(
  () => import("../agents/sandbox/registry.js"),
);

async function readPersistedSandboxBackendIds(): Promise<string[]> {
  const { readRegistry } = await sandboxRegistryModuleLoader.load();
  const registry = await readRegistry();
  return [...new Set(registry.entries.map((entry) => entry.backendId ?? "docker"))].toSorted();
}

function readNonEmptyStringOption(
  options: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const value = options[key];
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function resolveLocalAgentScopeOptions(
  options: Readonly<Record<string, unknown>> | undefined,
): LocalAgentPluginScopeOptions | undefined {
  if (!options) {
    return undefined;
  }
  const model = readNonEmptyStringOption(options, "model");
  const channelIds = [
    readNonEmptyStringOption(options, "channel"),
    readNonEmptyStringOption(options, "replyChannel"),
  ].filter((value): value is string => value !== undefined);
  if (!model && channelIds.length === 0) {
    return undefined;
  }
  return {
    ...(model ? { model } : {}),
    ...(channelIds.length > 0 ? { channelIds } : {}),
  };
}

export async function ensureCliPluginRegistryLoaded(params: {
  scope: CliPluginRegistryScope;
  routeLogsToStderr?: boolean;
  config?: OpenClawConfig;
  options?: Readonly<Record<string, unknown>>;
}) {
  const persistedSandboxBackendIds =
    params.scope === "sandbox-management"
      ? await measureCliCommandStartup("sandbox-registry-read", readPersistedSandboxBackendIds)
      : undefined;
  const localAgent =
    params.scope === "local-agent" ? resolveLocalAgentScopeOptions(params.options) : undefined;
  const { ensurePluginRegistryLoaded } = await measureCliCommandStartup(
    "plugin-registry-module-import",
    pluginRegistryModuleLoader.load,
  );
  const load = () =>
    ensurePluginRegistryLoaded({
      scope: params.scope === "sandbox-management" ? "sandbox-backends" : params.scope,
      ...(params.config ? { config: params.config } : {}),
      ...(persistedSandboxBackendIds ? { persistedSandboxBackendIds } : {}),
      ...(localAgent ? { localAgent } : {}),
    });
  const close = await measureCliCommandStartup("plugin-registry-runtime-load", () =>
    params.routeLogsToStderr ? withConsoleLogsRoutedToStderr(load) : load(),
  );
  retainCliRootPluginRegistry(close);
}
