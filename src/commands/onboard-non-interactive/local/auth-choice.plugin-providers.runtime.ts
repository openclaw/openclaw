import { resolveProviderPluginChoiceCore } from "../../../plugins/provider-wizard.js";
import { resolveOwningPluginIdsForProviderRef } from "../../../plugins/providers.js";
import { resolvePluginProvidersCore } from "../../../plugins/providers.runtime.js";

export const authChoicePluginProvidersRuntime = {
  resolveOwningPluginIdsForProviderRef,
  resolveProviderPluginChoice: resolveProviderPluginChoiceCore,
  resolvePluginProviders: resolvePluginProvidersCore,
};
