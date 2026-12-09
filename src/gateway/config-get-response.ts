import { readConfigFileSnapshot } from "../config/config.js";
import { redactConfigSnapshot } from "../config/redact-snapshot.js";
import { getRuntimeConfigAppliedHash, hashRuntimeConfigValue } from "../config/runtime-snapshot.js";
import type { ConfigFileSnapshot } from "../config/types.openclaw.js";
import { getActivePluginRegistryVersion } from "../plugins/runtime.js";
import { projectPublicConfig } from "./config-public-projection.js";
import type { GatewayHotReloadStatus } from "./config-reload-status.types.js";
import type { GatewayConfigRevisionProjector } from "./config-revision-token.js";

/** admin: the redacted snapshot; read: the public projection with no source text. */
export type ConfigDisclosureTier = "admin" | "read";

type ConfigGetResponse = Awaited<ReturnType<typeof createConfigGetResponse>>;
const configGetResponseCache = new Map<
  ConfigDisclosureTier,
  {
    getHotReloadStatus: () => GatewayHotReloadStatus | undefined;
    revisionProjector: GatewayConfigRevisionProjector;
    appliedConfigHash: string | null;
    pluginRegistryVersion: number;
    promise: Promise<ConfigGetResponse>;
  }
>();

async function discloseConfigSnapshot(snapshot: ConfigFileSnapshot, tier: ConfigDisclosureTier) {
  if (tier === "admin") {
    const [{ loadGatewayConfigRedactionHints }, { listConfiguredSecretStoreReferences }] =
      await Promise.all([
        import("../config/runtime-schema.js"),
        import("../secrets/runtime-source-contract.js"),
      ]);
    return {
      ...redactConfigSnapshot(snapshot, loadGatewayConfigRedactionHints()),
      secretStoreReferences: snapshot.valid
        ? listConfiguredSecretStoreReferences(snapshot.sourceConfig)
        : [],
    };
  }
  const config = projectPublicConfig(snapshot.runtimeConfig);
  return {
    path: snapshot.path,
    exists: snapshot.exists,
    raw: null,
    parsed: null,
    sourceConfig: config,
    resolved: config,
    valid: snapshot.valid,
    runtimeConfig: config,
    config,
    hash: snapshot.hash,
    issues: [],
    warnings: [],
    legacyIssues: [],
  };
}

async function createConfigGetResponse(
  snapshot: ConfigFileSnapshot,
  tier: ConfigDisclosureTier,
  revisionProjector: GatewayConfigRevisionProjector,
) {
  const disclosed = await discloseConfigSnapshot(snapshot, tier);
  const appliedConfigHash = getRuntimeConfigAppliedHash();
  return {
    ...disclosed,
    hash: disclosed.hash ? revisionProjector.projectRawHash(disclosed.hash) : disclosed.hash,
    // Diagnostic snapshots have no resolved revision until config is valid.
    configRevisionHash: snapshot.valid
      ? revisionProjector.projectResolvedHash(hashRuntimeConfigValue(snapshot.sourceConfig))
      : null,
    appliedConfigHash: appliedConfigHash
      ? revisionProjector.projectResolvedHash(appliedConfigHash)
      : null,
  };
}

/** Reads and projects config.get once per disclosure tier and watcher-owned revision. */
export async function readConfigGetResponse(params: {
  disclosure: ConfigDisclosureTier;
  getHotReloadStatus?: () => GatewayHotReloadStatus | undefined;
  revisionProjector: GatewayConfigRevisionProjector;
}): Promise<ConfigGetResponse> {
  const tier = params.disclosure;
  const readResponse = async () =>
    createConfigGetResponse(await readConfigFileSnapshot(), tier, params.revisionProjector);
  const getHotReloadStatus = params.getHotReloadStatus;
  if (!getHotReloadStatus || getHotReloadStatus() !== "active") {
    return readResponse();
  }
  const appliedConfigHash = getRuntimeConfigAppliedHash();
  const pluginRegistryVersion = getActivePluginRegistryVersion();
  const cached = configGetResponseCache.get(tier);
  // With an active watcher, cache hits never re-read the file. Candidate
  // observation invalidates persisted bytes before runtime acceptance.
  if (
    cached?.getHotReloadStatus === getHotReloadStatus &&
    cached.revisionProjector === params.revisionProjector &&
    cached.appliedConfigHash === appliedConfigHash &&
    cached.pluginRegistryVersion === pluginRegistryVersion
  ) {
    return await cached.promise;
  }

  const promise = readResponse();
  configGetResponseCache.set(tier, {
    getHotReloadStatus,
    revisionProjector: params.revisionProjector,
    appliedConfigHash,
    // Metadata notification precedes registry activation; this version changes at handoff.
    pluginRegistryVersion,
    promise,
  });
  try {
    return await promise;
  } catch (error) {
    if (configGetResponseCache.get(tier)?.promise === promise) {
      configGetResponseCache.delete(tier);
    }
    throw error;
  }
}

/** Invalidates cached config.get work when the watcher observes or accepts a candidate. */
export function invalidateConfigGetResponseCache(): void {
  configGetResponseCache.clear();
}
