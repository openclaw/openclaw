import type { OpenClawConfig } from "../config/types.openclaw.js";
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

export async function ensureCliPluginRegistryLoaded(params: {
  scope: CliPluginRegistryScope;
  routeLogsToStderr?: boolean;
  config?: OpenClawConfig;
}) {
  const persistedSandboxBackendIds =
    params.scope === "sandbox-management"
      ? await measureCliCommandStartup("sandbox-registry-read", readPersistedSandboxBackendIds)
      : undefined;
  const { ensurePluginRegistryLoaded } = await measureCliCommandStartup(
    "plugin-registry-module-import",
    pluginRegistryModuleLoader.load,
  );
  const load = () =>
    ensurePluginRegistryLoaded({
      scope: params.scope === "sandbox-management" ? "sandbox-backends" : params.scope,
      ...(params.config ? { config: params.config } : {}),
      ...(persistedSandboxBackendIds ? { persistedSandboxBackendIds } : {}),
    });
  const close = await measureCliCommandStartup("plugin-registry-runtime-load", () =>
    params.routeLogsToStderr ? withConsoleLogsRoutedToStderr(load) : load(),
  );
  retainCliRootPluginRegistry(close);
}
