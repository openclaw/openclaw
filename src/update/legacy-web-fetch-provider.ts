import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  findLegacyWebFetchProvider,
  shouldCheckLegacyWebFetchProvider,
} from "../web-fetch/provider-selection.js";

export async function preserveLegacyWebFetchProvider(
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  stateAppVersion?: string,
): Promise<{ config: OpenClawConfig; changes: string[] }> {
  const unchanged = { config, changes: [] };
  const web = config.tools?.web;
  const fetch = web?.fetch;
  if (!shouldCheckLegacyWebFetchProvider(config, stateAppVersion)) {
    return unchanged;
  }
  const { resolvePluginWebFetchProvidersAsync } =
    await import("../plugins/web-fetch-providers.runtime.js");
  const entries = await resolvePluginWebFetchProvidersAsync({ config, env });
  const provider = findLegacyWebFetchProvider(config, entries, env);
  if (!provider) {
    return unchanged;
  }
  return {
    config: {
      ...config,
      meta: { ...config.meta, migrations: { ...config.meta?.migrations, webFetchProvider: true } },
      tools: { ...config.tools, web: { ...web, fetch: { ...fetch, provider } } },
    },
    changes: [
      `Set tools.web.fetch.provider to ${provider}, the fallback earlier releases selected from available credentials.`,
    ],
  };
}
