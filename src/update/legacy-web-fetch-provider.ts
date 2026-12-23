import type { OpenClawConfig } from "../config/types.openclaw.js";
import { secretRefKey } from "../secrets/ref-contract.js";
import { normalizeOptionalSecretInput } from "../utils/normalize-secret-input.js";
import {
  describeAmbiguousLegacyFetchProviders,
  describeUncheckedLegacyFetchProviders,
  isLegacyWebFetchRepairCandidate,
  legacyWebFetchCredentials,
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
  const credentials = legacyWebFetchCredentials(config, entries, env);
  const refs = [...credentials.values()].flatMap((value) =>
    value !== true && value.source !== "exec" ? [value] : [],
  );
  let resolved: Map<string, unknown> | undefined;
  if (refs.length) {
    const { resolveSecretRefValuesSettledByProvider } = await import("../secrets/resolve.js");
    ({ resolved } = await resolveSecretRefValuesSettledByProvider(refs, { config, env }));
  }
  const candidates: string[] = [];
  const unchecked: string[] = [];
  for (const [id, value] of credentials) {
    if (value !== true && value.source === "exec") {
      unchecked.push(id);
    } else if (value === true || normalizeOptionalSecretInput(resolved?.get(secretRefKey(value)))) {
      candidates.push(id);
    }
  }
  if (unchecked.length) {
    return {
      ...unchanged,
      warnings: [
        `Doctor did not run executable credentials for ${unchecked.join(", ")}. ${describeUncheckedLegacyFetchProviders([...candidates, ...unchecked])}`,
      ],
    };
  }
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
