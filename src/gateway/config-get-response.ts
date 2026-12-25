import { readConfigFileSnapshot } from "../config/config.js";
import { redactConfigSnapshot } from "../config/redact-snapshot.js";
import { getRuntimeConfigAppliedHash, hashRuntimeConfigValue } from "../config/runtime-snapshot.js";
import type { ConfigFileSnapshot } from "../config/types.openclaw.js";
import { getActivePluginRegistryVersion } from "../plugins/runtime.js";
import { projectPublicConfig } from "./config-public-projection.js";
import type { GatewayHotReloadStatus } from "./config-reload-status.types.js";
import type { GatewayConfigRevisionProjector } from "./config-revision-token.js";

export type ConfigDisclosureTier = "admin" | "read";

type ConfigGetResponse = Awaited<ReturnType<typeof createConfigGetResponse>>;
const failedRevisions = new WeakMap<GatewayConfigRevisionProjector, string>();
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
    const { loadGatewayConfigRedactionHints } = await import("../config/runtime-schema.js");
    return redactConfigSnapshot(snapshot, loadGatewayConfigRedactionHints());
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
    ...(snapshot.hash && failedRevisions.get(revisionProjector) === snapshot.hash
      ? { applyFailed: true }
      : {}),
    hash: disclosed.hash ? revisionProjector.projectRawHash(disclosed.hash) : disclosed.hash,
    configRevisionHash: snapshot.valid
      ? revisionProjector.projectResolvedHash(hashRuntimeConfigValue(snapshot.sourceConfig))
      : null,
    appliedConfigHash: appliedConfigHash
      ? revisionProjector.projectResolvedHash(appliedConfigHash)
      : null,
  };
}

export async function readConfigGetResponse(params: {
  disclosure: ConfigDisclosureTier;
  getHotReloadStatus?: () => GatewayHotReloadStatus | undefined;
  revisionProjector: GatewayConfigRevisionProjector;
}): Promise<ConfigGetResponse> {
  const tier = params.disclosure;
  // Startup and the reload watcher record config health. A read records nothing,
  // so it never waits behind shared-state writes.
  const readResponse = async () =>
    createConfigGetResponse(
      await readConfigFileSnapshot({ observe: false }),
      tier,
      params.revisionProjector,
    );
  const getHotReloadStatus = params.getHotReloadStatus;
  if (!getHotReloadStatus || getHotReloadStatus() !== "active") {
    return readResponse();
  }
  const appliedConfigHash = getRuntimeConfigAppliedHash();
  const pluginRegistryVersion = getActivePluginRegistryVersion();
  const cached = configGetResponseCache.get(tier);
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

export function invalidateConfigGetResponseCache(
  gateway?: GatewayConfigRevisionProjector,
  failedHash?: string,
): void {
  configGetResponseCache.clear();
  if (gateway) {
    if (failedHash) {
      failedRevisions.set(gateway, failedHash);
    } else {
      failedRevisions.delete(gateway);
    }
  }
}
