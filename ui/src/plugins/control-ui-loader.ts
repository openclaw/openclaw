import type {
  ControlUiDisposer,
  ControlUiPlugin,
  ControlUiSettingsView,
  ControlUiChannelSettingsView,
} from "../../../src/plugin-sdk/control-ui.js";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { ApplicationContext } from "../app/context.ts";
import { beginForegroundActivity } from "../app/foreground-activity.ts";
import { registerPluginManagementEnglish } from "../i18n/locales/en-plugin-management.ts";
import { registerEnglishCatalog } from "../lib/reactive/i18n.ts";
import { listen } from "../lib/reactive/listener.ts";
import { controlUiPluginAssetUrls } from "./control-ui-assets.ts";
import { createControlUiPluginHost } from "./control-ui-host.ts";
import type { ControlUiPluginOwner, ControlUiPluginRuntime } from "./control-ui-runtime.ts";
import { loadViewScope } from "./control-ui-view.solid.tsx";
import "./control-ui-contributions.solid.tsx";

registerEnglishCatalog(registerPluginManagementEnglish);

export async function initializeControlUiPlugin(
  getContext: () => ApplicationContext,
  runtime: ControlUiPluginRuntime,
  owner: Omit<ControlUiPluginOwner, "host">,
  styles: HTMLLinkElement[],
  dispose: ControlUiDisposer,
): Promise<ControlUiPluginOwner | undefined> {
  if (!runtime.isCurrent(owner)) {
    return undefined;
  }
  const { descriptor, abort } = owner;
  const urls = controlUiPluginAssetUrls(descriptor, getContext().resourceBasePath);
  const complete: ControlUiPluginOwner = Object.assign(owner, {
    host: createControlUiPluginHost(getContext, runtime, owner),
  });
  const [module] = await Promise.all([
    loadControlUiPluginAssets(
      descriptor.pluginId,
      urls,
      abort.signal,
      (stop) => complete.disposers.add(stop),
      styles,
    ),
    loadViewScope.preload(),
  ]);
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
    dispose();
    return undefined;
  }
  return complete;
}

export function installControlUiPlugin(
  runtime: ControlUiPluginRuntime,
  complete: ControlUiPluginOwner,
  styles: readonly HTMLLinkElement[],
  client: GatewayBrowserClient,
  current: () => boolean,
): void {
  const { descriptor } = complete;
  const selections = [...complete.selections].map(([surface, id]) => {
    if (id === null) {
      return [surface, null] as const;
    }
    const replacement = complete.contributions.replacements.get(id);
    if (replacement?.value.surface !== surface) {
      throw new Error("The selected UI replacement is unavailable.");
    }
    return [surface, { key: `${descriptor.pluginId}/${id}`, signal: replacement.signal }] as const;
  });
  const landing = complete.activation?.landing;
  delete complete.activation;
  const previous = runtime.owners.get(descriptor.pluginId);
  runtime.loadingOwners.delete(complete);
  runtime.owners.set(descriptor.pluginId, complete);
  if (previous) {
    for (const active of [runtime.pluginDefaults, runtime.choices]) {
      for (const [surface, selection] of active) {
        if (!selection?.signal || selection.signal.aborted) {
          continue;
        }
        const id = selection.key.slice(descriptor.pluginId.length + 1);
        if (selection.signal !== previous.contributions.replacements.get(id)?.signal) {
          continue;
        }
        const replacement = complete.contributions.replacements.get(id);
        if (
          previous.deliveryIdentity === complete.deliveryIdentity &&
          replacement?.value.surface === surface
        ) {
          active.set(surface, { key: selection.key, signal: replacement.signal });
        } else {
          active.delete(surface);
        }
      }
    }
  }
  for (const [surface, choice] of runtime.choices) {
    if (
      choice?.signal !== null ||
      choice.pluginId !== descriptor.pluginId ||
      choice.deliveryIdentity !== complete.deliveryIdentity
    ) {
      continue;
    }
    const id = choice.key.slice(descriptor.pluginId.length + 1);
    const replacement = complete.contributions.replacements.get(id);
    if (replacement?.value.surface === surface) {
      runtime.choices.set(surface, { key: choice.key, signal: replacement.signal });
    } else {
      runtime.choices.delete(surface);
    }
  }
  for (const [surface, selection] of selections) {
    if (selection === null) {
      runtime.clearPluginDefault(surface, complete.abort.signal);
    } else {
      runtime.pluginDefaults.set(surface, selection);
    }
  }
  for (const link of styles) {
    link.media = "all";
  }
  if (previous) {
    runtime.disposeOwner(previous);
  }
  runtime.publish();
  if (landing && current() && runtime.offerLanding && !landing.signal.aborted) {
    if (client.recoveryScopeReady) {
      runtime.publishLanding(landing);
    } else {
      runtime.pendingLanding ??= landing;
    }
  }
}

type ControlUiPluginModule = {
  default?: ControlUiPlugin;
  pluginId?: string;
  settingsViews?: readonly (ControlUiSettingsView | ControlUiChannelSettingsView)[];
};

export async function loadControlUiPluginAssets(
  pluginId: string,
  urls: { entry: string; styles: readonly string[] },
  signal: AbortSignal,
  retain: (dispose: ControlUiDisposer) => void,
  styles?: HTMLLinkElement[],
): Promise<ControlUiPluginModule> {
  signal.throwIfAborted();
  const stylesLoaded = urls.styles.map(async (url) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.media = "not all";
    link.href = url;
    const pending = new AbortController();
    const loaded = new Promise<void>((resolve, reject) => {
      const options = { once: true, signal: pending.signal };
      listen(link, "load", () => resolve(), options);
      listen(
        link,
        "error",
        () => reject(new Error(`Could not load plugin stylesheet: ${pluginId}`)),
        options,
      );
      listen(signal, "abort", () => reject(new Error("Plugin UI activation ended.")), options);
    }).finally(() => pending.abort());
    document.head.append(link);
    retain(() => link.remove());
    styles?.push(link);
    return loaded;
  });
  const finishActivity = beginForegroundActivity();
  try {
    const [module]: [ControlUiPluginModule, void[]] = await Promise.all([
      import(/* @vite-ignore */ urls.entry),
      Promise.all(stylesLoaded),
    ]);
    signal.throwIfAborted();
    return module;
  } finally {
    finishActivity();
  }
}
