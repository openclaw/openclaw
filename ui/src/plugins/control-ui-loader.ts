import type { ControlUiDisposer } from "../../../src/plugin-sdk/control-ui.js";
import type { ApplicationContext } from "../app/context.ts";
import { registerPluginManagementEnglish } from "../i18n/locales/en-plugin-management.ts";
import { registerEnglishCatalog } from "../lib/reactive/i18n.ts";
import { loadControlUiPluginAssets } from "./control-ui-asset-loader.ts";
import { controlUiPluginAssetUrls } from "./control-ui-assets.ts";
import { controlUiPluginDistributions } from "./control-ui-distribution.ts";
import { createControlUiPluginHost } from "./control-ui-host.ts";
import { hydrateHostedPluginDistributions } from "./control-ui-hosted-plugins.ts";
import type { ControlUiPluginOwner, ControlUiPluginRuntime } from "./control-ui-runtime.ts";
// Native views and contributions must be defined before activation can publish registrations.
import "./control-ui-view.solid.tsx";
import "./control-ui-contributions.solid.tsx";

export type { ControlUiPluginModule } from "./control-ui-asset-loader.ts";
export { loadControlUiPluginAssets } from "./control-ui-asset-loader.ts";

// Install action feedback before activation can publish buttons or menu entries.
registerEnglishCatalog(registerPluginManagementEnglish);

export function hydrateHostedPlugins(): void {
  if (document.documentElement.dataset.openclawHostedPlugins) {
    hydrateHostedPluginDistributions(controlUiPluginDistributions);
  }
}

export async function initializeControlUiPlugin(
  getContext: () => ApplicationContext,
  runtime: ControlUiPluginRuntime,
  owner: Omit<ControlUiPluginOwner, "host">,
  styles: HTMLLinkElement[],
  dispose: ControlUiDisposer,
): Promise<ControlUiPluginOwner | undefined> {
  hydrateHostedPlugins();
  if (!runtime.isCurrent(owner)) {
    return undefined;
  }
  const { descriptor, abort } = owner;
  const urls = controlUiPluginAssetUrls(descriptor, getContext().resourceBasePath);
  const complete: ControlUiPluginOwner = Object.assign(owner, {
    host: createControlUiPluginHost(getContext, runtime, owner),
  });
  const module = await loadControlUiPluginAssets(
    descriptor.pluginId,
    urls,
    abort.signal,
    (stop) => complete.disposers.add(stop),
    styles,
  );
  if (!runtime.isCurrent(owner)) {
    dispose();
    return undefined;
  }
  if (module.default?.id !== descriptor.pluginId || typeof module.default.activate !== "function") {
    throw new Error("Native UI entry must export its matching defineControlUiPlugin definition.");
  }
  const stop = await module.default.activate(complete.host);
  if (stop) {
    complete.disposers.add(stop);
  }
  if (!runtime.isCurrent(owner)) {
    // An initializer can finish after its deadline has already disposed the owner.
    dispose();
    return undefined;
  }
  return complete;
}
