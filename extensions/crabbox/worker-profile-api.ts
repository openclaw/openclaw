import { createSubsystemLogger } from "openclaw/plugin-sdk/logging-core";
import type { WorkerProfileSuggestionsDiscovery } from "openclaw/plugin-sdk/plugin-entry";
import { createPluginRuntimeStore } from "openclaw/plugin-sdk/runtime-store";
import { createCrabboxProfileSuggestionsDiscovery } from "./src/crabbox-worker-profile-suggestion.js";

const discovery = createPluginRuntimeStore<WorkerProfileSuggestionsDiscovery>({
  key: "crabbox:worker-profile-discovery",
  errorMessage: "Crabbox profile discovery has not initialized",
});

export const discoverWorkerProfiles: WorkerProfileSuggestionsDiscovery = (params) => {
  let resolve = discovery.tryGetRuntime();
  if (!resolve) {
    const log = createSubsystemLogger("crabbox");
    resolve = createCrabboxProfileSuggestionsDiscovery({ warn: (message) => log.warn(message) });
    discovery.setRuntime(resolve);
  }
  return resolve(params);
};
