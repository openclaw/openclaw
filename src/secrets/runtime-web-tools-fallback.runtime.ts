import { resolvePluginWebFetchProvidersAsync } from "../plugins/web-fetch-providers.runtime.js";
import { resolvePluginWebSearchProvidersAsync } from "../plugins/web-search-providers.runtime.js";

export const runtimeWebToolsFallbackProviders = {
  resolvePluginWebFetchProviders: resolvePluginWebFetchProvidersAsync,
  resolvePluginWebSearchProviders: resolvePluginWebSearchProvidersAsync,
};
