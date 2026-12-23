import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  describeAmbiguousLegacyFetchProviders,
  isLegacyWebFetchRepairCandidate,
  listLegacyWebFetchProviderIds,
  shouldCheckLegacyWebFetchProvider,
} from "../web-fetch/provider-selection.js";

export async function preserveLegacyWebFetchProvider(
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  stateAppVersion?: string | null,
): Promise<{ config: OpenClawConfig; changes: string[]; warnings?: string[] }> {
  const unchanged = { config, changes: [] };
  const web = config.tools?.web;
  const fetch = web?.fetch;
  if (!isLegacyWebFetchRepairCandidate(config)) {
    return unchanged;
  }
  let priorWriter = stateAppVersion;
  if (
    priorWriter === undefined &&
    config.meta?.lastTouchedVersion === undefined &&
    config.wizard?.lastRunVersion === undefined
  ) {
    const [
      { withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync },
      { readStateSchemaVersionMetadata },
    ] = await Promise.all([
      import("../state/openclaw-state-db-readonly.js"),
      import("../state/openclaw-state-db-schema-version.js"),
    ]);
    priorWriter = await withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync(
      ({ db }) => readStateSchemaVersionMetadata(db)?.app_version,
      { env },
    );
  }
  if (!shouldCheckLegacyWebFetchProvider(config, priorWriter)) {
    return unchanged;
  }
  const { resolvePluginWebFetchProvidersAsync } =
    await import("../plugins/web-fetch-providers.runtime.js");
  const entries = await resolvePluginWebFetchProvidersAsync({ config, env });
  const candidates = listLegacyWebFetchProviderIds(config, entries, env);
  if (candidates.length > 1) {
    return { ...unchanged, warnings: [describeAmbiguousLegacyFetchProviders(candidates)] };
  }
  const [provider] = candidates;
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
