import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { createVibeAgentHarness, type VibeSessionBinding } from "./harness.js";

export default definePluginEntry({
  id: "vibe",
  name: "Mistral Vibe agent runtime",
  description: "Runs Mistral models through Vibe with a separate session for each chat.",
  register(api) {
    if (!["full", "discovery", "tool-discovery"].includes(api.registrationMode)) {
      return;
    }
    let store: PluginStateKeyedStore<VibeSessionBinding> | undefined;
    const getStore = () =>
      (store ??= api.runtime.state.openKeyedStore<VibeSessionBinding>({
        namespace: "app-server-sessions",
        maxEntries: 5000,
        defaultTtlMs: 90 * 24 * 60 * 60 * 1000,
      }));
    const config = isRecord(api.pluginConfig) ? api.pluginConfig : {};
    const harness = createVibeAgentHarness({
      binaryPath: typeof config.binaryPath === "string" ? config.binaryPath : undefined,
      nativeTools: config.nativeTools === true,
      sessionStore: {
        register: (key, value, options) => getStore().register(key, value, options),
        lookup: (key) => getStore().lookup(key),
        delete: (key) => getStore().delete(key),
      },
      logger: api.logger,
    });
    let disposal: Promise<void> | undefined;
    const dispose = () => (disposal ??= Promise.resolve().then(() => harness.dispose?.()));
    api.lifecycle.registerRuntimeLifecycle({
      id: "vibe-runtime",
      cleanup: ({ reason }) =>
        reason === "restart" || reason === "disable" ? dispose() : undefined,
      dispose,
    });
    api.registerAgentHarness(harness);
  },
});
