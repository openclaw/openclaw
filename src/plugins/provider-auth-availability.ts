import { nativePluginBindings } from "./loader-runtime-load.js";
export const {
  withProviderAuthProfileReadScope,
  isProviderApiKeyConfiguredAsync,
  listUsableProviderAuthProfileIdsAsync,
  isProviderAuthProfileConfiguredAsync,
  resolveProviderAuthProfileApiKey,
} = nativePluginBindings.authAvailability;

/** @deprecated Use isProviderApiKeyConfiguredAsync. Removal is pending until published plugins have migrated. */
export const isProviderApiKeyConfigured =
  nativePluginBindings.authAvailability.isProviderApiKeyConfigured;
/** @deprecated Use listUsableProviderAuthProfileIdsAsync. Removal is pending until published plugins have migrated. */
export const listUsableProviderAuthProfileIds =
  nativePluginBindings.authAvailability.listUsableProviderAuthProfileIds;
/** @deprecated Use isProviderAuthProfileConfiguredAsync. Removal is pending until published plugins have migrated. */
export const isProviderAuthProfileConfigured =
  nativePluginBindings.authAvailability.isProviderAuthProfileConfigured;
