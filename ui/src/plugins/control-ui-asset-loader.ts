import type {
  ControlUiChannelSettingsView,
  ControlUiDisposer,
  ControlUiPlugin,
  ControlUiSettingsView,
} from "../../../src/plugin-sdk/control-ui.js";
import { beginForegroundActivity } from "../app/foreground-activity.ts";
import { listen } from "../lib/reactive/listener.ts";

export type ControlUiPluginModule = {
  default?: ControlUiPlugin;
  pluginId?: string;
  settingsViews?: readonly (ControlUiSettingsView | ControlUiChannelSettingsView)[];
};

/** Both activation and packaged Settings presentations share one asset loader. */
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
  // Fetch code alongside CSS; publish only after this revision's styles are ready.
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
